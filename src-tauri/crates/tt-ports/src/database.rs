use async_trait::async_trait;
use tt_contracts::database::{DatabaseRequest, DatabaseResponse};
use tt_domain::errors::DomainError;

#[async_trait]
pub trait DatabaseBackend: Send + Sync {
    async fn execute(&self, request: DatabaseRequest) -> Result<DatabaseResponse, DomainError>;

    /// Releases open database handles/caches when backgrounded while keeping logical
    /// namespaces available to reopen lazily on the next operation.
    async fn release_resources(&self) -> Result<(), DomainError> {
        self.execute(DatabaseRequest::FlushAll).await.map(|_| ())
    }
}

/// Hold exclusive database access while Sync reads or replaces native files.
#[async_trait]
pub trait DatabaseFileAccess: Send + Sync {
    async fn prepare_sync(
        &self,
        receiving: bool,
    ) -> Result<tokio::sync::OwnedRwLockWriteGuard<()>, DomainError>;
}
