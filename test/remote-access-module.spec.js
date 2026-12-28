'use strict';
// The remote-access module (lib/remote-access) is meant to be carried to other apps.
// These tests hold it to that: it stands alone, it knows nothing about DWM Control, and
// a different, minimal app can plug into it with nothing but an adapter object.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { RemoteAccessService, createPermissionSet } = require('../lib/remote-access');
const { createConfigStore } = require('../lib/remote-access/config');
const { hashPassword } = require('../lib/remote-access/auth');
const { freePort } = require('./helpers/sim-server');
const { request, TestBrowser, waitFor } = require('./helpers/web-client');

const MODULE_DIR = path.join(__dirname, '..', 'lib', 'remote-access');

function moduleFiles(dir = MODULE_DIR) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...moduleFiles(full));
    else out.push(full);
  }
  return out;
}

describe('the module stands alone', () => {
  const files = moduleFiles();
  const sources = files.filter((f) => /\.(js|css|html)$/.test(f));

  it('requires nothing but Node itself and its own files', () => {
    const builtins = new Set(builtinModules);
    let checked = 0;
    for (const file of files.filter((f) => f.endsWith('.js') && !f.includes(`${path.sep}client${path.sep}`))) {
      const source = fs.readFileSync(file, 'utf8');
      for (const match of source.matchAll(/require\('([^']+)'\)/g)) {
        const name = match[1];
        checked += 1;
        if (name.startsWith('./')) {
          assert.ok(fs.existsSync(path.resolve(path.dirname(file), `${name}.js`)) || fs.existsSync(path.resolve(path.dirname(file), name)), `${path.basename(file)} -> ${name}`);
        } else {
          assert.ok(builtins.has(name.replace(/^node:/, '')), `${path.basename(file)} requires ${name}, which is not part of Node`);
        }
      }
    }
    assert.ok(checked > 20);
  });

  it('never mentions the app it happens to live in', () => {
    for (const file of sources) {
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /dwm|\bmeters?\b|serial[- ]port|firmware/i, path.relative(MODULE_DIR, file));
    }
  });

  it('carries no key, certificate, password or token of its own', () => {
    for (const file of sources) {
      const source = fs.readFileSync(file, 'utf8');
      const name = path.relative(MODULE_DIR, file);
      assert.doesNotMatch(source, /-----BEGIN [A-Z ]*(PRIVATE KEY|CERTIFICATE)-----\s*[A-Za-z0-9+/=]{20}/, `${name} embeds key material`);
      assert.doesNotMatch(source, /(secret|token|apikey|api_key|passphrase)\s*[:=]\s*['"][^'"]{8,}['"]/i, `${name} embeds a secret`);
      assert.doesNotMatch(source, /Math\.random\(/, `${name} uses a non-cryptographic random source`);
    }
  });

  it('draws every secret from the operating system\'s random source', () => {
    const read = (f) => fs.readFileSync(path.join(MODULE_DIR, f), 'utf8');
    assert.match(read('auth.js'), /crypto\.randomBytes\(SCRYPT\.saltLength\)/, 'password salt');
    assert.match(read('auth.js'), /crypto\.randomBytes\(32\)\.toString\('base64url'\)/, 'session token');
    assert.match(read('auth.js'), /crypto\.timingSafeEqual/, 'constant-time comparison');
    assert.match(read('tls-cert.js'), /crypto\.generateKeyPairSync\('ec', \{ namedCurve: 'prime256v1' \}\)/, 'certificate key');
    assert.match(read('tls-cert.js'), /crypto\.randomBytes\(16\)/, 'certificate serial');
  });

  it('is small', () => {
    const lines = sources.reduce((sum, f) => sum + fs.readFileSync(f, 'utf8').split('\n').length, 0);
    assert.ok(lines < 3500, `${lines} lines`);
  });
});

// ─── A different app, plugged in ──────────────────────────────────────────────
// Shaped like an app whose main process owns the devices and pushes events to every
// window: channels with colons, events broadcast to all, scripts that import each
// other, and its own permission categories.

describe('another app plugs in with an adapter and nothing else', () => {
  let tmp;
  let service;
  let origin;
  let relays;
  const password = 'another-app-pass';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ra-other-'));
    const root = path.join(tmp, 'renderer');
    fs.mkdirSync(path.join(root, 'components'), { recursive: true });
    fs.mkdirSync(path.join(root, '.private'));
    fs.writeFileSync(path.join(root, 'index.html'), '<!DOCTYPE html><html><head><title>Other</title></head><body><script type="module" src="./renderer.js"></script></body></html>');
    fs.writeFileSync(path.join(root, 'renderer.js'), "import './components/card.js';\n");
    fs.writeFileSync(path.join(root, 'components', 'card.js'), 'export const card = 1;\n');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'not for browsers');
    fs.writeFileSync(path.join(root, '.private', 'x.js'), 'hidden');
    fs.writeFileSync(path.join(tmp, 'outside.js'), 'outside the page root');
    fs.writeFileSync(path.join(tmp, 'bridge.js'), '// the app\'s own bridge\n');

    relays = [false, false];
    const permissions = createPermissionSet({ keys: ['relays', 'presets'], labels: { relays: 'switching relays', presets: 'changing presets' } });
    const channels = {
      'device:list': { run: () => [{ id: 'usbserial:1', name: 'forward' }] },
      'gpio:getRelayStates': { run: () => relays },
      'gpio:setRelay': { permission: 'relays', run: (ctx, index, state) => { relays[index] = Boolean(state); service.broadcast('gpio:relay', { index, state: relays[index] }); return { success: true }; } },
      'preset:activate': { permission: 'presets', refuse: 'result', run: () => ({ success: true }) },
    };
    const app = {
      name: 'Other App',
      version: '0.2.0',
      permissions,
      hasChannel: (channel) => Object.prototype.hasOwnProperty.call(channels, channel),
      channelPermission: (channel) => channels[channel].permission || null,
      channelRefusal: (channel) => channels[channel].refuse || 'throw',
      invoke: (channel, ctx, ...args) => channels[channel].run(ctx, ...args),
      uploads: { preset: { maxBytes: 1024, permission: 'presets', handle: (name, buffer) => ({ name, bytes: buffer.length }) } },
      page: { root, mode: 'directory', inject: ['/web/app-bridge.js'], files: { '/web/app-bridge.js': path.join(tmp, 'bridge.js') } },
    };

    const dataDir = path.join(tmp, 'data');
    const port = await freePort();
    createConfigStore({ dataDir, permissions }).save({ enabled: true, port, bindAddress: '127.0.0.1', password: await hashPassword(password) });
    service = new RemoteAccessService({ app, dataDir, hostName: 'other-host', defaultPort: 3000, serverOptions: { limits: { loginFailDelayMs: 0 } } });
    await service.init();
    origin = `https://127.0.0.1:${port}`;
  });

  after(async () => {
    await service.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('gets the sign-in page under its own name, without an icon it did not supply', async () => {
    const login = await request(origin, '/login');
    assert.match(login.text, /<title>Other App - Sign in<\/title>/);
    assert.match(login.text, /<h1>Other App<\/h1>/);
    assert.doesNotMatch(login.text, /<img/);
    assert.equal((await request(origin, '/web/icon.png')).status, 404);
    const cookie = (await request(origin, '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1' }, body: JSON.stringify({ password }),
    })).headers['set-cookie'][0];
    assert.match(cookie, /^__Host-otherapp_session_\d+=/);
  });

  it('refuses its own name as a password', async () => {
    for (const weak of ['Other App', 'otherapp', 'otherapp1']) {
      assert.match((await service.setPassword(weak)).error || 'accepted', /too easy to guess|at least 8/);
    }
  });

  it('serves a page whose scripts import each other, and nothing it should not', async () => {
    const browser = await TestBrowser.signIn(origin, password);
    const page = await browser.get('/');
    assert.match(page.text, /<script src="\/web\/remote-client\.js"><\/script>\s*<script src="\/web\/app-bridge\.js"><\/script>\s*<script type="module"/);
    assert.equal((await browser.get('/renderer.js')).text, "import './components/card.js';\n");
    assert.equal((await browser.get('/components/card.js')).status, 200);
    assert.equal((await browser.get('/web/app-bridge.js')).status, 200);
    for (const target of ['/notes.txt', '/.private/x.js', '/../outside.js', '/%2e%2e/outside.js', '/components/../../outside.js',
      '/components/..%2f..%2foutside.js', '/components', '/components/', '/nope.js', '/renderer.js%00', '/components%5ccard.js']) {
      const response = await request(origin, '/', { rawPath: target, headers: { Cookie: browser.cookie } });
      assert.ok([400, 404].includes(response.status), `${target} -> ${response.status}`);
    }
    assert.equal((await request(origin, '/renderer.js')).status, 302, 'and nothing at all before signing in');
  });

  it('does not follow a link out of the page folder', async (t) => {
    try {
      fs.symlinkSync(path.join(tmp, 'outside.js'), path.join(tmp, 'renderer', 'link.js'));
    } catch (_) {
      t.skip('symlinks are not available here');
      return;
    }
    const browser = await TestBrowser.signIn(origin, password);
    assert.equal((await browser.get('/link.js')).status, 404);
  });

  it('calls channels with colons in their names, and enforces the app\'s own switches', async () => {
    const browser = await TestBrowser.signIn(origin, password);
    assert.deepEqual((await browser.get('/api/session')).json.permissions, { relays: false, presets: false });
    assert.equal((await browser.get('/api/session')).json.app, 'Other App');
    assert.equal('api' in (await browser.get('/api/session')).json, false, 'an app that names no API number reports none');
    assert.deepEqual(await browser.rpc('device:list'), [{ id: 'usbserial:1', name: 'forward' }]);
    assert.deepEqual(await browser.rpc('gpio:getRelayStates'), [false, false]);

    await assert.rejects(browser.rpc('gpio:setRelay', 0, true), (error) => error.notAllowed === true && /switching relays is turned off on the host/.test(error.message));
    assert.deepEqual(await browser.rpc('preset:activate', 'p1'), { success: false, error: 'Not allowed from a remote connection: changing presets is turned off on the host.', output: '', notAllowed: true });
    assert.deepEqual(relays, [false, false], 'the app was never called');

    await service.update({ permissions: { relays: true } });
    assert.deepEqual(await browser.rpc('gpio:setRelay', 1, true), { success: true });
    assert.deepEqual(relays, [false, true]);
    await assert.rejects(browser.rpc('made:up'), /HTTP 404/);
    await service.update({ permissions: { relays: false } });
  });

  it('broadcasts the app\'s events to every browser', async () => {
    await service.update({ permissions: { allowAll: true } });
    const a = await TestBrowser.signIn(origin, password);
    const b = await TestBrowser.signIn(origin, password);
    await a.openEvents(); await b.openEvents();
    await a.rpc('gpio:setRelay', 0, true);
    await waitFor(() => a.named('gpio:relay').length === 1 && b.named('gpio:relay').length === 1);
    assert.deepEqual(b.named('gpio:relay')[0].data, { index: 0, state: true });
    a.closeEvents(); b.closeEvents();
    await service.update({ permissions: { allowAll: false } });
  });

  it('accepts the uploads it declares, under the same rules', async () => {
    const browser = await TestBrowser.signIn(origin, password);
    const send = (name, headers = {}) => request(origin, `/api/upload/${name}?name=mine.json`, {
      method: 'POST', body: Buffer.from('{"a":1}'),
      headers: { Cookie: browser.cookie, 'Content-Type': 'application/octet-stream', 'X-Remote-Request': '1', 'X-Remote-Client': browser.clientId, ...headers },
    });
    assert.deepEqual((await send('preset')).json, { ok: false, notAllowed: true, error: 'Not allowed from a remote connection: changing presets is turned off on the host.' });
    await service.update({ permissions: { presets: true } });
    assert.deepEqual((await send('preset')).json, { ok: true, result: { name: 'mine.json', bytes: 7 } });
    assert.equal((await send('firmware')).status, 404, 'an upload this app never declared');
    assert.equal((await send('constructor')).status, 404);
    assert.equal((await send('preset', { 'X-Remote-Request': '' })).status, 403);
    assert.equal((await request(origin, '/api/upload/preset', { method: 'POST', body: Buffer.alloc(4096),
      headers: { Cookie: browser.cookie, 'Content-Type': 'application/octet-stream', 'X-Remote-Request': '1', 'X-Remote-Client': browser.clientId } })).status, 413);
  });

  it('uses the app\'s default port and reports its settings the same way', async () => {
    const fresh = new RemoteAccessService({
      app: service.app, dataDir: path.join(tmp, 'fresh'), defaultPort: 3000,
    });
    assert.equal(fresh.getState().config.port, 3000);
    assert.deepEqual(fresh.getState().config.permissions, { allowAll: false, relays: false, presets: false });
    assert.equal(fresh.getState().status.running, false);
  });
});

describe('createPermissionSet', () => {
  it('rejects key names that would collide or mislead', () => {
    for (const keys of [['read'], ['allowAll'], ['has space'], ['__proto__'], [42], ['']]) {
      assert.throws(() => createPermissionSet({ keys }), /Invalid permission key/);
    }
  });
  it('treats no category, and "read", as always allowed', () => {
    const set = createPermissionSet({ keys: ['a'], labels: { a: 'doing a' } });
    assert.equal(set.isAllowed({}, null), true);
    assert.equal(set.isAllowed({}, 'read'), true);
    assert.equal(set.isAllowed({}, 'a'), false);
    assert.equal(set.isAllowed({ a: true }, 'a'), true);
    assert.equal(set.isAllowed({ a: true }, 'b'), false);
    assert.equal(set.refusalMessage('a'), 'Not allowed from a remote connection: doing a is turned off on the host.');
    assert.equal(set.changed({ a: true }, { a: true }), false);
    assert.equal(set.changed({ a: true }, { allowAll: true }), true);
  });
});
