'use strict';
// The desktop bridge (preload.js), the browser bridge (lib/web/client/bridge.js, on top of
// the remote-access client) and the
// shared core must stay in step: a method added to one and forgotten in another would
// work on the desktop and fail in a browser, or the other way round.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { CHANNELS } = require('../lib/core/app-core');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const preload = read('preload.js');
const remoteClient = read('lib/remote-access/client/remote-client.js');
const bridge = read('lib/web/client/bridge.js');
const main = read('main.js');

// Methods of the object preload.js exposes: `  name: (` at the top level of the literal.
const preloadMethods = [...preload.matchAll(/^ {2}([A-Za-z]\w*):\s/gm)].map((m) => m[1]);
const preloadInvokes = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+)'/g)].map((m) => m[1]);

// Load the browser bridge against stand-in browser globals and inspect what it defines.
function loadBridge() {
  const calls = [];
  const sandbox = {
    console,
    setTimeout, clearTimeout,
    Uint8Array, Promise, JSON, Object, Array, String, Number, Boolean, Error, Date, encodeURIComponent,
    URL: { createObjectURL: () => 'blob:x', revokeObjectURL() {} },
    Blob: class { constructor(parts) { this.parts = parts; } },
    EventSource: class { constructor(url) { this.url = url; this.readyState = 0; } addEventListener() {} close() {} },
    fetch: async (url, options = {}) => {
      calls.push({ url, options });
      return { status: 200, ok: true, json: async () => ({ ok: true, result: { success: true, echoed: JSON.parse(options.body || '{}') } }) };
    },
    document: {
      readyState: 'complete', body: null,
      documentElement: { classList: { toggle() {} }, setAttribute() {} },
      getElementById: () => null, querySelector: () => null, createElement: () => ({ style: {}, setAttribute() {}, addEventListener() {}, click() {} }),
      addEventListener() {},
    },
  };
  sandbox.window = sandbox;
  sandbox.crypto = { getRandomValues: (a) => { for (let i = 0; i < a.length; i++) a[i] = (i * 37 + 11) & 255; return a; } };
  sandbox.location = { protocol: 'http:', hostname: 'host', replace() {}, reload() {} };
  sandbox.addEventListener = () => {};
  sandbox.removeEventListener = () => {};
  vm.createContext(sandbox);
  vm.runInContext(remoteClient, sandbox);
  vm.runInContext(bridge, sandbox);
  return { api: sandbox.electronAPI, calls };
}

describe('browser bridge', () => {
  const { api, calls } = loadBridge();

  it('offers every method the desktop bridge offers', () => {
    assert.ok(preloadMethods.length > 40, `found ${preloadMethods.length} desktop methods`);
    for (const name of preloadMethods) {
      // Changing network settings is deliberately host-only, and so is everything about
      // the Meter Hosts this computer is paired with: a browser must not reach them.
      if (['networkUpdate', 'networkSetPassword', 'networkSignOutAll'].includes(name) || /^(on)?[pP]airedHosts?[A-Z]/.test(name)) {
        assert.equal(name in api, false, `${name} must not exist in a browser`);
        continue;
      }
      assert.equal(typeof api[name], 'function', `bridge.js is missing ${name}`);
    }
  });

  it('calls only channels the core knows', () => {
    const used = [...bridge.matchAll(/rpc\('([a-z0-9-]+)'/g)].map((m) => m[1]);
    assert.ok(used.length > 20);
    for (const channel of used) assert.ok(channel in CHANNELS, `core has no channel ${channel}`);
  });

  it('sends calls with the headers the server requires, never with credentials in the URL', async () => {
    calls.length = 0;
    const result = await api.writeSerial('/dev/ttyACM0', 'data');
    assert.deepEqual(result.echoed, { args: [{ portPath: '/dev/ttyACM0', data: 'data' }] });
    const [{ url, options }] = calls;
    assert.equal(url, '/api/rpc/write-serial');
    assert.equal(options.method, 'POST');
    assert.equal(options.credentials, 'same-origin');
    assert.equal(options.headers['X-Remote-Request'], '1');
    assert.match(options.headers['X-Remote-Client'], /^[A-Za-z0-9_-]{16,64}$/);
    assert.equal(options.headers['Content-Type'], 'application/json');
  });

  it('passes arguments in the shape the desktop bridge does', async () => {
    const shapes = [
      [() => api.openSerialPort('/dev/x', 115200), 'open-serial-port', [{ portPath: '/dev/x', baudRate: 115200 }]],
      [() => api.closeSerialPort('/dev/x'), 'close-serial-port', [{ portPath: '/dev/x' }]],
      [() => api.uploadFirmware({ hexFilePath: 'a', deviceInfo: {} }), 'upload-firmware', [{ hexFilePath: 'a', deviceInfo: {} }]],
      [() => api.getFileStats('/p'), 'get-file-stats', ['/p']],
      [() => api.svWsLoad({ id: 'x' }), 'sv-ws-load', [{ id: 'x' }]],
      [() => api.svLogRow({ row: 'r' }), 'sv-log-row', [{ row: 'r' }]],
      [() => api.getSerialPorts(), 'get-serial-ports', []],
    ];
    for (const [call, channel, args] of shapes) {
      calls.length = 0;
      await call();
      assert.equal(calls[0].url, `/api/rpc/${channel}`);
      assert.deepEqual(JSON.parse(calls[0].options.body), { args });
    }
  });

  it('answers host-only actions itself, without a request', async () => {
    calls.length = 0;
    assert.equal((await api.checkForUpdates()).success, false);
    assert.equal((await api.downloadUpdate()).success, false);
    assert.equal((await api.installUpdate()).success, false);
    assert.equal((await api.installWinUsbDriver()).success, false);
    assert.equal((await api.svWsSetFolder()).canceled, true);
    assert.equal((await api.svLogSetDir()).canceled, true);
    assert.equal(await api.getAccessibilitySupport(), false);
    assert.equal(typeof api.onMenuAction('menu-sv-save', () => {}), 'function');
    assert.equal(calls.length, 0);
  });

  it('does nothing when the desktop bridge is already present', () => {
    const real = { marker: true };
    const sandbox = { window: null, electronAPI: real };
    sandbox.window = sandbox;
    vm.runInNewContext(bridge, sandbox);
    assert.equal(sandbox.electronAPI, real);
  });
});

describe('desktop main process', () => {
  const handled = [...main.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]);
  const shared = [...main.match(/const SHARED_CHANNELS = \[([\s\S]*?)\];/)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);

  it('answers every channel preload.js invokes, exactly once', () => {
    const all = [...handled, ...shared];
    for (const channel of new Set(preloadInvokes)) assert.ok(all.includes(channel), `main.js does not handle ${channel}`);
    assert.equal(new Set(all).size, all.length, 'a channel is registered twice');
  });

  it('shares only channels the core implements', () => {
    for (const channel of shared) assert.ok(channel in CHANNELS, channel);
  });

  it('keeps dialogs, updates and network settings out of the core', () => {
    for (const channel of handled) assert.equal(channel in CHANNELS, false, `${channel} is local-only but the core also has it`);
  });
});
