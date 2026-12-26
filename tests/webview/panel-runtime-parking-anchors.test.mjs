import { expect, test } from '@rstest/core';
import { frontendText, importFrontend } from '../helpers/frontend.mjs';

const indexHtml = await frontendText('index.html');
const { createEmbeddedRuntimeManager } = await importFrontend('tauri/main/services/embedded-runtime/embedded-runtime-manager.js');
const { resolvePanelRuntimeProfile } = await importFrontend('tauri/main/services/panel-runtime/panel-runtime-profiles.js');
const { installTopSettingsPanelParking, installDrawerThumbnailRelease } = await importFrontend('tauri/main/adapters/panel-runtime/top-settings-panel-parking.js');
const { setTopLevelDrawerOpen } = await importFrontend('scripts/drawers.js');
const { activateApiConnectionsSubtreeGates } = await importFrontend('tauri/main/adapters/panel-runtime/api-connections-subtree-gates.js');

// Assert against the shipped markup: index.html is merged from upstream periodically.
function renderIndexBody() {
    const html = indexHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
    const start = html.indexOf('>', html.indexOf('<body')) + 1;
    document.body.innerHTML = html.slice(start, html.lastIndexOf('</body>'));
}

function installParking(profileName) {
    const manager = createEmbeddedRuntimeManager({ profile: resolvePanelRuntimeProfile(profileName) });
    const { pinnedSelectors } = installTopSettingsPanelParking({ manager });
    return { manager, pinnedSelectors };
}

test('compat parking keeps required bounds and third-party anchors reachable', () => {
    renderIndexBody();
    const { manager, pinnedSelectors } = installParking('compat');

    // Drawers ship closed, so installing already parked the left nav.
    expect(document.querySelector('#left-nav-panel .scrollableInner')).toBeNull();
    expect(document.getElementById('openai_max_context')).not.toBeNull();
    expect(document.getElementById('max_context')).not.toBeNull();
    expect(document.getElementById('amount_gen')).not.toBeNull();
    expect(document.getElementById('temp')).not.toBeNull();
    expect(document.getElementById('temp_textgenerationwebui')).not.toBeNull();
    expect(document.getElementById('kobold_api-presets')).not.toBeNull();
    expect(document.getElementById('openai_api-presets')).not.toBeNull();
    expect(document.getElementById('textgenerationwebui_api-presets')).not.toBeNull();
    expect(document.getElementById('completion_prompt_manager')).not.toBeNull();
    expect(document.getElementById('tokenizer')).not.toBeNull();
    expect(document.getElementById('instruct_presets')).not.toBeNull();
    expect(document.getElementById('bg_menu_content')).not.toBeNull();

    manager.setVisible('panel:left-nav-panel', true);
    manager.reconcile();

    const scrollable = document.querySelector('#left-nav-panel .scrollableInner');
    expect(scrollable).not.toBeNull();
    for (const selector of pinnedSelectors) {
        expect(scrollable.contains(document.querySelector(selector)), `${selector} must return to the parked root`).toBe(true);
    }
});

test('aggressive parking keeps required bounds but drops the third-party anchors', () => {
    renderIndexBody();
    installParking('aggressive');

    expect(document.querySelector('#left-nav-panel .scrollableInner')).toBeNull();
    expect(document.getElementById('openai_max_context')).not.toBeNull();
    expect(document.getElementById('max_context')).not.toBeNull();
    expect(document.getElementById('amount_gen')).not.toBeNull();
    expect(document.getElementById('temp')).not.toBeNull();
    expect(document.getElementById('temp_textgenerationwebui')).not.toBeNull();
    expect(document.getElementById('kobold_api-presets')).toBeNull();
    expect(document.getElementById('openai_api-presets')).toBeNull();
    expect(document.getElementById('textgenerationwebui_api-presets')).toBeNull();
    expect(document.getElementById('tokenizer')).not.toBeNull();
    expect(document.getElementById('instruct_presets')).not.toBeNull();
    expect(document.getElementById('bg_menu_content')).not.toBeNull();
});

test('API connections gates keep the custom form for a saved custom source variant', () => {
    renderIndexBody();
    document.getElementById('main_api').value = 'openai';
    document.getElementById('chat_completion_source').value = 'custom_gemini_generate_content';
    activateApiConnectionsSubtreeGates({ manager: createEmbeddedRuntimeManager({ profile: resolvePanelRuntimeProfile('compat') }) });

    expect(document.getElementById('custom_api_url_text')).not.toBeNull();
    expect(document.getElementById('custom_model_id')).not.toBeNull();
    expect(document.getElementById('model_custom_select')).not.toBeNull();
    expect(document.getElementById('openai_form').children).toHaveLength(0);
});

test('iOS drawer thumbnail release drops closed list thumbnails and restores the current list', () => {
    document.body.innerHTML = '<div id="top-settings-holder"><div class="drawer"><button class="drawer-toggle"></button>'
        + '<nav class="drawer-content closedDrawer" style="display:none" id="right-nav-panel"><div id="rm_print_characters_block">'
        + '<div class="character_select"><div class="avatar"><img loading="lazy"><img loading="lazy"></div></div></div>'
        + '<div id="group_avatar_preview"><img loading="lazy"></div><iframe></iframe></nav></div>'
        + '<div class="drawer"><button class="drawer-toggle"></button><div class="drawer-content openDrawer" id="PersonaManagement">'
        + '<div id="user_avatar_block"><div class="avatar-container"><div class="avatar"><img loading="lazy"><img loading="lazy" srcset="custom.png"></div></div></div></div></div></div>';
    const drawer = document.querySelector('nav');
    const [first, second, preview] = drawer.querySelectorAll('img');
    const persona = document.getElementById('PersonaManagement');
    const [avatar, custom] = persona.querySelectorAll('img');
    const page = drawer.querySelector('iframe').contentDocument;
    const src = '/thumbnail?type=avatar&file=test';
    first.src = second.src = preview.src = src;
    const personaSrc = '/thumbnail?type=persona&list=true&file=test';
    avatar.src = custom.src = personaSrc;
    const dispose = installDrawerThumbnailRelease();
    expect(first.hasAttribute('src')).toBe(false);
    expect(preview.getAttribute('src')).toBe(src);
    expect(avatar.getAttribute('src')).toBe(personaSrc);
    persona.style.display = 'block';
    setTopLevelDrawerOpen(persona, false);
    expect(avatar.getAttribute('src')).toBe(personaSrc);
    persona.style.display = 'none';
    persona.dispatchEvent(new TransitionEvent('transitionend', { propertyName: 'display' }));
    expect(avatar.hasAttribute('src')).toBe(false);
    expect(custom.getAttribute('src')).toBe(personaSrc);
    first.loading = 'eager';
    second.src = '/thumbnail?type=avatar&file=new';
    setTopLevelDrawerOpen(drawer, true);
    expect(first.getAttribute('src')).toBe(src);
    expect(second.getAttribute('src')).toBe('/thumbnail?type=avatar&file=new');
    expect(drawer.querySelector('iframe').contentDocument).toBe(page);
    dispose();
    expect(avatar.getAttribute('src')).toBe(personaSrc);
});
