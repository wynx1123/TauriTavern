// @ts-check

import { getCurrentWindow, listen } from '../../../../tauri-bridge.js';
import { clearAllParkedManagedIframes } from '../../adapters/embedded-runtime/managed-iframe-parking-lot.js';
import { hostPlatform } from '../../../../scripts/util/host-identity.js';

/**
 * @typedef {(reason: string) => unknown | Promise<unknown>} LifecycleFlushHandler
 */

export const TAURI_GRACEFUL_EXIT_EVENT = 'tauritavern-graceful-exit-requested';
export const TAURI_IOS_BACKGROUND_TRIM_EVENT = 'tauritavern-ios-background-trim';
export const TAURI_IOS_MEMORY_WARNING_EVENT = 'tauritavern-ios-memory-warning';
export const TAURI_IOS_FOREGROUND_RESUME_EVENT = 'tauritavern-ios-foreground-resume';
const BACKGROUND_SUSPENDED_CLASS = 'tt-bg-suspended';

/**
 * @returns {boolean}
 */
function defaultIsIosHost() {
    try {
        return hostPlatform() === 'ios';
    } catch {
        return false;
    }
}

/**
 * @typedef {{ classList?: { add: (name: string) => void; remove: (name: string) => void } }} LifecycleDocumentElement
 * @param {{
 *   windowObject: Pick<Window, 'addEventListener' | 'removeEventListener'>;
 *   documentObject: Pick<Document, 'addEventListener' | 'removeEventListener' | 'visibilityState'> & { documentElement?: LifecycleDocumentElement | null };
 *   listen?: (event: string, handler: () => Promise<void>) => Promise<() => void>;
 *   getCurrentWindow?: () => { destroy: () => Promise<void> };
 *   logger?: Pick<Console, 'error'>;
 *   isIosHost?: () => boolean;
 *   clearParkedIframes?: () => number;
 * }} deps
 */
export function createLifecycleFlushService({
    windowObject, documentObject, listen: listenNative = listen,
    getCurrentWindow: currentWindow = getCurrentWindow, logger = console,
    isIosHost = defaultIsIosHost, clearParkedIframes = clearAllParkedManagedIframes,
}) {
    /** @type {Map<string, { handler: LifecycleFlushHandler; priority: number }>} */
    const handlers = new Map();
    let installed = false;
    /** @type {Promise<void> | null} */
    let flushPromise = null;
    /** @type {(() => void) | null} */
    let nativeExitUnlisten = null;
    let nativeExitPending = false;
    let nativeExitInstallVersion = 0;

    /**
     * @param {string} name
     * @param {LifecycleFlushHandler} handler
     * @param {{ priority?: number }} [options]
     */
    function register(name, handler, { priority = 0 } = {}) {
        if (!name || typeof handler !== 'function') {
            throw new TypeError('Lifecycle flush handlers require a name and function');
        }
        if (!Number.isFinite(priority)) {
            throw new TypeError('Lifecycle flush handler priority must be finite');
        }

        handlers.set(name, { handler, priority });
        return () => {
            if (handlers.get(name)?.handler === handler) {
                handlers.delete(name);
            }
        };
    }

    /** @param {string} reason */
    function flush(reason) {
        if (flushPromise) {
            return flushPromise;
        }

        const orderedHandlers = Array.from(handlers.entries())
            .sort((left, right) => left[1].priority - right[1].priority);
        /** @type {unknown[]} */
        const failures = [];
        /** @param {[string, { handler: LifecycleFlushHandler; priority: number }]} entry */
        const runHandler = ([name, { handler }]) => {
            try {
                return Promise.resolve(handler(reason)).then(() => {}).catch(error => {
                    logger.error(`Lifecycle flush handler failed: ${name}`, error);
                    failures.push(error);
                });
            } catch (error) {
                logger.error(`Lifecycle flush handler failed: ${name}`, error);
                failures.push(error);
                return Promise.resolve();
            }
        };

        let chain = Promise.resolve();
        for (const entry of orderedHandlers) {
            chain = chain.then(() => runHandler(entry));
        }
        flushPromise = chain.then(() => {
            if (failures.length > 0) {
                throw failures[0];
            }
        }).finally(() => {
            flushPromise = null;
        });
        return flushPromise;
    }

    /** @param {string} reason */
    const flushInBackground = reason => void flush(reason).catch(error => {
        logger.error(`Lifecycle flush failed: ${reason}`, error);
    });

    const applyBackgroundMemoryTrim = () => {
        if (!isIosHost()) {
            return;
        }
        clearParkedIframes();
        documentObject.documentElement?.classList?.add(BACKGROUND_SUSPENDED_CLASS);
    };

    const restoreForegroundVisuals = () => {
        documentObject.documentElement?.classList?.remove(BACKGROUND_SUSPENDED_CLASS);
    };

    const onPageHide = () => {
        applyBackgroundMemoryTrim();
        flushInBackground('pagehide');
    };
    const onBeforeUnload = () => flushInBackground('beforeunload');
    const onVisibilityChange = () => {
        if (documentObject.visibilityState === 'hidden') {
            applyBackgroundMemoryTrim();
            flushInBackground('visibilitychange:hidden');
        } else if (documentObject.visibilityState === 'visible') {
            restoreForegroundVisuals();
        }
    };

    function installNativeExitHandler() {
        const installVersion = ++nativeExitInstallVersion;
        void listenNative(TAURI_GRACEFUL_EXIT_EVENT, async () => {
            if (nativeExitPending) {
                return;
            }

            nativeExitPending = true;
            try {
                await flush('tauri:exit-requested');
                await currentWindow().destroy();
            } catch (error) {
                nativeExitPending = false;
                logger.error('Lifecycle flush failed; keeping the app open', error);
            }
        }).then(/** @param {() => void} unlisten */ unlisten => {
            if (installed && installVersion === nativeExitInstallVersion) {
                nativeExitUnlisten = unlisten;
            } else {
                unlisten();
            }
        }).catch(/** @param {unknown} error */ error => {
            logger.error('Failed to install the native exit handler', error);
        });
    }

    function install() {
        if (installed) {
            return;
        }

        installed = true;
        windowObject.addEventListener('pagehide', onPageHide);
        windowObject.addEventListener('beforeunload', onBeforeUnload);
        documentObject.addEventListener('visibilitychange', onVisibilityChange);
        installNativeExitHandler();
    }

    function uninstall() {
        if (!installed) {
            return;
        }

        installed = false;
        nativeExitInstallVersion += 1;
        windowObject.removeEventListener('pagehide', onPageHide);
        windowObject.removeEventListener('beforeunload', onBeforeUnload);
        documentObject.removeEventListener('visibilitychange', onVisibilityChange);
        nativeExitUnlisten?.();
        nativeExitUnlisten = null;
        restoreForegroundVisuals();
        nativeExitPending = false;
    }

    return {
        register,
        flush,
        install,
        uninstall,
        waitForIdle: () => flushPromise ?? Promise.resolve(),
    };
}

/** @type {ReturnType<typeof createLifecycleFlushService> | undefined} */
let defaultService;

function getDefaultService() {
    defaultService ??= createLifecycleFlushService({
        windowObject: window,
        documentObject: document,
    });
    return defaultService;
}

/**
 * @param {string} name
 * @param {LifecycleFlushHandler} handler
 * @param {{ priority?: number }} [options]
 */
export function registerLifecycleFlushHandler(name, handler, options) {
    return getDefaultService().register(name, handler, options);
}

/** @param {string} reason */
export function flushLifecycleState(reason) {
    return getDefaultService().flush(reason);
}

export function createIosLifecycleListenerInstaller({ listen: listenNative, handlers }) {
    let desired = false;
    let installed = false;
    let version = 0;
    /** @type {Promise<void> | null} */
    let installPromise = null;
    /** @type {Array<() => void>} */
    let unlistens = [];

    function uninstall() {
        desired = false;
        installed = false;
        version += 1;
        installPromise = null;
        const active = unlistens;
        unlistens = [];
        for (const unlisten of active) {
            try { unlisten(); } catch { /* stale listener cleanup is best effort */ }
        }
    }

    function install() {
        desired = true;
        if (installed || installPromise) return;
        const installVersion = ++version;
        const pending = Promise.allSettled(handlers.map(([event, callback]) =>
            listenNative(event, async () => {
                if (desired && installed && version === installVersion) callback();
            }),
        )).then(results => {
            const registered = results
                .filter(result => result.status === 'fulfilled' && typeof result.value === 'function')
                .map(result => result.value);
            const succeeded = registered.length === handlers.length;
            if (desired && version === installVersion && succeeded) {
                unlistens = registered;
                installed = true;
                return;
            }
            for (const unlisten of registered) {
                try { unlisten(); } catch { /* partial/stale install rollback */ }
            }
        }).finally(() => {
            if (version === installVersion) installPromise = null;
        });
        installPromise = pending;
    }

    return { install, uninstall, isInstalled: () => installed };
}

const iosLifecycleListeners = createIosLifecycleListenerInstaller({
    listen,
    handlers: [
        [TAURI_IOS_BACKGROUND_TRIM_EVENT, () => {
            clearAllParkedManagedIframes();
            document.documentElement?.classList.add(BACKGROUND_SUSPENDED_CLASS);
            void flushLifecycleState('ios:background-trim').catch(() => {});
        }],
        [TAURI_IOS_MEMORY_WARNING_EVENT, () => clearAllParkedManagedIframes()],
        [TAURI_IOS_FOREGROUND_RESUME_EVENT, () => {
            document.documentElement?.classList.remove(BACKGROUND_SUSPENDED_CLASS);
        }],
    ],
});

export function uninstallIosLifecycleListeners() {
    iosLifecycleListeners.uninstall();
}

function installIosLifecycleListeners() {
    if (!defaultIsIosHost()) {
        return;
    }
    iosLifecycleListeners.install();
}


export function installLifecycleFlushHandlers() {
    getDefaultService().install();
    installIosLifecycleListeners();
}
