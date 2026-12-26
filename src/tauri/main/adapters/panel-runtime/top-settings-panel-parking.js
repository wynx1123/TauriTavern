// @ts-check

import { isTopLevelDrawerOpen, subscribeDrawerState } from '../../../../scripts/drawers.js';

import { PanelRuntimeKind } from '../../services/panel-runtime/panel-runtime-kinds.js';

/**
 * @typedef {import('../../services/embedded-runtime/embedded-runtime-manager.js').createEmbeddedRuntimeManager} createEmbeddedRuntimeManager
 * @typedef {ReturnType<createEmbeddedRuntimeManager>} EmbeddedRuntimeManager
 */

const LEFT_NAV_MAIN_API_BLOCKS = Object.freeze({
    koboldhorde: {
        settingsId: 'kobold_api-settings',
        presetsId: 'kobold_api-presets',
        rangesId: null,
        streamingId: null,
    },
    kobold: {
        settingsId: 'kobold_api-settings',
        presetsId: 'kobold_api-presets',
        rangesId: null,
        streamingId: 'streaming_kobold_block',
    },
    textgenerationwebui: {
        settingsId: 'textgenerationwebui_api-settings',
        presetsId: 'textgenerationwebui_api-presets',
        rangesId: null,
        streamingId: 'streaming_textgenerationwebui_block',
    },
    novel: {
        settingsId: 'novel_api-settings',
        presetsId: 'novel_api-presets',
        rangesId: 'range_block_novel',
        streamingId: 'streaming_novel_block',
    },
    openai: {
        settingsId: 'openai_settings',
        presetsId: 'openai_api-presets',
        rangesId: 'range_block_openai',
        streamingId: null,
    },
});

// Keep controls read from outside this drawer connected in every profile.
const LEFT_NAV_REQUIRED_ANCHORS = Object.freeze([
    '#range_block_openai', // onModelChange reads max through the DOM; parking yields NaN.
    '#openai_reasoning_effort_block', // The assistant reads data-source after APP_READY.
    '#common-gen-settings-block', // Text completion props updates #max_context via restoreNumericInput.
    '#kobold_api-settings', // Switching Kobold presets updates controls and sampler order via the DOM.
    '#textgenerationwebui_api-settings', // Switching types or presets updates controls via restoreNumericInput.
]);

// `compat` only: keep these selectable while parked, for third-party scripts.
const LEFT_NAV_COMPAT_ANCHORS = Object.freeze([
    '#kobold_api-presets',
    '#openai_api-presets',
    '#textgenerationwebui_api-presets',
    '#completion_prompt_manager',
]);

/**
 * @param {string} id
 * @param {string} display
 */
function setDisplay(id, display) {
    const el = document.getElementById(id);
    if (!(el instanceof HTMLElement)) {
        throw new Error(`PanelParking(left-nav): #${id} not found`);
    }
    el.style.display = display;
}

function syncLeftNavMainApiUi() {
    const mainApi = document.getElementById('main_api');
    if (!(mainApi instanceof HTMLSelectElement)) {
        throw new Error('PanelParking(left-nav): #main_api <select> not found');
    }

    const selected = String(mainApi.value || '').trim();
    const active = /** @type {keyof typeof LEFT_NAV_MAIN_API_BLOCKS} */ (selected);
    if (!Object.prototype.hasOwnProperty.call(LEFT_NAV_MAIN_API_BLOCKS, active)) {
        return;
    }

        for (const [apiName, blocks] of Object.entries(LEFT_NAV_MAIN_API_BLOCKS)) {
            if (apiName === active) {
                continue;
            }

            setDisplay(blocks.settingsId, 'none');
            setDisplay(blocks.presetsId, 'none');
            if (blocks.rangesId) {
                setDisplay(blocks.rangesId, 'none');
            }
            if (blocks.streamingId) {
                setDisplay(blocks.streamingId, 'none');
            }
        }

        const activeBlocks = LEFT_NAV_MAIN_API_BLOCKS[active];
        if (activeBlocks.streamingId) {
            setDisplay(activeBlocks.streamingId, 'block');
        }
        setDisplay(activeBlocks.settingsId, 'block');
        if (activeBlocks.rangesId) {
            setDisplay(activeBlocks.rangesId, 'block');
        }
        setDisplay(activeBlocks.presetsId, active === 'openai' ? 'flex' : 'block');

    setDisplay('ai_module_block_novel', active === 'novel' ? 'block' : 'none');

    const textgenType = document.getElementById('textgen_type');
    const isOpenRouter = textgenType instanceof HTMLSelectElement && String(textgenType.value || '').trim() === 'openrouter';
    const showPromptCost = active === 'textgenerationwebui' && isOpenRouter;
    setDisplay('prompt_cost_block', showPromptCost ? 'block' : 'none');

    setDisplay('common-gen-settings-block', active === 'openai' ? 'none' : 'block');
}

/**
 * @param {EmbeddedRuntimeManager} manager
 * @param {{ panelId: string; parkedSelector: string; pinnedSelectors?: readonly string[]; afterHydrate?: (reason: string) => void }} config
 */
function registerDrawerParking(manager, { panelId, parkedSelector, pinnedSelectors = [], afterHydrate }) {
    const host = document.getElementById(panelId);
    if (!(host instanceof HTMLElement)) {
        throw new Error(`PanelParking: #${panelId} not found`);
    }

    const drawer = host.closest('.drawer');
    if (!(drawer instanceof HTMLElement)) {
        throw new Error(`PanelParking(${panelId}): .drawer ancestor not found`);
    }

    const toggle = drawer.querySelector('.drawer-toggle');
    if (!(toggle instanceof HTMLElement)) {
        throw new Error(`PanelParking(${panelId}): .drawer-toggle not found`);
    }

    const parkedRoot = host.querySelector(parkedSelector);
    if (!(parkedRoot instanceof HTMLElement)) {
        throw new Error(`PanelParking(${panelId}): parked root not found: ${parkedSelector}`);
    }

    /** @type {{ park: () => void; restore: () => void } | null} */
    let pinned = null;
    if (Array.isArray(pinnedSelectors) && pinnedSelectors.length > 0) {
        const anchorZone = document.createElement('div');
        anchorZone.dataset.ttPanelAnchorZone = panelId;
        anchorZone.style.display = 'none';
        host.appendChild(anchorZone);

        /** @type {Array<{ selector: string; start: Comment; end: Comment; slot: HTMLElement }>} */
        const ranges = [];
        for (const rawSelector of pinnedSelectors) {
            const selector = String(rawSelector || '').trim();
            if (!selector) {
                continue;
            }

            const anchor = parkedRoot.querySelector(selector);
            if (!(anchor instanceof Element)) {
                throw new Error(`PanelParking(${panelId}): pinned selector not found in parked root: ${selector}`);
            }

            const parent = anchor.parentNode;
            if (!parent) {
                throw new Error(`PanelParking(${panelId}): pinned selector has no parent: ${selector}`);
            }

            const start = document.createComment(`tt:pinned-start:${panelId}:${selector}`);
            const end = document.createComment(`tt:pinned-end:${panelId}:${selector}`);
            parent.insertBefore(start, anchor);
            parent.insertBefore(end, anchor.nextSibling);

            const slot = document.createElement('div');
            slot.dataset.ttPinnedSelector = selector;
            anchorZone.appendChild(slot);

            ranges.push({ selector, start, end, slot });
        }

        pinned = {
            park: () => {
                for (const r of ranges) {
                    const parent = r.start.parentNode;
                    if (!parent) {
                        throw new Error(`PanelParking(${panelId}): pinned start lost: ${r.selector}`);
                    }
                    if (r.end.parentNode !== parent) {
                        throw new Error(`PanelParking(${panelId}): pinned range split: ${r.selector}`);
                    }

                    while (r.start.nextSibling && r.start.nextSibling !== r.end) {
                        r.slot.appendChild(r.start.nextSibling);
                    }
                }
            },
            restore: () => {
                for (const r of ranges) {
                    const parent = r.start.parentNode;
                    if (!parent) {
                        throw new Error(`PanelParking(${panelId}): pinned start lost: ${r.selector}`);
                    }
                    if (r.end.parentNode !== parent) {
                        throw new Error(`PanelParking(${panelId}): pinned range split: ${r.selector}`);
                    }

                    while (r.slot.firstChild) {
                        parent.insertBefore(r.slot.firstChild, r.end);
                    }
                }
            },
        };
    }

    const anchor = document.createComment(`tt:panel-park:${panelId}`);
    const parent = parkedRoot.parentNode;
    if (!parent) {
        throw new Error(`PanelParking(${panelId}): parked root has no parent`);
    }
    parent.insertBefore(anchor, parkedRoot.nextSibling);

    const slotId = `panel:${panelId}`;

    /** @param {string} reason */
    const hydrate = (reason) => {
        if (parkedRoot.isConnected) {
            if (pinned) {
                pinned.restore();
            }
            if (afterHydrate) {
                afterHydrate(reason);
            }
            return;
        }
        if (!anchor.parentNode) {
            throw new Error(`PanelParking(${panelId}).hydrate(${reason}): anchor lost`);
        }
        anchor.parentNode.insertBefore(parkedRoot, anchor);
        if (pinned) {
            pinned.restore();
        }
        if (afterHydrate) {
            afterHydrate(reason);
        }
    };

    /** @param {string} reason */
    const dehydrate = (reason) => {
        if (pinned) {
            pinned.park();
        }
        if (!parkedRoot.isConnected) {
            return;
        }
        parkedRoot.remove();
    };

    manager.register({
        id: slotId,
        kind: PanelRuntimeKind.DrawerContent,
        element: host,
        visibilityMode: 'manual',
        initialVisible: isTopLevelDrawerOpen(host),
        hydrate,
        dehydrate,
    });

    const onToggleClickCapture = () => {
        manager.setVisible(slotId, true);
        manager.reconcile();
    };
    toggle.addEventListener('click', onToggleClickCapture, true);

    const unsubscribeDrawer = subscribeDrawerState(host, () => {
        const open = isTopLevelDrawerOpen(host);
        manager.setVisible(slotId, open);
        if (open) {
            manager.reconcile();
        }
    });

    return {
        drawerId: typeof drawer.id === 'string' ? drawer.id : '',
        slotId,
        dispose: () => {
            unsubscribeDrawer();
            toggle.removeEventListener('click', onToggleClickCapture, true);
        },
    };
}

/**
 * Park the heaviest closed drawers under #top-settings-holder by
 * detaching their heavy subtrees from the main document tree.
 *
 * Controlled by `tauritavern-settings.panel_runtime_profile` (default: off).
 *
 * @param {{ manager: EmbeddedRuntimeManager }} options
 * @returns {{ pinnedSelectors: string[] }}
 */
export function installTopSettingsPanelParking({ manager }) {
    const leftNavPinnedSelectors = [
        ...LEFT_NAV_REQUIRED_ANCHORS,
        ...(manager.profile === 'compat' ? LEFT_NAV_COMPAT_ANCHORS : []),
    ];

    const registrations = [
        registerDrawerParking(manager, {
            panelId: 'left-nav-panel',
            parkedSelector: '.scrollableInner',
            pinnedSelectors: leftNavPinnedSelectors,
            afterHydrate: () => syncLeftNavMainApiUi(),
        }),
        // #AdvancedFormatting and #Backgrounds stay connected: code outside these drawers reads and writes them.
        registerDrawerParking(manager, {
            panelId: 'WorldInfo',
            // compat parks only the entry list, which holds nearly all World Info DOM. The lorebook
            // selects, pagination and editor buttons stay connected for the code that updates them.
            parkedSelector: manager.profile === 'compat' ? '#world_popup_entries_list' : '#wi-holder',
        }),
        registerDrawerParking(manager, { panelId: 'user-settings-block', parkedSelector: '#user-settings-block-content' }),
    ];

    /** @type {Array<[string, string]>} */
    const entries = [];
    for (const r of registrations) {
        if (r.drawerId) {
            entries.push([r.drawerId, r.slotId]);
        }
    }
    const slotByDrawerId = new Map(entries);

    document.addEventListener('click', (event) => {
        const target = event.target;
        if (!(target instanceof Element)) {
            return;
        }

        const opener = target.closest('.drawer-opener');
        if (!(opener instanceof HTMLElement)) {
            return;
        }

        const drawerId = String(opener.getAttribute('data-target') || '').trim();
        const slotId = drawerId ? slotByDrawerId.get(drawerId) : null;
        if (!slotId) {
            return;
        }

        manager.setVisible(slotId, true);
        manager.reconcile();
    }, true);

    manager.reconcile();

    return { pinnedSelectors: leftNavPinnedSelectors };
}

// Only first-party lazy list thumbnails. In particular, group_avatar_preview,
// editable images and chat avatars have consumers that read their live URL.
const avatarListImages = [
    '#rm_print_characters_block > .character_select > .avatar > img',
    '#rm_group_members > .group_member > .avatar > img',
    '#rm_group_add_members > .group_member > .avatar > img',
    '#user_avatar_block > .avatar-container > .avatar > img',
].join(', ');

/** @param {HTMLElement} panel */
function bindListThumbnails(panel) {
    /** @type {WeakMap<HTMLImageElement, string>} */
    const sources = new WeakMap();
    /** @param {boolean} open */
    function sync(open) {
        for (const image of panel.querySelectorAll(avatarListImages)) {
            if (!(image instanceof HTMLImageElement)) continue;
            const src = image.getAttribute('src');
            if (open) {
                const previous = sources.get(image);
                if (previous && src === null && !image.hasAttribute('srcset')) image.setAttribute('src', previous);
                sources.delete(image);
            } else if ((src?.startsWith('/thumbnail?type=avatar&') || src?.startsWith('/thumbnail?type=persona&'))
                && image.getAttribute('loading') === 'lazy' && !image.hasAttribute('srcset')) {
                sources.set(image, src);
                image.removeAttribute('src');
            }
        }
    }
    function project() {
        if (isTopLevelDrawerOpen(panel)) sync(true);
        // display remains visible until the last frame of a discrete close.
        else if (getComputedStyle(panel).display === 'none') sync(false);
    }
    /** @param {TransitionEvent} event */
    function onTransitionEnd(event) {
        if (event.target === panel && event.propertyName === 'display' && !isTopLevelDrawerOpen(panel)) project();
    }
    const unsubscribe = subscribeDrawerState(panel, project);
    panel.addEventListener('transitionend', onTransitionEnd);
    project();
    return () => {
        unsubscribe();
        panel.removeEventListener('transitionend', onTransitionEnd);
        sync(true);
    };
}

/**
 * iOS with Panel Runtime enabled: while the character list or persona drawer is closed, remove
 * the src of its lazy thumbnails so WebKit can drop their bitmaps, and put it back when the
 * drawer opens. The rows, their listeners and the drawer itself stay in place.
 * Not installed when `panel_runtime_profile` is `off`.
 */
export function installDrawerThumbnailRelease() {
    const unsubscribers = Array.from(document.querySelectorAll('#right-nav-panel, #PersonaManagement'))
        .filter(panel => panel instanceof HTMLElement)
        .map(bindListThumbnails);
    return () => { for (const unsubscribe of unsubscribers) unsubscribe(); };
}
