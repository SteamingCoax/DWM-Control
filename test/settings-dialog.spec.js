'use strict';
// Settings dialog (renderer/modules/settings.js + index.html): markup, panel rendering,
// tab switching, open/close focus handling, and the Control/Updates bindings.
const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadRenderer, makeControlStub, makeElement, RENDERER_SCRIPTS, ROOT } = require('./helpers/renderer-harness');
const { extractTags, findById } = require('./helpers/html-tags');

const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
const KEYS = ['general', 'control', 'accessibility', 'updates', 'network'];

let saved;
before(() => { loadRenderer(); });
beforeEach(() => {
  const d = globalThis.document;
  saved = { gid: d.getElementById, qsa: d.querySelectorAll, qs: d.querySelector, active: d.activeElement, api: globalThis.window.electronAPI };
});
afterEach(() => {
  const d = globalThis.document;
  d.getElementById = saved.gid;
  d.querySelectorAll = saved.qsa;
  d.querySelector = saved.qs;
  d.activeElement = saved.active;
  globalThis.window.electronAPI = saved.api;
});

function labelFors(markup) {
  return extractTags(markup, 'label').map(l => l.attrs.for).filter(Boolean);
}

describe('index.html settings markup', () => {
  it('has a gear in the title bar with an accessible name, and no update button beside it', () => {
    const btn = findById(html, 'settings-button');
    assert.ok(btn, '#settings-button exists');
    assert.equal(btn.tag.toLowerCase(), 'button');
    assert.equal(btn.attrs['aria-label'], 'Settings');
    assert.notEqual(findById(html, 'settings-update-dot').attrs.hidden, undefined, 'no dot until an update waits');
    assert.equal(btn.attrs['aria-controls'], 'app-settings-dialog');
    assert.equal(btn.attrs['aria-expanded'], 'false');
  });

  it('no longer carries a static theme select (settings.js renders it)', () => {
    assert.equal(findById(html, 'theme-select'), null);
    assert.equal(/theme-select-wrap/.test(html), false);
  });

  it('is a labelled page, hidden until it is opened, with no button of its own to leave it', () => {
    const page = findById(html, 'app-settings-dialog');
    assert.ok(page, '#app-settings-dialog exists');
    assert.equal(page.tag.toLowerCase(), 'section', 'a page over the main area, not a pop-up');
    assert.notEqual(page.attrs.hidden, undefined);
    assert.ok(findById(html, page.attrs['aria-labelledby']), 'aria-labelledby resolves');
    // The gear that opened it closes it, as do Escape and the app's tabs.
    assert.equal(findById(html, 'app-settings-close'), null);
  });

  it('has a tablist of five tabs wired to five tabpanels, exactly one selected', () => {
    const list = extractTags(html, 'div').find(t => String(t.attrs.class || '').split(/\s+/).includes('settings-tabs'));
    assert.ok(list);
    assert.equal(list.attrs.role, 'tablist');
    assert.ok(list.attrs['aria-label']);
    const tabs = extractTags(html, 'button').filter(t => String(t.attrs.class || '').split(/\s+/).includes('settings-tab'));
    assert.deepEqual(tabs.map(t => t.attrs['data-settings-tab']), KEYS);
    let selected = 0;
    for (const tab of tabs) {
      assert.equal(tab.attrs.role, 'tab');
      assert.equal(tab.attrs.id, `settings-tab-${tab.attrs['data-settings-tab']}`);
      const panel = findById(html, tab.attrs['aria-controls']);
      assert.ok(panel, `panel for ${tab.attrs.id}`);
      assert.equal(panel.attrs.role, 'tabpanel');
      assert.equal(panel.attrs['aria-labelledby'], tab.attrs.id);
      const on = tab.attrs['aria-selected'] === 'true';
      if (on) selected += 1;
      assert.equal(tab.attrs.tabindex, on ? '0' : '-1');
      assert.equal(panel.attrs.hidden === undefined, on, `${panel.attrs.id} hidden iff not selected`);
    }
    assert.equal(selected, 1);
    assert.equal(tabs[0].attrs['aria-selected'], 'true', 'general selected by default');
  });

  it('loads settings.js after accessibility.js and keeps RENDERER_SCRIPTS in step', () => {
    const srcs = extractTags(html, 'script').map(s => s.attrs.src).filter(s => s && !s.includes('node_modules'))
      .map(s => s.replace(/^\.\//, ''));
    assert.deepEqual(srcs, RENDERER_SCRIPTS);
    const i = RENDERER_SCRIPTS.indexOf('renderer/modules/settings.js');
    assert.equal(RENDERER_SCRIPTS[i - 1], 'renderer/modules/accessibility.js');
    assert.equal(RENDERER_SCRIPTS[i + 1], 'renderer/modules/network.js', 'the Network panel loads right after the dialog that hosts it');
  });
});

describe('_renderSettingsPanel', () => {
  it('control panel carries every field with a label', () => {
    const out = makeControlStub({ config: { globalAutoStartPolling: false } })._renderSettingsPanel('control');
    const fors = labelFors(out);
    for (const id of ['global-timing-ms', 'global-board-layout', 'global-debug-logging', 'global-auto-start-polling']) {
      assert.ok(findById(out, id), `#${id}`);
      assert.ok(fors.includes(id), `label for #${id}`);
    }
    assert.equal(findById(out, 'global-auto-start-polling').attrs.checked, undefined);
    const swrBtn = findById(out, 'add-swr-card-btn');
    assert.ok(swrBtn, '#add-swr-card-btn in the Control panel');
    assert.equal(swrBtn.tag.toLowerCase(), 'button');
    const titles = ['Readings', 'Board', 'Comparison cards', 'Troubleshooting'].map((t) => out.indexOf(`<div class="settings-group-title">${t}</div>`));
    assert.ok(titles.every((at) => at >= 0), 'four titled groups');
    assert.deepEqual([...titles].sort((a, b) => a - b), titles, 'in that order');
    assert.ok(out.indexOf('global-debug-logging') > titles[3], 'debug logging is under Troubleshooting');
    const on = makeControlStub({ config: {} })._renderSettingsPanel('control');
    assert.ok('checked' in findById(on, 'global-auto-start-polling').attrs, 'auto-start defaults on');
  });

  it('general panel renders the theme select with the configured theme selected', () => {
    const out = makeControlStub({ config: { theme: 'ocean' } })._renderSettingsPanel('general');
    const sel = findById(out, 'theme-select');
    assert.ok(sel);
    assert.ok(labelFors(out).includes('theme-select'));
    const opts = extractTags(out, 'option');
    assert.deepEqual(opts.map(o => o.attrs.value), ['dark', 'light', 'ocean', 'carbon', 'amber']);
    assert.deepEqual(opts.filter(o => 'selected' in o.attrs).map(o => o.attrs.value), ['ocean']);
    const def = extractTags(makeControlStub({ config: {} })._renderSettingsPanel('general'), 'option');
    assert.deepEqual(def.filter(o => 'selected' in o.attrs).map(o => o.attrs.value), ['carbon']);
  });

  it('general panel has the demo mode checkbox, off by default, with help text', () => {
    const out = makeControlStub({ config: {} })._renderSettingsPanel('general');
    const box = findById(out, 'general-demo-mode');
    assert.ok(box);
    assert.equal(box.attrs.type, 'checkbox');
    assert.equal(box.attrs.checked, undefined);
    assert.ok(labelFors(out).includes('general-demo-mode'));
    assert.match(out, /Demo mode \(two simulated meters\)/);
    assert.match(out, /A steady meter and a voice-like meter, without hardware\./);
    const help = findById(out, box.attrs['aria-describedby']);
    assert.ok(help, 'aria-describedby resolves to the help text');
    const on = makeControlStub({ config: { demoMode: true } })._renderSettingsPanel('general');
    assert.ok('checked' in findById(on, 'general-demo-mode').attrs);
  });

  it('accessibility panel reuses the a11y settings group', () => {
    const ctl = makeControlStub({ config: {} });
    assert.ok(findById(ctl._renderSettingsPanel('accessibility'), 'a11y-settings'));
  });

  it('updates panel has the beta checkbox, version slot and check button', () => {
    const out = makeControlStub({ config: {} })._renderSettingsPanel('updates');
    assert.ok(findById(out, 'update-channel-beta'));
    assert.ok(labelFors(out).includes('update-channel-beta'));
    assert.ok(findById(out, 'settings-app-version'));
    assert.ok(findById(out, 'settings-check-updates'));
  });

  it('unknown key renders nothing', () => {
    assert.equal(makeControlStub()._renderSettingsPanel('nope'), '');
  });
});

// ─── DOM-backed tests ─────────────────────────────────────────────────────────

function buildDialogDom() {
  const els = {};
  const focusLog = [];
  const buttons = KEYS.map((k) => {
    const b = makeElement('button');
    b.id = `settings-tab-${k}`;
    b.classList.add('settings-tab');
    b.setAttribute('data-settings-tab', k);
    b.focus = () => focusLog.push(k);
    els[b.id] = b;
    return b;
  });
  const panels = KEYS.map((k) => {
    const p = makeElement('section');
    p.id = `settings-panel-${k}`;
    p.classList.add('settings-panel');
    els[p.id] = p;
    return p;
  });
  // The Settings page: shown and hidden by its `hidden` property. `calls` records each change.
  const dialog = makeElement('section');
  dialog.calls = [];
  dialog.handlers = {};
  let shut = true;
  Object.defineProperty(dialog, 'hidden', {
    get: () => shut,
    set: (value) => { if (Boolean(value) !== shut) dialog.calls.push(value ? 'hide' : 'show'); shut = Boolean(value); },
  });
  dialog.addEventListener = (type, fn) => { dialog.handlers[type] = fn; };
  els['app-settings-dialog'] = dialog;
  const d = globalThis.document;
  d.getElementById = (id) => els[id] || null;
  d.querySelectorAll = (sel) => {
    if (sel === '.settings-tab') return buttons;
    if (sel === '.settings-panel') return panels;
    return [];
  };
  return { els, buttons, panels, dialog, focusLog };
}

function keyEvent(key, target) {
  return { key, target, prevented: false, preventDefault() { this.prevented = true; } };
}

describe('activateSettingsTab', () => {
  it('selects one tab and shows only its panel', () => {
    const { buttons, panels } = buildDialogDom();
    const ctl = makeControlStub();
    const ret = ctl.activateSettingsTab('updates');
    assert.equal(ret, buttons[3]);
    KEYS.forEach((k, i) => {
      const on = k === 'updates';
      assert.equal(buttons[i].classList.contains('active'), on);
      assert.equal(buttons[i].getAttribute('aria-selected'), on ? 'true' : 'false');
      assert.equal(buttons[i].getAttribute('tabindex'), on ? '0' : '-1');
      assert.equal(panels[i].hidden, !on);
      assert.equal(panels[i].getAttribute('hidden') !== null, !on);
    });
  });

  it('returns null for an unknown key and changes nothing', () => {
    const { buttons } = buildDialogDom();
    const ctl = makeControlStub();
    assert.equal(ctl.activateSettingsTab('bogus'), null);
    assert.equal(buttons[0].getAttribute('aria-selected'), null);
  });
});

describe('openSettings / closeSettings', () => {
  it('opens on the requested section and focuses it', () => {
    const { dialog, buttons, focusLog } = buildDialogDom();
    const ctl = makeControlStub();
    ctl.openSettings('control');
    assert.deepEqual(dialog.calls, ['show']);
    assert.equal(dialog.hidden, false);
    assert.equal(buttons[1].getAttribute('aria-selected'), 'true');
    assert.deepEqual(focusLog, ['control']);
  });

  it('stays open when another section is asked for', () => {
    const { dialog } = buildDialogDom();
    const ctl = makeControlStub();
    ctl.openSettings('general');
    ctl.openSettings('updates');
    assert.deepEqual(dialog.calls, ['show']);
  });

  it('reopens on the last used tab by default', () => {
    const { buttons } = buildDialogDom();
    const ctl = makeControlStub();
    ctl.openSettings('accessibility');
    ctl.closeSettings();
    ctl.openSettings();
    assert.equal(buttons[2].getAttribute('aria-selected'), 'true');
  });

  it('closeSettings closes and restores focus to the previous element', () => {
    const { dialog } = buildDialogDom();
    const prev = makeElement('button');
    let restored = 0;
    prev.focus = () => { restored += 1; };
    globalThis.document.activeElement = prev;
    const ctl = makeControlStub();
    ctl.openSettings('general');
    ctl.closeSettings();
    assert.deepEqual(dialog.calls, ['show', 'hide']);
    assert.equal(restored, 1);
    ctl.closeSettings();
    assert.equal(restored, 1, 'closing what is already closed moves no focus');
  });

  it('tolerates a missing dialog', () => {
    globalThis.document.getElementById = () => null;
    const ctl = makeControlStub();
    assert.doesNotThrow(() => { ctl.openSettings(); ctl.closeSettings(); });
  });
});

describe('settings tablist keyboard', () => {
  it('ArrowRight/Left/Home/End move selection and focus with wrap', () => {
    const { buttons, focusLog } = buildDialogDom();
    const ctl = makeControlStub();
    ctl.activateSettingsTab('general');
    let e = keyEvent('ArrowRight', buttons[0]);
    ctl._onSettingsTabKeydown(e);
    assert.ok(e.prevented);
    assert.equal(buttons[1].getAttribute('aria-selected'), 'true');
    ctl._onSettingsTabKeydown(keyEvent('ArrowLeft', buttons[0]));
    assert.equal(buttons[4].getAttribute('aria-selected'), 'true', 'wraps to last');
    ctl._onSettingsTabKeydown(keyEvent('Home', buttons[4]));
    assert.equal(buttons[0].getAttribute('aria-selected'), 'true');
    ctl._onSettingsTabKeydown(keyEvent('End', buttons[0]));
    assert.equal(buttons[4].getAttribute('aria-selected'), 'true');
    assert.deepEqual(focusLog, ['control', 'network', 'general', 'network']);
  });

  it('ignores other keys and non-tab targets', () => {
    const { buttons } = buildDialogDom();
    const ctl = makeControlStub();
    const e = keyEvent('a', buttons[0]);
    ctl._onSettingsTabKeydown(e);
    assert.equal(e.prevented, false);
    const e2 = keyEvent('ArrowRight', makeElement('input'));
    ctl._onSettingsTabKeydown(e2);
    assert.equal(e2.prevented, false);
  });
});

function inputWithHandlers(tag = 'input') {
  const el = makeElement(tag);
  el.handlers = {};
  el.addEventListener = (type, fn) => { el.handlers[type] = fn; };
  return el;
}

describe('_bindSettingsPanel', () => {
  it('updates: reflects isBetaUpdatesEnabled and switches channel on change', async () => {
    const box = inputWithHandlers();
    const span = makeElement('span');
    const check = inputWithHandlers('button');
    const updateBtn = makeElement('button');
    let clicked = 0;
    updateBtn.click = () => { clicked += 1; };
    const els = { 'update-channel-beta': box, 'settings-app-version': span, 'settings-check-updates': check, 'update-button': updateBtn };
    globalThis.document.getElementById = (id) => els[id] || null;
    globalThis.window.electronAPI = { getAppVersion: async () => '1.4.0-beta.3' };
    const channels = [];
    const seen = [];
    const ctl = makeControlStub({
      isBetaUpdatesEnabled: (v) => { seen.push(v); return true; },
      setUpdateChannel: (c) => channels.push(c),
    });
    await ctl._bindSettingsPanel('updates');
    assert.equal(span.textContent, '1.4.0-beta.3');
    assert.deepEqual(seen, ['1.4.0-beta.3']);
    assert.equal(box.checked, true);
    box.checked = false;
    box.handlers.change();
    assert.deepEqual(channels, ['stable']);
    box.checked = true;
    box.handlers.change();
    assert.deepEqual(channels, ['stable', 'beta']);
    check.handlers.click();
    assert.equal(clicked, 1);
  });

  it('updates: the Settings button and the gear follow the updater\'s own button', () => {
    const label = makeElement('span');
    const source = makeElement('button');
    source.querySelector = (sel) => (sel === '.update-text' ? label : null);
    const button = makeElement('button');
    const dot = makeElement('span');
    dot.hidden = true;
    const gear = makeElement('button');
    const els = { 'update-button': source, 'settings-check-updates': button, 'settings-update-dot': dot, 'settings-button': gear };
    globalThis.document.getElementById = (id) => els[id] || null;
    const ctl = makeControlStub();

    label.textContent = 'Check Updates';
    assert.deepEqual(ctl._settingsShowUpdateState(), { text: '', waiting: false });
    assert.equal(button.textContent, 'Check for updates now');
    assert.equal(dot.hidden, true);
    assert.equal(gear.getAttribute('aria-label'), 'Settings');

    label.textContent = 'Checking...';
    source.disabled = true;
    source.classList.add('checking');
    ctl._settingsShowUpdateState();
    assert.equal(button.textContent, 'Checking...');
    assert.equal(button.disabled, true);
    assert.equal(dot.hidden, true);

    label.textContent = 'Update Available';
    source.disabled = false;
    source.classList.remove('checking');
    source.classList.add('available');
    ctl._settingsShowUpdateState();
    assert.equal(button.textContent, 'Update Available');
    assert.equal(button.disabled, false);
    assert.equal(dot.hidden, false, 'a dot on the gear while an update waits');
    assert.equal(gear.getAttribute('aria-label'), 'Settings, an update is available');

    source.classList.remove('available');
    source.classList.add('ready-to-install');
    label.textContent = 'Restart to Update';
    assert.equal(ctl._settingsShowUpdateState().waiting, true);

    els['update-button'] = null;
    assert.equal(ctl._settingsShowUpdateState(), null);
  });

  it('updates: survives a missing bridge and missing extensions methods', async () => {
    const box = inputWithHandlers();
    globalThis.document.getElementById = (id) => (id === 'update-channel-beta' ? box : null);
    globalThis.window.electronAPI = {};
    const ctl = makeControlStub();
    await assert.doesNotReject(async () => { await ctl._bindSettingsPanel('updates'); });
    assert.doesNotThrow(() => box.handlers.change());
  });

  it('control: auto-start checkbox persists globalAutoStartPolling', () => {
    const box = inputWithHandlers();
    globalThis.document.getElementById = (id) => (id === 'global-auto-start-polling' ? box : null);
    let saves = 0;
    const ctl = makeControlStub({ config: {} });
    ctl.saveConfig = () => { saves += 1; };
    ctl._bindSettingsPanel('control');
    box.checked = false;
    box.handlers.change();
    assert.equal(ctl.config.globalAutoStartPolling, false);
    box.checked = true;
    box.handlers.change();
    assert.equal(ctl.config.globalAutoStartPolling, true);
    assert.equal(saves, 2);
  });

  it('control: add SWR card button adds a card and closes the dialog', () => {
    const btn = inputWithHandlers('button');
    globalThis.document.getElementById = (id) => (id === 'add-swr-card-btn' ? btn : null);
    const calls = [];
    const ctl = makeControlStub({ config: {} });
    ctl.addSwrCard = () => calls.push('add');
    ctl.closeSettings = () => calls.push('close');
    ctl._bindSettingsPanel('control');
    btn.handlers.click();
    assert.deepEqual(calls, ['add', 'close']);
  });

  it('control: add Gain card button adds a card and closes the dialog', () => {
    assert.ok(findById(makeControlStub({ config: {} })._renderSettingsPanel('control'), 'add-gain-card-btn'));
    const btn = inputWithHandlers('button');
    globalThis.document.getElementById = (id) => (id === 'add-gain-card-btn' ? btn : null);
    const calls = [];
    const ctl = makeControlStub({ config: {} });
    ctl.addGainCard = () => calls.push('add');
    ctl.closeSettings = () => calls.push('close');
    ctl._bindSettingsPanel('control');
    btn.handlers.click();
    assert.deepEqual(calls, ['add', 'close']);
  });

  it('general: demo mode checkbox persists and calls setDemoMode', () => {
    const box = inputWithHandlers();
    globalThis.document.getElementById = (id) => (id === 'general-demo-mode' ? box : null);
    let saves = 0;
    const demo = [];
    const ctl = makeControlStub({ config: {} });
    ctl.saveConfig = () => { saves += 1; };
    ctl.setDemoMode = (on) => demo.push(on);
    ctl._bindSettingsPanel('general');
    box.checked = true;
    box.handlers.change();
    assert.equal(ctl.config.demoMode, true);
    box.checked = false;
    box.handlers.change();
    assert.equal(ctl.config.demoMode, false);
    assert.equal(saves, 2);
    assert.deepEqual(demo, [true, false]);
  });

  it('general: demo mode checkbox tolerates a missing setDemoMode', () => {
    const box = inputWithHandlers();
    globalThis.document.getElementById = (id) => (id === 'general-demo-mode' ? box : null);
    const ctl = makeControlStub({ config: {} });
    ctl.setDemoMode = undefined;
    ctl._bindSettingsPanel('general');
    box.checked = true;
    assert.doesNotThrow(() => box.handlers.change());
    assert.equal(ctl.config.demoMode, true);
  });

  it('control: debug logging and board layout still bind', () => {
    const dbg = inputWithHandlers();
    const layout = inputWithHandlers('select');
    const els = { 'global-debug-logging': dbg, 'global-board-layout': layout };
    globalThis.document.getElementById = (id) => els[id] || null;
    const ctl = makeControlStub({ config: {} });
    const layouts = [];
    ctl._applyBoardLayout = (v, persist) => layouts.push([v, persist]);
    ctl._bindSettingsPanel('control');
    dbg.checked = true;
    dbg.handlers.change();
    assert.equal(ctl.config.globalDebugLoggingEnabled, true);
    layout.value = 'grid-3';
    layout.handlers.change();
    assert.deepEqual(layouts, [['grid-3', true]]);
  });
});

describe('setupSettingsDialog', () => {
  it('renders panels, registers the menu channel and pushes the update channel', () => {
    const { els, dialog } = buildDialogDom();
    const gear = inputWithHandlers('button');
    const list = inputWithHandlers('div');
    els['settings-button'] = gear;
    const bar = inputWithHandlers('nav');
    const main = makeElement('main');
    globalThis.document.querySelector = (sel) => ({ '.settings-tabs': list, '.tab-navigation': bar, '.main-content': main }[sel] || null);
    const menu = {};
    globalThis.window.electronAPI = { onMenuAction: (ch, fn) => { menu[ch] = fn; } };
    let pushed = 0;
    const ctl = makeControlStub({ config: {}, applyUpdateChannel: () => { pushed += 1; } });
    ctl.setupSettingsDialog();
    assert.equal(pushed, 1);
    assert.ok(findById(els['settings-panel-general'].innerHTML, 'theme-select'));
    assert.ok(findById(els['settings-panel-control'].innerHTML, 'global-timing-ms'));
    assert.ok(findById(els['settings-panel-accessibility'].innerHTML, 'a11y-settings'));
    assert.ok(findById(els['settings-panel-updates'].innerHTML, 'update-channel-beta'));
    assert.equal(typeof menu['menu-settings-open'], 'function');
    assert.equal(typeof menu['menu-add-swr-card'], 'function');
    let added = 0;
    ctl.addSwrCard = () => { added += 1; };
    menu['menu-add-swr-card']();
    assert.equal(added, 1);
    menu['menu-settings-open']();
    assert.deepEqual(dialog.calls, ['show']);
    assert.equal(main.inert, true, 'the page under it takes no clicks or keys');
    assert.equal(gear.getAttribute('aria-label'), 'Close Settings', 'the gear is the way out while it is open');
    gear.handlers.click();
    assert.deepEqual(dialog.calls, ['show', 'hide'], 'the gear closes it again');
    assert.equal(gear.getAttribute('aria-label'), 'Settings');
    assert.equal(main.inert, false);
    gear.handlers.click();
    assert.deepEqual(dialog.calls, ['show', 'hide', 'show']);
    gear.handlers.click();
    assert.deepEqual(dialog.calls, ['show', 'hide', 'show', 'hide']);
    gear.handlers.click();
    let prevented = false;
    dialog.handlers.keydown({ key: 'a', preventDefault() { prevented = true; } });
    assert.equal(dialog.hidden, false, 'only Escape closes it');
    dialog.handlers.keydown({ key: 'Escape', preventDefault() { prevented = true; } });
    assert.ok(prevented, 'Escape handled by closeSettings');
    assert.equal(dialog.calls.at(-1), 'hide');
    // Choosing one of the app's tabs leaves Settings; a click elsewhere on the bar does not.
    menu['menu-settings-open']();
    bar.handlers.click({ target: { closest: () => null } });
    assert.equal(dialog.hidden, false);
    bar.handlers.click({ target: { closest: (sel) => (sel === '.tab-button' ? {} : null) } });
    assert.equal(dialog.hidden, true);
    assert.equal(typeof list.handlers.keydown, 'function');
    assert.equal(typeof list.handlers.click, 'function');
  });
});

describe('renderDeviceControlUI', () => {
  it('renders the board with no toolbar, no settings button and no side panel', () => {
    const panel = makeElement('section');
    globalThis.document.getElementById = (id) => (id === 'control-panel' ? panel : null);
    const ctl = makeControlStub({ config: {} });
    ctl._initDragDrop = () => {};
    ctl._setupCanvasResizeObserver = () => {};
    ctl._repaintAllCanvases = () => {};
    ctl.renderDeviceControlUI();
    const out = panel.innerHTML;
    assert.equal(findById(out, 'add-swr-card-btn'), null, 'SWR button moved to Settings and the Edit menu');
    assert.equal(findById(out, 'open-settings-btn'), null);
    assert.equal(/meter-board-toolbar/.test(out), false);
    assert.ok(findById(out, 'meter-board'));
    assert.match(out, /Edit menu/);
    assert.match(out, /Settings/);
    assert.equal(/meter-settings-panel|meter-settings-rail|global-timing-ms/.test(out), false);
  });
});
