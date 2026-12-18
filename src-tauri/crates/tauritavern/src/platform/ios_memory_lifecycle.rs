//! iOS background, foreground, and memory-warning lifecycle hooks.
//!
//! Releases idle Rust caches, database handles/file locks, and stale HTTP pools
//! when iOS moves the app to the background or raises a memory warning, while
//! preserving in-flight AI generation streams and their active resources so
//! replies can finish while the user switches to another app.

use std::cell::{Cell, RefCell};
use std::ptr::NonNull;
use std::sync::{Arc, Mutex};

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::AnyObject;
use objc2::{MainThreadMarker, class, msg_send};
use objc2_foundation::NSString;
use objc2_ui_kit::{UIApplication, UIBackgroundTaskIdentifier, UIBackgroundTaskInvalid};
use tauri::{AppHandle, Emitter, Manager};
use tt_adapter_http::HttpClientPool;

use crate::app::AppState;

const EVENT_IOS_BACKGROUND_TRIM: &str = "tauritavern-ios-background-trim";
const EVENT_IOS_MEMORY_WARNING: &str = "tauritavern-ios-memory-warning";
const EVENT_IOS_FOREGROUND_RESUME: &str = "tauritavern-ios-foreground-resume";

thread_local! {
    static INSTALLED: Cell<bool> = const { Cell::new(false) };
    static NOTIFICATION_OBSERVERS: RefCell<Vec<Retained<AnyObject>>> = const { RefCell::new(Vec::new()) };
}

/// Installs process-wide iOS lifecycle notification observers on the main thread.
/// Idempotent: repeated calls after a complete install are no-ops, and partial
/// registration failures roll back so a subsequent call can retry.
pub(crate) fn install(app_handle: &AppHandle) {
    let handle = app_handle.clone();
    if let Err(error) = app_handle.run_on_main_thread(move || {
        // SAFETY: Dispatched to the iOS main thread via `run_on_main_thread`.
        unsafe { install_on_main_thread(handle) };
    }) {
        tracing::warn!("Failed to schedule iOS memory lifecycle observers: {error}");
    }
}

/// Removes all registered notification observers on the main thread.
#[allow(dead_code)]
pub(crate) fn teardown(app_handle: &AppHandle) {
    if let Err(error) = app_handle.run_on_main_thread(|| {
        // SAFETY: Dispatched to the iOS main thread via `run_on_main_thread`.
        unsafe { remove_all_observers_on_main_thread() };
    }) {
        tracing::warn!("Failed to schedule iOS memory lifecycle teardown: {error}");
    }
}

unsafe fn install_on_main_thread(app_handle: AppHandle) {
    if INSTALLED.with(Cell::get) {
        return;
    }

    let center: Retained<AnyObject> =
        unsafe { msg_send![class!(NSNotificationCenter), defaultCenter] };

    let mut registered = Vec::with_capacity(3);
    let specs: [(&str, fn(AppHandle)); 3] = [
        (
            "UIApplicationDidEnterBackgroundNotification",
            handle_did_enter_background,
        ),
        (
            "UIApplicationDidReceiveMemoryWarningNotification",
            handle_memory_warning,
        ),
        (
            "UIApplicationWillEnterForegroundNotification",
            handle_will_enter_foreground,
        ),
    ];

    for (name, handler) in specs {
        let Some(token) =
            (unsafe { register_observer(&center, name, app_handle.clone(), handler) })
        else {
            tracing::warn!(
                notification = name,
                "Failed to register iOS lifecycle observer; rolling back partial install"
            );
            for token in registered {
                unsafe {
                    let _: () = msg_send![&*center, removeObserver: &*token];
                }
            }
            return;
        };
        registered.push(token);
    }

    NOTIFICATION_OBSERVERS.with(|observers| {
        *observers.borrow_mut() = registered;
    });
    INSTALLED.with(|installed| installed.set(true));
}

unsafe fn remove_all_observers_on_main_thread() {
    let tokens =
        NOTIFICATION_OBSERVERS.with(|observers| std::mem::take(&mut *observers.borrow_mut()));
    if !tokens.is_empty() {
        let center: Retained<AnyObject> =
            unsafe { msg_send![class!(NSNotificationCenter), defaultCenter] };
        for token in tokens {
            unsafe {
                let _: () = msg_send![&*center, removeObserver: &*token];
            }
        }
    }
    INSTALLED.with(|installed| installed.set(false));
}

unsafe fn register_observer(
    center: &AnyObject,
    notification_name: &str,
    app_handle: AppHandle,
    handler: fn(AppHandle),
) -> Option<Retained<AnyObject>> {
    let name = NSString::from_str(notification_name);
    let block: RcBlock<dyn Fn(NonNull<AnyObject>)> = RcBlock::new(move |_notification| {
        handler(app_handle.clone());
    });
    unsafe {
        msg_send![
            center,
            addObserverForName: &*name,
            object: std::ptr::null::<AnyObject>(),
            queue: std::ptr::null::<AnyObject>(),
            usingBlock: &*block
        ]
    }
}

#[derive(Default)]
struct BackgroundTaskState {
    identifier: Option<UIBackgroundTaskIdentifier>,
    ended: bool,
}

fn store_background_task_identifier(
    slot: &Arc<Mutex<BackgroundTaskState>>,
    identifier: UIBackgroundTaskIdentifier,
    application: &UIApplication,
) {
    let should_end = {
        let mut state = slot.lock().expect("iOS bg task mutex poisoned");
        if state.ended {
            true
        } else {
            state.identifier = Some(identifier);
            false
        }
    };
    if should_end {
        application.endBackgroundTask(identifier);
    }
}

fn handle_did_enter_background(app_handle: AppHandle) {
    if let Err(error) = app_handle.emit(EVENT_IOS_BACKGROUND_TRIM, ()) {
        tracing::debug!("Failed to emit iOS background trim event: {error}");
    }

    let bg_task_slot: Arc<Mutex<BackgroundTaskState>> =
        Arc::new(Mutex::new(BackgroundTaskState::default()));
    if let Some(marker) = MainThreadMarker::new() {
        let application = UIApplication::sharedApplication(marker);
        let expiration_slot = bg_task_slot.clone();
        let expiration_handler: RcBlock<dyn Fn()> = RcBlock::new(move || {
            // UIKit invokes expiration handlers on the main thread.
            end_background_task_if_main_thread(&expiration_slot);
        });
        let name = NSString::from_str("TauriTavern background memory trim");
        let identifier = application
            .beginBackgroundTaskWithName_expirationHandler(Some(&name), Some(&expiration_handler));
        if identifier != unsafe { UIBackgroundTaskInvalid } {
            store_background_task_identifier(&bg_task_slot, identifier, &application);
        }
    }

    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        trim_backend_resources(&handle, "background").await;
        let finish_slot = bg_task_slot.clone();
        let _ = handle.run_on_main_thread(move || {
            end_background_task_if_main_thread(&finish_slot);
        });
    });
}

fn handle_memory_warning(app_handle: AppHandle) {
    tracing::warn!("iOS memory warning received; releasing idle backend and webview caches");
    if let Err(error) = app_handle.emit(EVENT_IOS_MEMORY_WARNING, ()) {
        tracing::debug!("Failed to emit iOS memory warning event: {error}");
    }

    let handle = app_handle.clone();
    tauri::async_runtime::spawn(async move {
        // Release idle database/vector caches when possible; skip rather than wait
        // if a generation is active or the OS is about to suspend the process.
        trim_backend_resources(&handle, "memory_warning").await;
    });
}

fn handle_will_enter_foreground(app_handle: AppHandle) {
    // Reset cached pools even while a stream is active. In-flight requests hold
    // cloned clients; future requests will obtain clients with fresh sockets.
    if let Some(http_pool) = app_handle.try_state::<Arc<HttpClientPool>>() {
        http_pool.reset_connections();
    }

    if let Err(error) = app_handle.emit(EVENT_IOS_FOREGROUND_RESUME, ()) {
        tracing::debug!("Failed to emit iOS foreground resume event: {error}");
    }
}

async fn trim_backend_resources(app_handle: &AppHandle, reason: &'static str) {
    let Some(state) = app_handle.try_state::<Arc<AppState>>() else {
        return;
    };

    // Evicting cache entries is safe during an active generation: operations hold
    // their own Arc references. Never spin or wait under memory pressure.
    state.services.tokenization_service.evict_cached();

    let Some(_trim) = state.services.generation_runtime.try_begin_lifecycle_trim() else {
        tracing::info!(
            reason,
            "Skipped database/cache trim while generation is active"
        );
        return;
    };

    if let Some(http_pool) = app_handle.try_state::<Arc<HttpClientPool>>() {
        http_pool.reset_connections();
    }

    state.services.vector_service.release_resources().await;
    if let Err(error) = state.services.database_service.release_resources().await {
        tracing::warn!(
            reason,
            "Failed to release TriviumDB resources during iOS memory trim: {error}"
        );
    }

    tracing::info!(reason, "Completed full iOS backend memory trim");
}

/// Ends the tracked background task exactly once. Must only be called on the main thread
/// so the identifier is never taken and dropped without calling `endBackgroundTask`.
fn end_background_task_if_main_thread(slot: &Arc<Mutex<BackgroundTaskState>>) {
    let Some(marker) = MainThreadMarker::new() else {
        tracing::warn!(
            "Attempted to end iOS background task off the main thread; retaining identifier"
        );
        return;
    };
    let identifier = {
        let mut state = slot.lock().expect("iOS bg task mutex poisoned");
        state.ended = true;
        state.identifier.take()
    };
    if let Some(identifier) = identifier {
        UIApplication::sharedApplication(marker).endBackgroundTask(identifier);
    }
}
