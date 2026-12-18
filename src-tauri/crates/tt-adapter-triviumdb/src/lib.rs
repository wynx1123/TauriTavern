//! Native database ownership and blocking execution, independent of the Tauri host.

mod error;
mod operations;
mod options;
mod tql;

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::SystemTime;

use async_trait::async_trait;
use tokio::sync::Mutex as AsyncMutex;
use triviumdb::Database;
use tt_contracts::database::{
    DatabaseConfig, DatabaseOpenOptions, DatabaseRequest, DatabaseResponse, OpenDatabase,
};
use tt_domain::errors::DomainError;
use tt_ports::database::DatabaseBackend;

use error::engine_error;

struct OpenStore {
    database: Database<f32>,
    options: DatabaseConfig,
}

#[derive(Default)]
struct SlotEntry {
    store: Option<OpenStore>,
    /// Saved config for namespaces suspended via `release_resources` so the next
    /// operation reopens transparently without losing caller handles.
    suspended_options: Option<DatabaseConfig>,
}

type Slot = Arc<AsyncMutex<SlotEntry>>;

pub struct TriviumDatabaseBackend {
    root: PathBuf,
    // Slots survive close so a concurrent reopen cannot acquire a second owner.
    instances: Mutex<BTreeMap<String, Slot>>,
}

impl TriviumDatabaseBackend {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            instances: Mutex::new(BTreeMap::new()),
        }
    }

    fn slot(&self, namespace: &str) -> Result<Slot, DomainError> {
        if namespace.is_empty()
            || namespace.len() > 128
            || !namespace.bytes().all(|ch| {
                ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == b'-' || ch == b'_'
            })
        {
            return Err(DomainError::InvalidData(
                "Database namespace must contain 1–128 lowercase ASCII letters, digits, '-' or '_'"
                    .into(),
            ));
        }
        let mut instances = self
            .instances
            .lock()
            .map_err(|_| DomainError::InternalError("Database registry lock poisoned".into()))?;
        Ok(instances.entry(namespace.into()).or_default().clone())
    }

    fn slots(&self) -> Result<Vec<(String, Slot)>, DomainError> {
        let instances = self
            .instances
            .lock()
            .map_err(|_| DomainError::InternalError("Database registry lock poisoned".into()))?;
        Ok(instances
            .iter()
            .map(|(name, slot)| (name.clone(), slot.clone()))
            .collect())
    }

    async fn run(
        slot: Slot,
        operation: impl FnOnce(&mut SlotEntry) -> Result<DatabaseResponse, DomainError> + Send + 'static,
    ) -> Result<DatabaseResponse, DomainError> {
        // Serialize each namespace; use native concurrent reads if measured
        // contention warrants it. Wait asynchronously, before occupying a blocking thread.
        let mut entry = slot.lock_owned().await;
        tokio::task::spawn_blocking(move || operation(&mut entry))
            .await
            .map_err(|error| DomainError::InternalError(format!("Database task failed: {error}")))?
    }

    fn open_store(
        namespace: &str,
        path: &Path,
        mut resolved: DatabaseConfig,
        requested_dim: Option<usize>,
    ) -> Result<OpenStore, DomainError> {
        // 0.8.8 flush writes even an unloaded text index. Preserve existing
        // sidecars regardless of the caller's preload preference.
        if path.with_extension("tdb.text").exists() {
            resolved.load_text_index = true;
        }
        let config =
            options::open_config(&resolved).map_err(|error| engine_error(namespace, error))?;
        let path_str = path
            .to_str()
            .ok_or_else(|| DomainError::InvalidData("Database path must be UTF-8".into()))?;
        let database = Database::open_with_config(path_str, config)
            .map_err(|error| engine_error(namespace, error))?;
        if requested_dim.is_some_and(|dim| dim != database.dim()) {
            return Err(DomainError::Conflict(format!(
                "Database {namespace} has dimension {}, requested {}",
                database.dim(),
                config.dim
            )));
        }
        resolved.dim = database.dim();
        Ok(OpenStore {
            database,
            options: resolved,
        })
    }

    fn namespace_path(&self, namespace: &str) -> PathBuf {
        // Prefix avoids Windows device names such as CON; lowercase avoids case aliases.
        self.root
            .join(format!("db-{namespace}"))
            .join("database.tdb")
    }

    async fn open(
        &self,
        namespace: String,
        requested: DatabaseOpenOptions,
    ) -> Result<DatabaseResponse, DomainError> {
        let slot = self.slot(&namespace)?;
        let path = self.namespace_path(&namespace);
        Self::run(slot, move |entry| {
            let requested_dim = requested.dim;
            let active_options = entry
                .store
                .as_ref()
                .map(|store| &store.options)
                .or(entry.suspended_options.as_ref());
            let mut resolved = options::resolve_open_options(requested, active_options);
            if let Some(current) = &entry.store {
                // Preloading only applies when a native instance is first opened.
                resolved.load_text_index = current.options.load_text_index;
                if current.options != resolved {
                    return Err(DomainError::Conflict(format!(
                        "Database {namespace} is already open with different options; \
                         close it before changing configuration"
                    )));
                }
            } else {
                if let Some(suspended) = &entry.suspended_options {
                    resolved.load_text_index = suspended.load_text_index;
                    if *suspended != resolved {
                        return Err(DomainError::Conflict(format!(
                            "Database {namespace} is already open with different options; \
                             close it before changing configuration"
                        )));
                    }
                }
                let opened = Self::open_store(&namespace, &path, resolved, requested_dim)?;
                resolved = opened.options.clone();
                entry.store = Some(opened);
                entry.suspended_options = None;
            }
            Ok(DatabaseResponse::Open(OpenDatabase {
                namespace,
                dim: resolved.dim,
                options: resolved,
            }))
        })
        .await
    }

    async fn maintain_all(
        &self,
        close: bool,
        preserve_reopen: bool,
    ) -> Result<DatabaseResponse, DomainError> {
        let mut first_error = None;
        for (namespace, slot) in self.slots()? {
            let directory = self.root.join(format!("db-{namespace}"));
            let result = Self::run(slot, move |entry| {
                if entry.store.is_none() {
                    if close && !preserve_reopen {
                        entry.suspended_options = None;
                    }
                    return Ok(DatabaseResponse::Unit);
                }
                let suspended_options = if close && preserve_reopen {
                    entry.store.as_ref().map(|store| store.options.clone())
                } else {
                    None
                };
                // Use file time; track memory-only writes only if users need finer ordering.
                let modified = database_modified(&directory).map_err(|error| {
                    DomainError::InternalError(format!(
                        "Read database {namespace} modification time: {error}"
                    ))
                })?;
                let result = maintain(&mut entry.store, &namespace, close);
                if close && result.is_ok() {
                    entry.suspended_options = suspended_options;
                }
                // A transfer preparation must not make an old copy look newer, even on retry.
                let restored = restore_database_modified(&directory, modified).map_err(|error| {
                    DomainError::InternalError(format!(
                        "Restore database {namespace} modification time: {error}"
                    ))
                });
                result.and(restored.map(|()| DatabaseResponse::Unit))
            })
            .await;
            if let Err(error) = result {
                first_error.get_or_insert(error);
            }
        }
        match first_error {
            Some(error) => Err(error),
            None => Ok(DatabaseResponse::Unit),
        }
    }
}

fn database_files(directory: &Path) -> std::io::Result<Vec<PathBuf>> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(directory)? {
        let entry = entry?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if (name == "database.tdb" || name.starts_with("database.tdb."))
            && name != "database.tdb.lock"
            && !name.ends_with(".tmp")
            && entry.file_type()?.is_file()
        {
            files.push(entry.path());
        }
    }
    Ok(files)
}

fn database_modified(directory: &Path) -> std::io::Result<Option<SystemTime>> {
    let mut modified = None;
    for path in database_files(directory)? {
        modified = modified.max(Some(path.metadata()?.modified()?));
    }
    Ok(modified)
}

fn restore_database_modified(
    directory: &Path,
    modified: Option<SystemTime>,
) -> std::io::Result<()> {
    if let Some(modified) = modified {
        for path in database_files(directory)? {
            std::fs::OpenOptions::new()
                .write(true)
                .open(path)?
                .set_modified(modified)?;
        }
    }
    Ok(())
}

fn maintain(
    store: &mut Option<OpenStore>,
    namespace: &str,
    close: bool,
) -> Result<DatabaseResponse, DomainError> {
    if let Some(current) = store {
        if close {
            current
                .database
                .close()
                .map_err(|error| engine_error(namespace, error))?;
            *store = None;
        } else {
            current
                .database
                .flush()
                .map_err(|error| engine_error(namespace, error))?;
        }
    }
    Ok(DatabaseResponse::Unit)
}

#[async_trait]
impl DatabaseBackend for TriviumDatabaseBackend {
    async fn execute(&self, request: DatabaseRequest) -> Result<DatabaseResponse, DomainError> {
        match request {
            DatabaseRequest::Open { namespace, options } => self.open(namespace, options).await,
            DatabaseRequest::Close { namespace } => {
                let slot = self.slot(&namespace)?;
                Self::run(slot, move |entry| {
                    let response = maintain(&mut entry.store, &namespace, true)?;
                    entry.suspended_options = None;
                    Ok(response)
                })
                .await
            }
            DatabaseRequest::ListNamespaces => {
                let mut names = Vec::new();
                for (name, slot) in self.slots()? {
                    let entry = slot.lock().await;
                    if entry.store.is_some() || entry.suspended_options.is_some() {
                        names.push(name);
                    }
                }
                Ok(DatabaseResponse::Namespaces(names))
            }
            DatabaseRequest::Execute {
                namespace,
                operation,
            } => {
                let slot = self.slot(&namespace)?;
                let path = self.namespace_path(&namespace);
                Self::run(slot, move |entry| {
                    if entry.store.is_none()
                        && let Some(options) = entry.suspended_options.clone()
                    {
                        let reopened = Self::open_store(&namespace, &path, options, None)?;
                        entry.store = Some(reopened);
                        entry.suspended_options = None;
                    }
                    let store = entry.store.as_mut().ok_or_else(|| {
                        DomainError::NotFound(format!("Database {namespace} is not open"))
                    })?;
                    operations::execute(&mut store.database, &namespace, *operation)
                        .map_err(|error| engine_error(&namespace, error))
                })
                .await
            }
            DatabaseRequest::FlushAll => self.maintain_all(false, false).await,
            DatabaseRequest::CloseAll => self.maintain_all(true, false).await,
        }
    }

    async fn release_resources(&self) -> Result<(), DomainError> {
        self.maintain_all(true, true).await.map(|_| ())
    }
}

#[cfg(test)]
mod tests;
