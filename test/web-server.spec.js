'use strict';
// lib/remote-access/server.js with DWM Control's adapter, end to end over real HTTP(S), on simulated meters.
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const { execFileSync } = require('node:child_process');
const { startSimServer } = require('./helpers/sim-server');
const { request, cookieFrom, TestBrowser, waitFor } = require('./helpers/web-client');

const HEX = Buffer.from(':020000040800F2\n:0400000001020304F2\n:00000001FF\n');
const PORT_A = '/dev/ttyACM0';
const frame = (cmd, req, extra = '') => `proto=2 type=cmd cmd=${cmd} req=${req}${extra ? ' ' + extra : ''}\r\n`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// The host keeps its own hold on every meter, so what a tab holds is asked of the hub.
const holds = (s, tab, port = PORT_A) => s.core.hub.isOpenFor(`web:${tab.clientId}`, port);
const FAST = { limits: { loginFailDelayMs: 0 } };

describe('before signing in', () => {
  let s;
  before(async () => { s = await startSimServer({ serverOptions: FAST }); });
  after(async () => { await s.stop(); });

  it('sends pages to the sign-in page and refuses the API', async () => {
    const page = await request(s.origin, '/');
    assert.equal(page.status, 302);
    assert.equal(page.headers.location, '/login');
    for (const p of ['/api/session', '/api/events?client=abcdefghijklmnop0123', '/api/rpc/get-serial-ports']) {
      assert.equal((await request(s.origin, p)).status, 401, p);
    }
    const rpc = await request(s.origin, '/api/rpc/get-serial-ports', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1', 'X-Remote-Client': 'abcdefghijklmnop0123' }, body: '{"args":[]}',
    });
    assert.equal(rpc.status, 401);
  });

  it('serves nothing of the app itself', async () => {
    for (const p of ['/index.html', '/renderer.js', '/renderer/modules/control.js', '/styles.css', '/web/bridge.js', '/web/remote-client.js', '/assets/icon.png', '/node_modules/dwm-core/dist/dwm-protocol.browser.js']) {
      const response = await request(s.origin, p);
      assert.equal(response.status, 302, p);
      assert.equal(response.text, '');
    }
  });

  it('serves the sign-in page, its two files and the icon', async () => {
    const login = await request(s.origin, '/login');
    assert.equal(login.status, 200);
    assert.match(login.text, /id="login-password"/);
    assert.doesNotMatch(login.text, /<script(?![^>]*\bsrc=)/, 'no inline script');
    assert.match(login.headers['content-security-policy'], /script-src 'self';/);
    assert.equal((await request(s.origin, '/web/login.js')).status, 200);
    assert.equal((await request(s.origin, '/web/login.css')).status, 200);
    assert.equal((await request(s.origin, '/web/icon.png')).headers['content-type'], 'image/png');
    assert.equal((await request(s.origin, '/favicon.ico')).status, 200);
    assert.match(login.text, /<title>DWM Control - Sign in<\/title>/);
    assert.doesNotMatch(login.text, /\{\{/, 'every placeholder was filled');
  });

  it('sets protective headers on every response', async () => {
    for (const p of ['/login', '/', '/api/session', '/nope']) {
      const { headers } = await request(s.origin, p);
      assert.equal(headers['x-content-type-options'], 'nosniff', p);
      assert.equal(headers['x-frame-options'], 'DENY', p);
      assert.equal(headers['referrer-policy'], 'no-referrer', p);
      assert.equal(headers['cache-control'], p === '/login' ? 'private, no-cache' : 'no-store', p);
      assert.equal(headers['access-control-allow-origin'], undefined, p);
      assert.equal(headers['strict-transport-security'], undefined, 'no HSTS: it would bind every other service on this host name');
    }
  });

  it('allows only GET and POST', async () => {
    for (const method of ['PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']) {
      const response = await request(s.origin, '/login', { method });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.allow, 'GET, POST');
    }
  });

  it('refuses a Host header that does not name this machine', async () => {
    for (const host of ['evil.example.com', `evil.example.com:${s.port}`, '127.0.0.1.evil.com', 'a b']) {
      const response = await request(s.origin, '/login', { headers: { Host: host } });
      assert.equal(response.status, 403, host);
    }
    for (const host of [`127.0.0.1:${s.port}`, `localhost:${s.port}`, `shack-pi.local:${s.port}`, `[::1]:${s.port}`, 'sim-host']) {
      assert.equal((await request(s.origin, '/login', { headers: { Host: host } })).status, 200, host);
    }
  });

  it('refuses a request that carries two Host headers', async () => {
    const send = (hosts) => new Promise((resolve, reject) => {
      const secure = s.origin.startsWith('https');
      const socket = secure ? tls.connect({ port: s.port, host: '127.0.0.1', rejectUnauthorized: false }) : net.connect(s.port, '127.0.0.1');
      let out = '';
      socket.on(secure ? 'secureConnect' : 'connect', () => {
        socket.write(`GET /login HTTP/1.1\r\n${hosts.map((h) => `Host: ${h}\r\n`).join('')}Connection: close\r\n\r\n`);
      });
      socket.on('data', (chunk) => { out += chunk; });
      socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d{3})/.exec(out)[1])));
      socket.on('error', reject);
    });
    assert.equal(await send([`127.0.0.1:${s.port}`]), 200);
    assert.equal(await send([`127.0.0.1:${s.port}`, 'evil.example.com']), 400);
    assert.equal(await send(['evil.example.com', `127.0.0.1:${s.port}`]), 403, 'the first one is judged first');
    assert.equal(await send([`127.0.0.1:${s.port}`, `127.0.0.1:${s.port}`]), 400);
  });

  it('refuses callers from public addresses unless the owner allows them', async () => {
    const call = (address) => new Promise((resolve) => {
      const res = {
        headers: {}, statusCode: 0, headersSent: false,
        setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
        end(body) { resolve({ status: this.statusCode, body }); },
      };
      s.service.server._onRequest({ socket: { remoteAddress: address }, headers: { host: '127.0.0.1' }, url: '/login', method: 'GET' }, res);
    });
    for (const address of ['8.8.8.8', '::ffff:203.0.113.9', '2001:4860:4860::8888', undefined]) {
      const result = await call(address);
      assert.equal(result.status, 403, String(address));
      assert.match(result.body, /local network/);
    }
    for (const address of ['192.168.1.20', '::ffff:10.0.0.4', 'fe80::1%eth0', '100.101.102.103']) {
      assert.equal((await call(address)).status, 200, address);
    }
    s.service.config.allowPublicAddresses = true;
    assert.equal((await call('8.8.8.8')).status, 200);
    s.service.config.allowPublicAddresses = false;
  });

  it('rejects malformed request targets', async () => {
    for (const rawPath of ['http://evil.example.com/', `/${'a'.repeat(3000)}`]) {
      const response = await request(s.origin, '/', { rawPath });
      assert.ok([400, 403, 414, 431].includes(response.status), `${rawPath.slice(0, 30)} -> ${response.status}`);
    }
  });
});

describe('signing in', () => {
  let s;
  beforeEach(async () => { s = await startSimServer({ serverOptions: FAST }); });
  afterEach(async () => { await s.stop(); });

  const attempt = (password, headers = {}, body) => request(s.origin, '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1', ...headers },
    body: body === undefined ? JSON.stringify({ password }) : body,
  });

  it('accepts the right password and sets a locked-down cookie', async () => {
    const response = await attempt(s.password);
    assert.equal(response.status, 200);
    assert.deepEqual(response.json, { ok: true, api: 1 });
    const cookie = response.headers['set-cookie'][0];
    assert.match(cookie, new RegExp(`^__Host-dwmcontrol_session_${s.port}=[A-Za-z0-9_-]{43};`));
    assert.match(cookie, /; HttpOnly/);
    assert.match(cookie, /; SameSite=Strict/);
    assert.match(cookie, /; Path=\//);
    assert.match(cookie, /; Max-Age=\d+/);
    assert.match(cookie, /; Secure/);
    assert.doesNotMatch(cookie, /Domain=/, 'host-only');
    const session = await request(s.origin, '/api/session', { headers: { Cookie: cookieFrom(response) } });
    assert.equal(session.json.remote, true);
    assert.equal(session.json.hostName, 'sim-host');
    assert.equal(session.json.api, 1, 'the API number a phone app checks');
    assert.equal(response.json.api, 1, 'and it is in the answer to signing in');
  });

  it('rejects wrong and malformed attempts without a cookie', async () => {
    for (const [response, status] of [
      [await attempt('wrong-password'), 401],
      [await attempt(undefined, {}, '{}'), 401],
      [await attempt(undefined, {}, '{"password":["sim-password"]}'), 401],
      [await attempt(undefined, {}, '{"password":{"$ne":""}}'), 401],
      [await attempt(undefined, {}, 'not json'), 400],
      [await attempt(s.password, { 'Content-Type': 'text/plain' }), 415],
      [await attempt(s.password, { 'Content-Type': 'application/x-www-form-urlencoded' }), 415],
      [await attempt(undefined, {}, JSON.stringify({ password: 'x'.repeat(8000) })), 413],
    ]) {
      assert.equal(response.status, status, response.text);
      assert.equal(response.headers['set-cookie'], undefined);
    }
  });

  it('refuses a sign-in that does not come from its own page', async () => {
    assert.equal((await attempt(s.password, { 'X-Remote-Request': '' })).status, 403);
    assert.equal((await attempt(s.password, { Origin: 'http://evil.example.com' })).status, 403);
    assert.equal((await attempt(s.password, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await attempt(s.password, { Origin: s.origin, 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  });

  it('locks out an address after repeated failures, even for the right password', async () => {
    for (let i = 0; i < 5; i++) assert.equal((await attempt('wrong-password')).status, 401);
    const locked = await attempt(s.password);
    assert.equal(locked.status, 429);
    assert.equal(locked.headers['retry-after'], '30');
    assert.match(locked.json.error, /Too many attempts/);
    assert.equal(locked.headers['set-cookie'], undefined);
    assert.ok(s.logs.some((l) => /failed sign-in from 127\.0\.0\.1/.test(l)), 'failures are logged');
  });

  it('counts guesses sent side by side: no more than five are ever checked', async () => {
    const answers = await Promise.all(Array.from({ length: 9 }, (_, i) => attempt(`wrong-password-${i}`)));
    const statuses = answers.map((a) => a.status);
    assert.equal(statuses.filter((code) => code === 401).length, 5, statuses.join(' '));
    assert.equal(statuses.filter((code) => code === 429).length, 4, statuses.join(' '));
    assert.equal(s.logs.filter((l) => /failed sign-in/.test(l)).length, 5);
    assert.equal((await attempt(s.password)).status, 429);
  });

  it('gives every wrong attempt the same answer', async () => {
    const a = await attempt('wrong-password');
    const b = await attempt('x');
    assert.equal(a.text, b.text);
    assert.equal(a.status, b.status);
  });

  it('signs out, and a signed-out cookie is worthless', async () => {
    const browser = await TestBrowser.signIn(s.origin, s.password);
    assert.equal((await browser.get('/api/session')).status, 200);
    const out = await browser.post('/api/logout', '');
    assert.equal(out.status, 200);
    assert.match(out.headers['set-cookie'][0], /Max-Age=0/);
    assert.equal((await browser.get('/api/session')).status, 401);
  });

  it('ignores cookies it did not issue', async () => {
    for (const value of ['', 'x', 'A'.repeat(43), '../../etc/passwd']) {
      const response = await request(s.origin, '/api/session', { headers: { Cookie: `${s.service.server._cookieName()}=${value}` } });
      assert.equal(response.status, 401, value);
    }
  });

  it('signs every browser out when the password changes or the owner asks', async () => {
    const a = await TestBrowser.signIn(s.origin, s.password);
    const b = await TestBrowser.signIn(s.origin, s.password);
    s.service.signOutAll();
    assert.equal((await a.get('/api/session')).status, 401);
    assert.equal((await b.get('/api/session')).status, 401);

    const c = await TestBrowser.signIn(s.origin, s.password);
    const state = await s.service.setPassword('a brand new one');
    assert.equal(state.error, undefined);
    assert.equal((await c.get('/api/session')).status, 401);
    await assert.rejects(TestBrowser.signIn(s.origin, s.password), /401/);
    await TestBrowser.signIn(s.origin, 'a brand new one');
  });
});

describe('the interface', () => {
  let s;
  let browser;
  before(async () => {
    s = await startSimServer({ serverOptions: FAST });
    browser = await TestBrowser.signIn(s.origin, s.password);
  });
  after(async () => { await s.stop(); });

  it('serves the app page with the browser bridge ahead of every app script', async () => {
    const page = await browser.get('/');
    assert.equal(page.status, 200);
    const client = page.text.indexOf('<script src="/web/remote-client.js">');
    const bridge = page.text.indexOf('<script src="/web/bridge.js">');
    const firstApp = page.text.indexOf('<script src="./node_modules/');
    assert.ok(client !== -1 && client < bridge && bridge < firstApp);
    assert.equal(page.text.match(/<script src="\/web\/bridge\.js">/g).length, 1);
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    const original = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    assert.doesNotMatch(original, /bridge\.js/, 'the desktop page itself is untouched');
  });

  it('serves every file the page refers to', async () => {
    const page = await browser.get('/');
    const refs = [...page.text.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]);
    assert.ok(refs.length > 15);
    for (const ref of refs) {
      const response = await browser.get(ref.replace(/^\.\//, '/'));
      assert.equal(response.status, 200, ref);
      assert.ok(response.text.length > 0, ref);
    }
  });

  it('serves nothing else from the app folder, however it is asked', async () => {
    const targets = [
      '/main.js', '/preload.js', '/package.json', '/package-lock.json', '/.env', '/.git/config', '/CLAUDE.md',
      '/lib/remote-access/server.js', '/lib/remote-access/config.js', '/lib/web/remote-app.js', '/lib/web/client/bridge.js',
      '/lib/remote-access/client/login.html', '/test/helpers/sim-server.js', '/build/installer.nsh', '/web/login.html',
      '/node_modules/dwm-core/package.json', '/node_modules/dwm-core/src/index.js', '/node_modules/serialport/package.json',
      '/renderer/modules/', '/renderer/modules/nope.js', '/assets/', '/assets/../main.js',
      '/renderer/modules/../../main.js', '/renderer/modules/..%2f..%2fmain.js', '/%2e%2e/package.json',
      '/..%2fpackage.json', '/renderer.js%00.png', '//etc/passwd', '/web/../server.js', '/web/login.html',
      '/assets/icon.icns',
    ];
    for (const target of targets) {
      const response = await request(s.origin, '/', { rawPath: target, headers: { Cookie: browser.cookie } });
      assert.ok([400, 404].includes(response.status), `${target} -> ${response.status}`);
      assert.doesNotMatch(response.text, /require\(|"dependencies"|ipcMain/, target);
    }
  });
});

describe('remote calls', () => {
  let s;
  let browser;
  beforeEach(async () => {
    s = await startSimServer({ permissions: { allowAll: true }, serverOptions: { limits: { loginFailDelayMs: 0, clientGraceMs: 120, maxClients: 4 } } });
    browser = await TestBrowser.signIn(s.origin, s.password);
  });
  afterEach(async () => {
    browser.closeEvents();
    await s.stop();
  });

  it('lists only the meters', async () => {
    s.sim.serialManager.listPorts = () => [...s.meters.map((m) => m.portInfo()), { path: '/dev/ttyUSB3', vendorId: '10c4', productId: 'ea60' }];
    const result = await browser.rpc('get-serial-ports');
    assert.deepEqual(result.ports.map((p) => p.path), ['/dev/ttyACM0', '/dev/ttyACM1']);
  });

  it('carries a request to the meter and the reply back on the event stream', async () => {
    await browser.openEvents();
    assert.deepEqual(await browser.rpc('open-serial-port', { portPath: PORT_A, baudRate: 115200 }), { success: true });
    assert.deepEqual(await browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.id', 101) }), { success: true });
    await waitFor(() => browser.serialLines().length === 1);
    assert.equal(browser.named('serial-data')[0].data.portPath, PORT_A);
    assert.match(browser.serialLines()[0], /^proto=2 type=resp status=ok cmd=sys\.id req=101 uid=1A2B3C4D5E6F7A8B9C0D1E2F dname=forward\r\n$/);
  });

  it('keeps two browsers apart on the same meter', async () => {
    const other = await TestBrowser.signIn(s.origin, s.password);
    await browser.openEvents(); await other.openEvents();
    await browser.rpc('open-serial-port', { portPath: PORT_A }); await other.rpc('open-serial-port', { portPath: PORT_A });
    await Promise.all([
      browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.id', 7) }),
      other.rpc('write-serial', { portPath: PORT_A, data: frame('sys.fw', 7) }),
    ]);
    await waitFor(() => browser.serialLines().length === 1 && other.serialLines().length === 1);
    assert.match(browser.serialLines()[0], /cmd=sys\.id req=7 /);
    assert.match(other.serialLines()[0], /cmd=sys\.fw req=7 /);
    assert.equal(s.sim.serialManager.openCount.get(PORT_A), 1);

    assert.deepEqual(await browser.rpc('close-serial-port', { portPath: PORT_A }), { success: true });
    assert.equal(holds(s, browser), false);
    assert.ok(holds(s, other), 'still open for the other browser');
    other.closeEvents();
  });

  it('reports failures the way the desktop bridge does', async () => {
    assert.deepEqual(await browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.id', 1) }), { success: false, error: 'Serial port not open' });
    assert.deepEqual(await browser.rpc('open-serial-port', { portPath: '/dev/ttyS0' }), { success: false, error: 'Not a DWM meter port' });
    assert.deepEqual(await browser.rpc('open-serial-port'), { success: false, error: 'A serial port path is required' });
    assert.deepEqual(await browser.rpc('write-serial', null), { success: false, error: 'Serial port not open' });
    await assert.rejects(browser.rpc('get-file-stats', '/etc/passwd'), /Failed to get file stats/);
    assert.equal(await browser.rpc('get-app-version'), '0.0.0-test');
  });

  it('survives hostile arguments', async () => {
    await s.core.setHostPolling(false); // so anything that reaches a meter came from the browser
    s.meters[0].raw.length = 0;
    await browser.rpc('open-serial-port', { portPath: PORT_A });
    const hostile = [null, 42, 'str', [], [[]], { portPath: { toString: 1 } }, { portPath: PORT_A, data: { length: 3 } },
      { portPath: PORT_A, data: 12345 }, { portPath: ['a'], data: 'x' }, { __proto__: { portPath: PORT_A } }];
    for (const arg of hostile) {
      for (const channel of ['write-serial', 'open-serial-port', 'close-serial-port', 'sv-ws-load', 'sv-ws-save', 'sv-ws-delete',
        'sv-ws-rename', 'sv-ws-duplicate', 'sv-ws-export-data', 'sv-ws-import-data', 'sv-log-open', 'sv-log-row',
        'upload-firmware', 'polynomial-regression', 'get-file-stats']) {
        const response = await browser.post(`/api/rpc/${channel}`, { args: [arg] });
        assert.equal(response.status, 200, `${channel} ${JSON.stringify(arg)}`);
        assert.equal(typeof response.json.ok, 'boolean');
      }
    }
    assert.equal(s.meters[0].raw.length, 0, 'none of it reached a meter');
    assert.equal((await browser.get('/api/session')).status, 200, 'the server is still healthy');
  });

  it('refuses calls that do not come from its own pages', async () => {
    const body = { args: [] };
    assert.equal((await browser.post('/api/rpc/get-serial-ports', body, { 'X-Remote-Request': '' })).status, 403);
    assert.equal((await browser.post('/api/rpc/get-serial-ports', body, { Origin: 'http://evil.example.com' })).status, 403);
    assert.equal((await browser.post('/api/rpc/get-serial-ports', body, { Origin: `https://127.0.0.1:${s.port + 1}` })).status, 403);
    assert.equal((await browser.post('/api/rpc/get-serial-ports', body, { Origin: s.origin.replace('https:', 'http:') })).status, 403, 'a page loaded over plain http cannot drive the encrypted server');
    assert.equal((await browser.post('/api/rpc/get-serial-ports', body, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal((await browser.post('/api/logout', '', { Origin: 'http://evil.example.com' })).status, 403);
    assert.equal((await browser.get('/api/session')).status, 200, 'the forged sign-out did nothing');
    assert.equal((await browser.post('/api/rpc/get-serial-ports', body, { 'Content-Type': 'text/plain' })).status, 415);
    assert.equal((await browser.post('/api/rpc/get-serial-ports', body, { Origin: s.origin })).status, 200);
  });

  it('knows only the shared channels', async () => {
    for (const channel of ['network-update', 'network-set-password', 'network-get-state', 'network-sign-out-all',
      'select-hex-file', 'install-winusb-driver', 'install-update', 'download-update', 'check-for-updates', 'set-update-channel',
      'sv-save-file', 'sv-load-recent-file', 'sv-ws-set-folder', 'sv-log-set-dir', 'sv-ws-export-file', 'constructor', '__proto__',
      'toString', 'hasOwnProperty', 'nope', 'GET-SERIAL-PORTS', 'get-serial-ports/../network-update']) {
      const response = await browser.post(`/api/rpc/${channel}`, { args: [] });
      assert.equal(response.status, 404, channel);
    }
  });

  it('ties a tab to the session that created it', async () => {
    await browser.openEvents(); // an open tab; a tab that has gone away gives its id up
    await browser.rpc('get-serial-ports');
    const other = await TestBrowser.signIn(s.origin, s.password);
    other.clientId = browser.clientId;
    assert.equal((await other.post('/api/rpc/get-serial-ports', { args: [] })).status, 403);
    await assert.rejects(other.openEvents(), /HTTP 403/);
    for (const bad of ['', 'short', 'has space in it 12345', '../../../../etc/passwd', 'x'.repeat(100)]) {
      assert.equal((await browser.post('/api/rpc/get-serial-ports', { args: [] }, { 'X-Remote-Client': bad })).status, 400, bad);
    }
  });

  it('limits how many tabs can be connected', async () => {
    const tabs = [browser, browser.tab(), browser.tab(), browser.tab()];
    try {
      for (const tab of tabs) { await tab.openEvents(); await tab.rpc('get-serial-ports'); }
      const extra = browser.tab();
      const response = await extra.post('/api/rpc/get-serial-ports', { args: [] });
      assert.equal(response.status, 503);
      assert.match(response.json.error, /Too many browsers/);
      assert.equal(s.service.server.clients.size, 4);
      for (const tab of tabs) assert.ok(s.service.server.clients.get(`web:${tab.clientId}`).stream, 'a connected tab is never dropped');
    } finally {
      for (const tab of tabs) tab.closeEvents();
    }
  });

  it('gives a new tab the place of one that has gone away, longest gone first', async () => {
    const web = s.service.server;
    const stay = [browser, browser.tab()];
    const gone = [browser.tab(), browser.tab()];
    try {
      for (const tab of stay) { await tab.openEvents(); await tab.rpc('get-serial-ports'); }
      for (const tab of gone) { await tab.openEvents(); await tab.rpc('open-serial-port', { portPath: PORT_A }); }
      gone[1].closeEvents();                       // a page reloaded or closed: its place is held for a while
      await waitFor(() => !web.clients.get(`web:${gone[1].clientId}`).stream);
      gone[0].closeEvents();
      await waitFor(() => !web.clients.get(`web:${gone[0].clientId}`).stream);
      assert.equal(web.clients.size, 4);

      const first = browser.tab();
      assert.equal((await first.post('/api/rpc/get-serial-ports', { args: [] })).status, 200);
      assert.equal(web.clients.has(`web:${gone[1].clientId}`), false, 'the tab that left first went first');
      assert.equal(web.clients.has(`web:${gone[0].clientId}`), true);
      await first.openEvents();

      const second = browser.tab();
      assert.equal((await second.post('/api/rpc/get-serial-ports', { args: [] })).status, 200);
      assert.equal(web.clients.has(`web:${gone[0].clientId}`), false);
      await second.openEvents();
      await waitFor(() => gone.every((tab) => !holds(s, tab))); // and what the departed tabs held open was let go

      const third = browser.tab();                 // now every place belongs to a connected tab
      assert.equal((await third.post('/api/rpc/get-serial-ports', { args: [] })).status, 503);
      assert.equal(web.clients.size, 4);
      first.closeEvents(); second.closeEvents();
    } finally {
      for (const tab of [...stay, ...gone]) tab.closeEvents();
    }
  });

  it('limits the size of a request', async () => {
    const big = await browser.post('/api/rpc/write-serial', { args: [{ portPath: PORT_A, data: 'x'.repeat(300 * 1024) }] });
    assert.equal(big.status, 413);
    assert.equal((await browser.post('/api/rpc/get-serial-ports', '{"args":[')).status, 400);
    assert.equal((await browser.get('/api/session')).status, 200);
  });

  it('releases a tab\'s meters after it has been gone for a while', async () => {
    await browser.openEvents();
    await browser.rpc('open-serial-port', { portPath: PORT_A });
    assert.ok(holds(s, browser));
    browser.closeEvents();
    await sleep(40);
    assert.ok(holds(s, browser), 'a brief disconnect changes nothing');
    await waitFor(() => !holds(s, browser), 1000, 'port release');
    assert.equal(s.service.server.clients.size, 0);
  });

  it('keeps a tab\'s meters across a quick reconnect and replays what it missed', async () => {
    const first = await browser.openEvents();
    await browser.rpc('open-serial-port', { portPath: PORT_A });
    await browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.id', 1) });
    await waitFor(() => browser.serialLines().length === 1);
    const seen = browser.lastEventId;
    browser.closeEvents();

    await browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.fw', 2) }); // answered while disconnected
    await sleep(30);
    browser.events = [];
    const again = await browser.openEvents({ lastEventId: seen });
    assert.equal(again.data.epoch, first.data.epoch, 'the server still knows this tab');
    await waitFor(() => browser.serialLines().length === 1);
    assert.match(browser.serialLines()[0], /cmd=sys\.fw req=2 /);
    assert.ok(holds(s, browser));
    assert.equal(s.sim.serialManager.openCount.get(PORT_A), 1);
  });

  it('gives a forgotten tab a new epoch so the page can start clean', async () => {
    const first = await browser.openEvents();
    browser.closeEvents();
    await waitFor(() => s.service.server.clients.size === 0, 1000);
    const again = await browser.openEvents();
    assert.notEqual(again.data.epoch, first.data.epoch);
  });

  it('closes everything when a browser signs out', async () => {
    await browser.openEvents();
    await browser.rpc('open-serial-port', { portPath: PORT_A });
    await browser.post('/api/logout', '');
    await waitFor(() => !holds(s, browser), 1000, 'port release');
    await waitFor(() => browser.stream.closed, 1000, 'stream end');
    assert.equal(s.service.server.clients.size, 0);
  });

  it('accepts a firmware file chosen in the browser, and only a firmware file', async () => {
    const upload = (body, headers = {}, name = 'DWMV2_2_6.hex') => request(s.origin, `/api/upload/firmware?name=${encodeURIComponent(name)}`, {
      method: 'POST',
      headers: { Cookie: browser.cookie, 'Content-Type': 'application/octet-stream', 'X-Remote-Request': '1', 'X-Remote-Client': browser.clientId, ...headers },
      body,
    });
    const good = await upload(HEX, {}, '../../../home/x/.bashrc');
    assert.equal(good.status, 200);
    assert.equal(good.json.ok, true);
    const stored = good.json.result.filePath;
    assert.equal(path.dirname(stored), s.core.firmware.uploadsDir);
    assert.match(path.basename(stored), /^[0-9a-f]{12}-bashrc\.hex$/);
    assert.equal((await browser.rpc('get-file-stats', stored)).size, HEX.length);

    s.sim.dfu.devices = [{ serial: '2077' }];
    await browser.openEvents();
    const flashed = await browser.rpc('upload-firmware', { hexFilePath: stored, deviceInfo: { serial: '2077' } });
    assert.equal(flashed.success, true);
    assert.deepEqual(s.sim.dfu.uploads, [{ hexPath: fs.realpathSync(stored), serial: '2077' }]);
    await waitFor(() => browser.named('upload-progress').length === 3);
    assert.match(browser.named('upload-progress')[2].data, /100%/);

    const bad = await upload(Buffer.from('<script>alert(1)</script>'));
    assert.deepEqual([bad.status, bad.json.ok], [200, false]);
    assert.match(bad.json.error, /Not a valid firmware file/);
    assert.equal((await upload(HEX, { 'Content-Type': 'application/json' })).status, 415);
    assert.equal((await upload(HEX, { 'X-Remote-Request': '' })).status, 403);
    assert.equal((await upload(Buffer.alloc(5 * 1024 * 1024, 0x3a))).status, 413);
    assert.equal((await request(s.origin, '/api/upload/firmware', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Remote-Request': '1' }, body: HEX })).status, 401);
    assert.equal(fs.readdirSync(s.core.firmware.uploadsDir).length, 1);

    const elsewhere = path.join(s.homeDir, 'other.hex');
    fs.writeFileSync(elsewhere, HEX);
    assert.equal((await browser.rpc('upload-firmware', { hexFilePath: elsewhere, deviceInfo: {} })).error, 'Invalid firmware file path.');
  });

  it('answers a body that is too large cleanly, and hangs up on one that is absurd', async () => {
    const headers = { Cookie: browser.cookie, 'Content-Type': 'application/json', 'X-Remote-Request': '1', 'X-Remote-Client': browser.clientId };
    // Somewhat too large (a 256 KB limit): read to the end, then told so. No broken connection.
    for (let i = 0; i < 5; i++) {
      const response = await request(s.origin, '/api/rpc/get-app-version', { method: 'POST', headers, body: JSON.stringify({ args: ['x'.repeat(600 * 1024)] }) });
      assert.equal(response.status, 413);
      assert.equal(response.json.error, 'Request is too large');
    }
    // Declared as enormous: answered at once and the connection is closed, without reading it.
    const started = Date.now();
    const declared = await new Promise((resolve, reject) => {
      const socket = tls.connect({ port: s.port, host: '127.0.0.1', rejectUnauthorized: false });
      let out = '';
      socket.on('secureConnect', () => socket.write(`POST /api/rpc/get-app-version HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nCookie: ${browser.cookie}\r\nContent-Type: application/json\r\nX-Remote-Request: 1\r\nX-Remote-Client: ${browser.clientId}\r\nContent-Length: 10000000000\r\n\r\n{"args":["`));
      socket.on('data', (chunk) => { out += chunk; });
      socket.on('close', () => resolve(out));
      socket.on('error', reject);
    });
    assert.match(declared, /^HTTP\/1\.1 413 /);
    assert.match(declared, /Connection: close/i);
    assert.ok(Date.now() - started < 3000, 'closed by the server, not by a timeout');
    // Sent without a length and never ending: cut off once it passes the ceiling.
    const endless = await new Promise((resolve) => {
      const socket = tls.connect({ port: s.port, host: '127.0.0.1', rejectUnauthorized: false });
      let sent = 0;
      const block = Buffer.alloc(64 * 1024, 0x61).toString('latin1');
      socket.on('secureConnect', () => {
        socket.write(`POST /api/rpc/get-app-version HTTP/1.1\r\nHost: 127.0.0.1:${s.port}\r\nCookie: ${browser.cookie}\r\nContent-Type: application/json\r\nX-Remote-Request: 1\r\nX-Remote-Client: ${browser.clientId}\r\nTransfer-Encoding: chunked\r\n\r\n`);
        const pump = () => { if (socket.destroyed || sent > 64 * 1024 * 1024) return; sent += block.length; socket.write(`10000\r\n${block}\r\n`, () => setImmediate(pump)); };
        pump();
      });
      socket.on('close', () => resolve(sent));
      socket.on('error', () => {});
    });
    assert.ok(endless < 16 * 1024 * 1024, `stopped after ${endless} bytes`);
    assert.equal(await browser.rpc('get-app-version'), s.core.appVersion, 'and the server carries on');
  });

  it('stores workspaces and logs on the host, inside their folders', async () => {
    const saved = await browser.rpc('sv-ws-save', { name: 'Site', schematic: { n: 1 }, componentCount: 1 });
    assert.equal(saved.success, true);
    assert.equal((await browser.rpc('sv-ws-list')).workspaces[0].name, 'Site');
    const exported = await browser.rpc('sv-ws-export-data', { id: saved.id });
    assert.equal(JSON.parse(exported.content).schematic.n, 1);
    assert.equal((await browser.rpc('sv-ws-import-data', { content: exported.content })).success, true);
    assert.equal((await browser.rpc('sv-ws-load', { id: '../../data/network-access' })).success, false);
    assert.equal((await browser.rpc('sv-ws-export-data', { id: '../../data/network-access' })).success, false);
    await assert.rejects(browser.rpc('sv-ws-save', { id: '../escape', name: 'x', schematic: {} }), /Invalid workspace id/);

    // A log belongs to a tab that is connected: without its event stream the server gives
    // the tab up after clientGraceMs (120 ms here) and ends its log, which a slow runner
    // could reach between two of the calls below.
    await browser.openEvents();
    const log = await browser.rpc('sv-log-open', { header: 'h', filename: '../../../escape' });
    assert.equal(path.dirname(log.filePath), s.core.siteView.getLogsDir());
    assert.equal((await browser.rpc('sv-log-row', { row: '1,2' })).success, true);
    assert.equal((await browser.rpc('sv-log-close')).success, true);
    assert.equal(fs.readFileSync(log.filePath, 'utf8'), '\uFEFFh\r\n1,2\r\n');
    const strays = fs.readdirSync(s.tmp).filter((f) => !['data', 'home'].includes(f));
    assert.deepEqual(strays, []);
  });
});

describe('remote control permissions', () => {
  let s;
  let browser;
  beforeEach(async () => {
    s = await startSimServer({ serverOptions: FAST }); // nothing allowed: view only
    browser = await TestBrowser.signIn(s.origin, s.password);
    await browser.openEvents();
    await browser.rpc('open-serial-port', { portPath: PORT_A });
  });
  afterEach(async () => {
    browser.closeEvents();
    await s.stop();
  });

  it('is view only until the owner allows more', async () => {
    await s.core.setHostPolling(false); // so anything that reaches a meter came from the browser
    s.meters[0].frames.length = 0;
    assert.deepEqual((await browser.get('/api/session')).json.permissions, { meterSettings: false, meterRestart: false, firmware: false, files: false, sites: false, rawCommands: false });
    assert.deepEqual(browser.named('remote-ready')[0].data.permissions, { meterSettings: false, meterRestart: false, firmware: false, files: false, sites: false, rawCommands: false });

    assert.deepEqual(await browser.rpc('write-serial', { portPath: PORT_A, data: frame('pwr.snap', 1) }), { success: true });
    await waitFor(() => browser.serialLines().length === 1);

    for (const data of [frame('cfg.set', 2, 'key=range val=2'), frame('sys.nset', 3, 'name=x'), frame('sys.save', 4), frame('sys.rst', 5), frame('sys.dfu', 6), 'raw text\r\n']) {
      const result = await browser.rpc('write-serial', { portPath: PORT_A, data });
      assert.equal(result.success, false, data);
      assert.equal(result.notAllowed, true, data);
      assert.match(result.error, /turned off on the host/);
    }
    assert.deepEqual(s.meters[0].commands(), ['pwr.snap']);
    assert.equal(s.meters[0].cfg.range, '1');
  });

  it('refuses each protected channel, in the shape its caller expects', async () => {
    for (const channel of ['get-dfu-devices', 'upload-firmware', 'sv-ws-delete', 'sv-ws-rename', 'sv-ws-duplicate', 'sv-ws-import-data', 'sv-log-open', 'sv-log-row', 'sv-log-close']) {
      const result = await browser.rpc(channel, { id: 'x', content: '{}', header: 'h', row: 'r' });
      assert.equal(result.success, false, channel);
      assert.equal(result.notAllowed, true, channel);
    }
    for (const channel of ['sv-ws-save', 'download-latest-firmware']) {
      await assert.rejects(browser.rpc(channel, { name: 'x', schematic: {} }), (error) => error.notAllowed === true && /turned off on the host/.test(error.message), channel);
    }
    const upload = await request(s.origin, '/api/upload/firmware?name=a.hex', {
      method: 'POST', body: HEX,
      headers: { Cookie: browser.cookie, 'Content-Type': 'application/octet-stream', 'X-Remote-Request': '1', 'X-Remote-Client': browser.clientId },
    });
    assert.deepEqual([upload.json.ok, upload.json.notAllowed], [false, true]);
    assert.equal(s.core.firmware.uploadsDir, null);
    assert.equal(s.sim.dfu.uploads.length, 0);
    assert.deepEqual((await browser.rpc('sv-ws-list')).workspaces, []);
    assert.deepEqual(fs.readdirSync(s.core.siteView.getLogsDir()), []);

    // Reading stays available.
    for (const channel of ['get-serial-ports', 'sv-ws-list', 'sv-log-get-dir', 'get-app-version', 'check-winusb-driver']) {
      await browser.rpc(channel);
    }
  });

  it('applies a change the owner makes at once, and tells open browsers', async () => {
    const state = await s.service.update({ permissions: { meterSettings: true } });
    assert.equal(state.config.permissions.meterSettings, true);
    await waitFor(() => browser.named('remote-permissions').length === 1);
    assert.equal(browser.named('remote-permissions')[0].data.meterSettings, true);
    assert.equal(browser.named('remote-permissions')[0].data.firmware, false);

    assert.deepEqual(await browser.rpc('write-serial', { portPath: PORT_A, data: frame('cfg.set', 1, 'key=range val=2') }), { success: true });
    await waitFor(() => s.meters[0].cfg.range === '2');
    assert.equal((await browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.dfu', 2) })).notAllowed, true);

    await s.service.update({ permissions: { allowAll: true } });
    assert.equal((await browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.rst', 3) })).success, true);
    assert.equal((await browser.get('/api/session')).json.permissions.rawCommands, true);

    await s.service.update({ permissions: { allowAll: false } });
    assert.equal((await browser.rpc('write-serial', { portPath: PORT_A, data: frame('sys.rst', 4) })).notAllowed, true);
    assert.equal((await browser.rpc('write-serial', { portPath: PORT_A, data: frame('cfg.set', 5, 'key=range val=0') })).success, true, 'the single switch is still on');
    assert.equal(browser.named('remote-permissions').length, 3);
  });
});

describe('encryption', () => {
  let s;
  beforeEach(async () => { s = await startSimServer({ serverOptions: FAST }); });
  afterEach(async () => { await s.stop(); });

  it('is on by default, with a certificate this computer made for itself', async () => {
    assert.match(s.origin, /^https:/);
    const state = s.service.getState();
    assert.equal(state.config.encrypt, true);
    assert.equal(state.status.secure, true);
    assert.match(state.status.certificate.fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    assert.equal(state.status.certificate.generated, true);
    assert.ok(state.status.addresses.every((a) => a.url.startsWith('https://')));

    const presented = await new Promise((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port: s.port, rejectUnauthorized: false }, () => {
        const cert = socket.getPeerX509Certificate();
        resolve({ fingerprint: cert.fingerprint256, protocol: socket.getProtocol(), san: cert.subjectAltName });
        socket.end();
      });
      socket.on('error', reject);
    });
    assert.equal(presented.fingerprint, state.status.certificate.fingerprint256, 'Settings shows the fingerprint of the certificate actually served');
    assert.ok(['TLSv1.2', 'TLSv1.3'].includes(presented.protocol));
    assert.match(presented.san, /IP Address:127\.0\.0\.1/);
    assert.match(presented.san, /DNS:sim-host\.local/);
  });

  it('keeps the private key in the settings folder, owner-only, and nowhere in what it reports', async () => {
    const keyFile = path.join(s.dataDir, 'network-tls-key.pem');
    const key = fs.readFileSync(keyFile, 'utf8');
    assert.match(key, /BEGIN PRIVATE KEY/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
    const body = key.split('\n')[1];
    assert.equal(JSON.stringify(s.service.getState()).includes(body), false);
    assert.equal(s.logs.join('\n').includes(body), false);
    const config = fs.readFileSync(path.join(s.dataDir, 'network-access.json'), 'utf8');
    assert.equal(config.includes(body), false);
  });

  it('refuses old TLS versions', async () => {
    await assert.rejects(new Promise((resolve, reject) => {
      const socket = tls.connect({ host: '127.0.0.1', port: s.port, rejectUnauthorized: false, minVersion: 'TLSv1', maxVersion: 'TLSv1.1' }, resolve);
      socket.on('error', reject);
    }));
  });

  it('sends a browser that arrives over plain http to the https address', async () => {
    const plain = `http://127.0.0.1:${s.port}`;
    const page = await request(plain, '/login?next=1');
    assert.equal(page.status, 308);
    assert.equal(page.headers.location, `https://127.0.0.1:${s.port}/login?next=1`);
    assert.equal(page.text, '');
    const named = await request(plain, '/', { headers: { Host: `shack-pi.local:${s.port}` } });
    assert.equal(named.headers.location, `https://shack-pi.local:${s.port}/`);

    // Never redirects a request that carries data, or to a name that is not this machine.
    const post = await request(plain, '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: s.password }) });
    assert.equal(post.status, 400);
    assert.equal(post.headers.location, undefined);
    assert.equal(post.headers['set-cookie'], undefined);
    const evil = await request(plain, '/', { headers: { Host: 'evil.example.com' } });
    assert.equal(evil.status, 400);
    assert.equal(evil.headers.location, undefined);
    const slashes = await request(plain, '/', { rawPath: '//evil.example.com/x' });
    assert.equal(slashes.headers.location, `https://127.0.0.1:${s.port}/`);
  });

  it('serves nothing but the redirect over plain http', async () => {
    const browser = await TestBrowser.signIn(s.origin, s.password);
    const plain = `http://127.0.0.1:${s.port}`;
    for (const p of ['/api/session', '/', '/renderer.js', '/api/events?client=abcdefghijklmnop0123']) {
      const response = await request(plain, p, { headers: { Cookie: browser.cookie } });
      assert.equal(response.status, 308, p);
      assert.equal(response.text, '');
    }
  });

  it('uses a certificate the owner supplies instead', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-tls-'));
    try {
      try {
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=127.0.0.1',
          '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
      } catch (_) {
        t.skip('openssl is not available');
        return;
      }
      const own = s.service.getState().status.certificate.fingerprint256;
      const state = await s.service.update({ tlsCertPath: path.join(dir, 'cert.pem'), tlsKeyPath: path.join(dir, 'key.pem') });
      assert.equal(state.status.running, true);
      assert.equal(state.status.certificate.generated, false);
      assert.notEqual(state.status.certificate.fingerprint256, own);
      assert.equal(state.config.ownCertificate, true);
      await TestBrowser.signIn(s.origin, s.password);

      fs.writeFileSync(path.join(dir, 'key.pem'), 'not a key');
      const broken = await s.service.update({ port: s.port, tlsKeyPath: path.join(dir, 'key.pem'), tlsCertPath: path.join(dir, 'cert.pem'), bindAddress: '127.0.0.1 ' });
      assert.equal(broken.status.running, false);
      assert.match(broken.status.error, /certificate/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('with encryption turned off', () => {
  let s;
  before(async () => { s = await startSimServer({ serverOptions: FAST, config: { encrypt: false } }); });
  after(async () => { await s.stop(); });

  it('serves plain http, with a cookie a browser will actually send back', async () => {
    assert.match(s.origin, /^http:/);
    assert.equal(s.service.getState().status.certificate, null);
    assert.equal(fs.existsSync(path.join(s.dataDir, 'network-tls-key.pem')), false, 'no key is made when it is not needed');
    const response = await request(s.origin, '/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1', Origin: s.origin }, body: JSON.stringify({ password: s.password }),
    });
    assert.equal(response.status, 200);
    const cookie = response.headers['set-cookie'][0];
    assert.match(cookie, new RegExp(`^dwmcontrol_session_${s.port}=`));
    assert.doesNotMatch(cookie, /Secure/);
    const browser = new TestBrowser(s.origin, cookieFrom(response));
    assert.equal((await browser.get('/api/session')).json.secure, false);
    assert.equal((await browser.rpc('get-serial-ports')).ports.length, 2);
  });

  it('drops a TLS connection instead of guessing', async () => {
    await assert.rejects(request(`https://127.0.0.1:${s.port}`, '/login'));
  });
});

describe('slow and silent connections', () => {
  const limits = { loginFailDelayMs: 0, firstByteMs: 120, handshakeMs: 150, headersMs: 150, bodyMs: 150, keepAliveMs: 100 };
  const closedAfter = (socket) => new Promise((resolve) => {
    const started = Date.now();
    socket.on('error', () => {});
    socket.on('close', () => resolve(Date.now() - started));
  });

  for (const encrypt of [true, false]) {
    describe(encrypt ? 'encrypted' : 'plain', () => {
      let s;
      before(async () => { s = await startSimServer({ serverOptions: { limits }, config: { encrypt } }); });
      after(async () => { await s.stop(); });

      it('drops a connection that never says anything', async () => {
        const ms = await closedAfter(net.connect(s.port, '127.0.0.1'));
        assert.ok(ms >= 100 && ms < 1000, `closed after ${ms} ms`);
      });

      it('drops a connection that never finishes its request headers', async () => {
        const open = () => new Promise((resolve) => {
          if (!encrypt) {
            const socket = net.connect(s.port, '127.0.0.1', () => resolve(socket));
          } else {
            const socket = tls.connect({ host: '127.0.0.1', port: s.port, rejectUnauthorized: false }, () => resolve(socket));
          }
        });
        const socket = await open();
        socket.write('GET /login HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: ');
        const ms = await closedAfter(socket);
        assert.ok(ms >= 100 && ms < 1500, `closed after ${ms} ms`);
      });

      it('drops a request whose body never arrives', async () => {
        const result = await new Promise((resolve) => {
          const lib = encrypt ? require('node:https') : require('node:http');
          const req = lib.request({ host: '127.0.0.1', port: s.port, path: '/api/login', method: 'POST', rejectUnauthorized: false, agent: false,
            headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1', 'Content-Length': '50' } }, (res) => {
            res.resume();
            res.on('end', () => resolve(`status ${res.statusCode}`));
          });
          req.on('error', () => resolve('closed'));
          req.write('{"password":"');
        });
        assert.ok(['status 408', 'closed'].includes(result), result);
      });

      it('closes an idle connection, and still answers a normal request afterwards', async () => {
        const first = await request(s.origin, '/login');
        assert.equal(first.status, 200);
        await sleep(400);
        assert.equal(s.service.server.sockets.size, 0, 'no connections left open');
        assert.equal((await request(s.origin, '/login')).status, 200);
      });
    });
  }

  it('drops a TLS handshake that stalls', async () => {
    const s = await startSimServer({ serverOptions: { limits } });
    try {
      const socket = net.connect(s.port, '127.0.0.1', () => socket.write(Buffer.from([0x16, 0x03, 0x01, 0x02, 0x00, 0x01])));
      const ms = await closedAfter(socket);
      assert.ok(ms >= 100 && ms < 1500, `closed after ${ms} ms`);
    } finally {
      await s.stop();
    }
  });
});

describe('files are cached and compressed', () => {
  let s;
  let browser;
  before(async () => {
    s = await startSimServer({ serverOptions: FAST });
    browser = await TestBrowser.signIn(s.origin, s.password);
  });
  after(async () => { await s.stop(); });

  it('answers a repeat request with "not modified"', async () => {
    for (const p of ['/', '/renderer.js', '/styles.css', '/web/bridge.js', '/web/remote-client.js']) {
      const first = await browser.get(p);
      assert.equal(first.status, 200, p);
      assert.match(first.headers.etag, /^"[A-Za-z0-9_-]{22}"$/);
      assert.equal(first.headers['cache-control'], 'private, no-cache', 'kept by the browser, but checked every time');
      const again = await browser.get(p, { 'If-None-Match': first.headers.etag });
      assert.equal(again.status, 304, p);
      assert.equal(again.text, '');
      assert.equal((await browser.get(p, { 'If-None-Match': '"something-else"' })).status, 200);
    }
  });

  it('never answers "not modified" to someone who is not signed in', async () => {
    const { headers } = await browser.get('/renderer.js');
    const anonymous = await request(s.origin, '/renderer.js', { headers: { 'If-None-Match': headers.etag } });
    assert.equal(anonymous.status, 302);
  });

  it('compresses text for browsers that ask, and only then', async () => {
    const zlib = require('node:zlib');
    const raw = await new Promise((resolve, reject) => {
      require('node:https').get({ host: '127.0.0.1', port: s.port, path: '/renderer.js', rejectUnauthorized: false, agent: false,
        headers: { Cookie: browser.cookie, 'Accept-Encoding': 'gzip, deflate, br' } }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ headers: res.headers, body: Buffer.concat(chunks) }));
      }).on('error', reject);
    });
    assert.equal(raw.headers['content-encoding'], 'gzip');
    assert.equal(raw.headers.vary, 'Accept-Encoding');
    const original = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'));
    assert.deepEqual(zlib.gunzipSync(raw.body), original);
    assert.ok(raw.body.length < original.length / 2, `${raw.body.length} of ${original.length} bytes`);

    const plain = await browser.get('/renderer.js');
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.text, original.toString('utf8'));
    assert.equal((await browser.get('/assets/icon.png', { 'Accept-Encoding': 'gzip' })).headers['content-encoding'], undefined, 'images are already compressed');
    const api = await browser.get('/api/session', { 'Accept-Encoding': 'gzip' });
    assert.equal(api.headers['content-encoding'], undefined, 'API answers are never compressed');
    assert.equal(api.headers['cache-control'], 'no-store');
  });
});
