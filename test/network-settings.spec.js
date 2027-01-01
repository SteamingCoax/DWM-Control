'use strict';
// Settings > Network (renderer/modules/network.js): markup, state rendering and bindings.
const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, makeControlStub, makeElement } = require('./helpers/renderer-harness');
const { extractTags, findById } = require('./helpers/html-tags');
const { PERMISSION_KEYS } = require('../lib/core/command-policy');

let saved;
before(() => { loadRenderer(); });
beforeEach(() => {
  const d = globalThis.document;
  saved = { gid: d.getElementById, active: d.activeElement, api: globalThis.window.electronAPI };
});
afterEach(() => {
  const d = globalThis.document;
  d.getElementById = saved.gid;
  d.activeElement = saved.active;
  globalThis.window.electronAPI = saved.api;
});

const IDS = ['network-host', 'network-remote', 'network-enabled', 'network-encrypt', 'network-fingerprint', 'network-status', 'network-addresses', 'network-password',
  'network-password-save', 'network-port', 'network-allow-all', 'network-sessions', 'network-sign-out-all',
  'network-remote-summary', 'network-remote-signout', 'network-pairing', 'network-pairing-qr', 'network-pairing-code', 'network-pairing-code-help', 'network-pairing-copy', ...PERMISSION_KEYS.map((k) => `network-perm-${k}`)];

// Elements for every id in the panel, with recorded event handlers.
function buildDom() {
  const els = {};
  for (const id of IDS) {
    const el = makeElement(id.startsWith('network-perm-') || ['network-enabled', 'network-encrypt', 'network-allow-all', 'network-password', 'network-port'].includes(id) ? 'input' : 'div');
    el.id = id;
    el.handlers = {};
    el.addEventListener = (type, fn) => { el.handlers[type] = fn; };
    els[id] = el;
  }
  globalThis.document.getElementById = (id) => els[id] || null;
  return els;
}

const hostState = (over = {}) => ({
  remote: false,
  config: {
    enabled: true, port: 8380, hasPassword: true, encrypt: true, ownCertificate: false,
    permissions: { allowAll: false, meterSettings: true, meterRestart: false, firmware: false, files: false, sites: false, rawCommands: false },
    ...(over.config || {}),
  },
  status: {
    running: true, port: 8380, secure: true, sessions: 2, clients: 1, error: null,
    certificate: { fingerprint256: 'AB:CD:EF:01', validTo: '2029-03-28T00:00:00.000Z', generated: true },
    addresses: [{ url: 'https://192.168.1.5:8380' }, { url: 'https://shack.local:8380' }], ...(over.status || {}),
  },
  ...(over.error ? { error: over.error } : {}),
});

describe('the pairing code for the phone app', () => {
  const qr = { size: 3, rows: ['110', '001', '111'] };

  it('is drawn dark on white with a four-module margin, runs of dark modules as one shape', () => {
    const svg = makeControlStub()._networkQrSvg(qr);
    assert.match(svg, /viewBox="0 0 11 11"/);
    assert.match(svg, /<rect width="11" height="11" fill="#ffffff"\/>/);
    assert.match(svg, /d="M4 4h2v1h-2zM6 5h1v1h-1zM4 6h3v1h-3z" fill="#000000"/);
    assert.doesNotMatch(svg, /style=|<script|on[a-z]+=/, 'attributes only: the served page allows no inline style or script');
  });

  it('draws nothing from a drawing that is not a square of 0s and 1s', () => {
    const ctl = makeControlStub();
    for (const bad of [null, {}, { rows: [] }, { rows: ['10', '1'] }, { rows: ['1<', '01'] }, { rows: [1, 0] }]) assert.equal(ctl._networkQrSvg(bad), '');
  });

  it('shows the block while there is a code and hides it when there is none', () => {
    const els = buildDom();
    const ctl = makeControlStub();
    ctl._applyNetworkState(hostState({ status: { pairing: { code: 'dwmcontrol://pair?v=1', qr } } }));
    assert.equal(els['network-pairing'].hidden, false);
    assert.match(els['network-pairing-qr'].innerHTML, /^<svg /);
    ctl._applyNetworkState(hostState({ status: { pairing: null } }));
    assert.equal(els['network-pairing'].hidden, true);
    assert.equal(els['network-pairing-qr'].innerHTML, '');
    assert.equal(els['network-pairing-code'].value, '');
  });

  it('gives the same code as text, and copies it for another computer', async () => {
    const els = buildDom();
    const ctl = makeControlStub();
    assert.equal(await ctl._networkCopyPairingCode(), false, 'nothing to copy without a code');
    ctl._applyNetworkState(hostState({ status: { pairing: { code: 'dwmcontrol://pair?v=1', qr } } }));
    assert.equal(els['network-pairing-code'].value, 'dwmcontrol://pair?v=1');
    const copied = [];
    const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { ...(globalThis.navigator || {}), clipboard: { writeText: async (t) => { copied.push(t); } } } });
    try {
      assert.equal(await ctl._networkCopyPairingCode(), true);
      assert.deepEqual(copied, ['dwmcontrol://pair?v=1']);
      assert.match(els['network-pairing-code-help'].textContent, /^Copied\./);
      globalThis.navigator.clipboard.writeText = async () => { throw new Error('refused'); };
      assert.equal(await ctl._networkCopyPairingCode(), false);
      assert.match(els['network-pairing-code-help'].textContent, /Could not copy it/);
    } finally {
      if (before) Object.defineProperty(globalThis, 'navigator', before); else delete globalThis.navigator;
    }
    const html = ctl._renderSettingsPanel('network');
    assert.match(html, /id="network-pairing-code"[^>]*readonly/);
    assert.match(html, /id="network-pairing-copy">Copy pairing code</);
  });
});

describe('_renderSettingsNetwork', () => {
  it('has a labelled control for access, password, port and every permission', () => {
    const out = makeControlStub()._renderSettingsPanel('network');
    const fors = extractTags(out, 'label').map((l) => l.attrs.for);
    for (const id of ['network-enabled', 'network-encrypt', 'network-password', 'network-port', 'network-allow-all', ...PERMISSION_KEYS.map((k) => `network-perm-${k}`)]) {
      assert.ok(findById(out, id), `#${id}`);
      assert.ok(fors.includes(id), `label for #${id}`);
    }
    for (const id of IDS) assert.ok(findById(out, id), `#${id}`);
  });

  it('offers a switch for each permission the host enforces, and no others', () => {
    const ctl = makeControlStub();
    assert.deepEqual(ctl._networkPermissionList().map(([key]) => key), PERMISSION_KEYS);
    const out = ctl._renderSettingsPanel('network');
    const boxes = extractTags(out, 'input').filter((i) => i.attrs['data-network-perm']);
    assert.deepEqual(boxes.map((b) => b.attrs['data-network-perm']), PERMISSION_KEYS);
  });

  it('resolves every aria-describedby and uses a password field', () => {
    const out = makeControlStub()._renderSettingsPanel('network');
    for (const input of extractTags(out, 'input')) {
      for (const ref of String(input.attrs['aria-describedby'] || '').split(/\s+/).filter(Boolean)) assert.ok(findById(out, ref), `${input.attrs.id} -> ${ref}`);
      assert.equal('checked' in input.attrs, false, 'nothing is on before the real state arrives');
    }
    assert.equal(findById(out, 'network-password').attrs.type, 'password');
    assert.equal(findById(out, 'network-password').attrs.autocomplete, 'new-password');
    assert.equal(findById(out, 'network-status').attrs['aria-live'], 'polite');
    assert.ok('hidden' in findById(out, 'network-remote').attrs, 'the remote view starts hidden');
    assert.match(out, /Encrypt connections \(HTTPS\)/);
    assert.match(out, /A raw command can do anything the other switches cover/);
  });
});

describe('_applyNetworkState on the host', () => {
  it('shows the server state, the addresses and the switches', () => {
    const els = buildDom();
    makeControlStub()._applyNetworkState(hostState());
    assert.equal(els['network-host'].hidden, false);
    assert.equal(els['network-remote'].hidden, true);
    assert.equal(els['network-enabled'].checked, true);
    assert.equal(els['network-enabled'].disabled, false);
    assert.match(els['network-status'].textContent, /Network access is on/);
    assert.match(els['network-addresses'].innerHTML, /<code>https:\/\/192\.168\.1\.5:8380<\/code>/);
    assert.equal(els['network-encrypt'].checked, true);
    assert.equal(els['network-fingerprint'].textContent, 'This computer\'s certificate, SHA-256 fingerprint: AB:CD:EF:01');
    assert.equal(els['network-fingerprint'].classList.contains('network-status--error'), false);
    assert.match(els['network-addresses'].innerHTML, /shack\.local/);
    assert.equal(els['network-pairing'].hidden, true, 'no pairing code, no pairing block');
    assert.equal(els['network-port'].value, '8380');
    assert.equal(els['network-password-save'].textContent, 'Change password');
    assert.equal(els['network-allow-all'].checked, false);
    assert.equal(els['network-perm-meterSettings'].checked, true);
    assert.equal(els['network-perm-firmware'].checked, false);
    assert.equal(els['network-perm-firmware'].disabled, false);
    assert.equal(els['network-sessions'].textContent, '2 signed in, 1 open now.');
    assert.equal(els['network-sign-out-all'].disabled, false);
  });

  it('warns plainly when encryption is off, and names a supplied certificate as the owner\'s', () => {
    const els = buildDom();
    const ctl = makeControlStub();
    ctl._applyNetworkState(hostState({ config: { encrypt: false }, status: { secure: false, certificate: null } }));
    assert.equal(els['network-encrypt'].checked, false);
    assert.equal(els['network-fingerprint'].textContent, 'Not encrypted. Anyone on this network can read the connection, including the password.');
    assert.ok(els['network-fingerprint'].classList.contains('network-status--error'));
    ctl._applyNetworkState(hostState({ config: { ownCertificate: true }, status: { certificate: { fingerprint256: '11:22', generated: false } } }));
    assert.equal(els['network-fingerprint'].textContent, 'Your certificate, SHA-256 fingerprint: 11:22');
    ctl._applyNetworkState(hostState({ config: { enabled: false }, status: { running: false, certificate: null, addresses: [] } }));
    assert.equal(els['network-fingerprint'].textContent, 'The certificate is made the first time network access is turned on.');
  });

  it('shows every switch on and locked while everything is allowed', () => {
    const els = buildDom();
    makeControlStub()._applyNetworkState(hostState({ config: { permissions: { allowAll: true, meterSettings: false } } }));
    assert.equal(els['network-allow-all'].checked, true);
    for (const key of PERMISSION_KEYS) {
      assert.equal(els[`network-perm-${key}`].checked, true, key);
      assert.equal(els[`network-perm-${key}`].disabled, true, key);
    }
  });

  it('keeps the on switch locked until a password exists', () => {
    const els = buildDom();
    makeControlStub()._applyNetworkState(hostState({ config: { enabled: false, hasPassword: false }, status: { running: false, sessions: 0, clients: 0, addresses: [] } }));
    assert.equal(els['network-enabled'].disabled, true);
    assert.equal(els['network-enabled'].checked, false);
    assert.equal(els['network-status'].textContent, 'Set a password to turn on network access.');
    assert.equal(els['network-password-save'].textContent, 'Set password');
    assert.equal(els['network-addresses'].hidden, true);
    assert.equal(els['network-sessions'].textContent, 'None.');
    assert.equal(els['network-sign-out-all'].disabled, true);
  });

  it('shows errors, and off', () => {
    const els = buildDom();
    const ctl = makeControlStub();
    ctl._applyNetworkState(hostState({ status: { running: false, error: 'Port 8380 is already in use on this computer. Choose another port.', addresses: [] } }));
    assert.match(els['network-status'].textContent, /already in use/);
    assert.ok(els['network-status'].classList.contains('network-status--error'));
    ctl._applyNetworkState(hostState({ config: { enabled: false }, status: { running: false, addresses: [] } }));
    assert.equal(els['network-status'].textContent, 'Network access is off.');
    assert.equal(els['network-status'].classList.contains('network-status--error'), false);
    ctl._applyNetworkState(hostState({ error: 'Choose a port from 1024 to 65535.' }));
    assert.equal(els['network-status'].textContent, 'Choose a port from 1024 to 65535.');
  });

  it('does not overwrite the port while it is being typed', () => {
    const els = buildDom();
    els['network-port'].value = '90';
    globalThis.document.activeElement = els['network-port'];
    makeControlStub()._applyNetworkState(hostState());
    assert.equal(els['network-port'].value, '90');
  });

  it('escapes addresses', () => {
    const els = buildDom();
    makeControlStub()._applyNetworkState(hostState({ status: { addresses: [{ url: 'http://<img src=x onerror=1>:8380' }] } }));
    assert.doesNotMatch(els['network-addresses'].innerHTML, /<img/);
    assert.match(els['network-addresses'].innerHTML, /&lt;img/);
  });

  it('tolerates a panel that is not in the page', () => {
    globalThis.document.getElementById = () => null;
    const ctl = makeControlStub();
    assert.doesNotThrow(() => { ctl._applyNetworkState(hostState()); ctl._applyNetworkState(null); ctl._applyNetworkState({ remote: true }); });
  });
});

describe('in a remote browser', () => {
  it('shows what the host allows, and nothing to change', () => {
    const els = buildDom();
    const ctl = makeControlStub();
    ctl._applyNetworkState({ remote: true, hostName: 'shack-pi', permissions: { meterSettings: true, firmware: false } });
    assert.equal(els['network-host'].hidden, true);
    assert.equal(els['network-remote'].hidden, false);
    assert.equal(els['network-remote-summary'].textContent,
      'You are connected to shack-pi over the network. Allowed: change meter settings. Turned off on the host: restart meters, update firmware, save workspaces and logs, change sites, send raw commands.');
  });

  it('words view-only and full control plainly', () => {
    const ctl = makeControlStub();
    assert.equal(ctl._networkRemoteSummary({ permissions: {} }), 'You are connected over the network. The host allows viewing only.');
    const all = Object.fromEntries(PERMISSION_KEYS.map((k) => [k, true]));
    assert.equal(ctl._networkRemoteSummary({ hostName: 'h', permissions: all }), 'You are connected to h over the network. The host allows full control.');
  });
});

describe('_bindSettingsNetwork', () => {
  function bind(apiOver = {}) {
    const els = buildDom();
    const calls = [];
    globalThis.window.electronAPI = {
      networkGetState: async () => hostState(),
      networkUpdate: async (patch) => { calls.push(['update', patch]); return hostState(); },
      networkSetPassword: async (pw) => { calls.push(['password', pw]); return hostState(); },
      networkSignOutAll: async () => { calls.push(['signOutAll']); return hostState({ status: { sessions: 0, clients: 0 } }); },
      ...apiOver,
    };
    const announced = [];
    const ctl = makeControlStub({ announce: (text, opts) => announced.push([text, opts]) });
    return { els, calls, ctl, announced, ready: ctl._bindSettingsPanel('network') };
  }

  it('loads the state, then sends each change as a small patch', async () => {
    const { els, calls, ready } = bind();
    await ready;
    assert.equal(els['network-enabled'].checked, true);

    els['network-enabled'].handlers.change({ target: { checked: false } });
    els['network-encrypt'].handlers.change({ target: { checked: false } });
    els['network-allow-all'].handlers.change({ target: { checked: true } });
    els['network-perm-firmware'].handlers.change({ target: { checked: true } });
    els['network-port'].value = '9000';
    els['network-port'].handlers.change();
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(calls, [
      ['update', { enabled: false }],
      ['update', { encrypt: false }],
      ['update', { permissions: { allowAll: true } }],
      ['update', { permissions: { firmware: true } }],
      ['update', { port: 9000 }],
    ]);
  });

  it('refuses a bad port without asking the main process', async () => {
    const { els, calls, ready } = bind();
    await ready;
    for (const value of ['80', '70000', 'abc', '']) {
      els['network-port'].value = value;
      els['network-port'].handlers.change();
    }
    assert.deepEqual(calls, []);
    assert.equal(els['network-status'].textContent, 'Choose a port from 1024 to 65535.');
  });

  it('saves the password from the button or Enter, then clears the field', async () => {
    const { els, calls, ctl, announced, ready } = bind();
    await ready;
    els['network-password'].value = 'a good password';
    await ctl._networkSavePassword();
    assert.deepEqual(calls, [['password', 'a good password']]);
    assert.equal(els['network-password'].value, '');
    assert.deepEqual(announced, [['Network access password saved', undefined]]);

    els['network-password'].value = 'another one!!';
    let prevented = false;
    els['network-password'].handlers.keydown({ key: 'Enter', preventDefault() { prevented = true; } });
    els['network-password'].handlers.keydown({ key: 'a', preventDefault() { throw new Error('not for other keys'); } });
    await new Promise((r) => setImmediate(r));
    assert.ok(prevented);
    assert.deepEqual(calls[1], ['password', 'another one!!']);
    assert.equal(typeof els['network-password-save'].handlers.click, 'function');
  });

  it('keeps a rejected password in the field and announces why', async () => {
    const { els, ctl, announced, ready } = bind({ networkSetPassword: async () => ({ ...hostState(), error: 'Use at least 8 characters.' }) });
    await ready;
    els['network-password'].value = 'short';
    await ctl._networkSavePassword();
    assert.equal(els['network-password'].value, 'short');
    assert.equal(els['network-status'].textContent, 'Use at least 8 characters.');
    assert.deepEqual(announced, [['Use at least 8 characters.', { assertive: true }]]);
  });

  it('signs every browser out on request', async () => {
    const { els, calls, ready } = bind();
    await ready;
    await els['network-sign-out-all'].handlers.click();
    assert.deepEqual(calls, [['signOutAll']]);
    assert.equal(els['network-sessions'].textContent, 'None.');
  });

  it('shows a failure to reach the main process', async () => {
    const { els, ctl, ready } = bind({ networkUpdate: async () => { throw new Error('boom'); } });
    await ready;
    await ctl._networkUpdate({ enabled: true });
    assert.equal(els['network-status'].textContent, 'Could not change network access: boom');
  });

  it('in a remote browser, follows permission changes and offers sign out', async () => {
    let onChange;
    let signedOut = 0;
    const { els, ready } = bind({
      networkGetState: async () => ({ remote: true, hostName: 'pi', permissions: {} }),
      networkSignOut: () => { signedOut += 1; },
      onRemotePermissionsChanged: (cb) => { onChange = cb; },
    });
    await ready;
    assert.match(els['network-remote-summary'].textContent, /viewing only/);
    onChange({ meterSettings: true, meterRestart: true, firmware: true, files: true, sites: true, rawCommands: true });
    assert.match(els['network-remote-summary'].textContent, /full control/);
    els['network-remote-signout'].handlers.click();
    assert.equal(signedOut, 1);
  });

  it('does nothing without a bridge', async () => {
    buildDom();
    globalThis.window.electronAPI = undefined;
    const ctl = makeControlStub();
    assert.equal(await ctl._bindSettingsPanel('network'), null);
    assert.equal(await ctl._networkUpdate({}), null);
    assert.equal(await ctl._networkSavePassword(), null);
  });
});
