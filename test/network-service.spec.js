'use strict';
// lib/remote-access config.js and service.js: saved settings and the server that follows them.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createConfigStore, DEFAULT_PORT } = require('../lib/remote-access/config');
const { RemoteAccessService } = require('../lib/remote-access');
const { createRemoteApp } = require('../lib/web/remote-app');
const { PERMISSIONS } = require('../lib/core/command-policy');
const { AppCore } = require('../lib/core/app-core');
const { SimMeter, makeSimDwmCore } = require('./helpers/sim-meter');
const { freePort, ROOT } = require('./helpers/sim-server');
const { request, TestBrowser } = require('./helpers/web-client');

// The settings store, for a given folder.
const storeFor = (dataDir) => createConfigStore({ dataDir, permissions: PERMISSIONS });
const normalizeConfig = (raw) => storeFor('/unused').normalize(raw);
const loadConfig = (dataDir) => storeFor(dataDir).load();
const saveConfig = (dataDir, config) => storeFor(dataDir).save(config);
const publicView = (config) => storeFor('/unused').publicView(config);
const configPath = (dataDir) => storeFor(dataDir).file;

let tmp;
let core;
let service;

function makeService(dataDir = path.join(tmp, 'data')) {
  return new RemoteAccessService({ app: createRemoteApp(core, { staticRoot: ROOT, version: '9.9.9' }), dataDir, hostName: 'sim-host', serverOptions: { limits: { loginFailDelayMs: 0 } } });
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-net-'));
  const sim = makeSimDwmCore([new SimMeter()]);
  core = new AppCore({ dwmCore: sim.core, serialManager: sim.serialManager, userDataDir: path.join(tmp, 'data'), documentsDir: path.join(tmp, 'docs'), homeDir: path.join(tmp, 'home') });
  service = makeService();
});
afterEach(async () => {
  await service.dispose();
  await core.dispose();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('config', () => {
  it('defaults to off, view only, private addresses only', () => {
    assert.deepEqual(normalizeConfig(null), {
      enabled: false, port: DEFAULT_PORT, bindAddress: '', password: null,
      permissions: { allowAll: false, meterSettings: false, meterRestart: false, firmware: false, files: false, sites: false, rawCommands: false },
      allowPublicAddresses: false, allowedHosts: [], encrypt: true, tlsCertPath: null, tlsKeyPath: null,
    });
    assert.equal(DEFAULT_PORT, 8380);
  });

  it('repairs bad values instead of trusting them', () => {
    const c = normalizeConfig({
      enabled: 'yes', port: 80, bindAddress: 5, password: { algo: 'plain', hash: 'hunter2' },
      permissions: { allowAll: 'true', firmware: 1 }, allowPublicAddresses: 'on',
      allowedHosts: ['Meters.Example.com', 'bad host', '*.ts.net', '', 7, 'http://x'], tlsCertPath: ' ',
    });
    assert.equal(c.enabled, false);
    assert.equal(c.port, DEFAULT_PORT);
    assert.equal(c.bindAddress, '');
    assert.equal(c.password, null);
    assert.equal(c.permissions.allowAll, false);
    assert.equal(c.permissions.firmware, false);
    assert.equal(c.allowPublicAddresses, false);
    assert.deepEqual(c.allowedHosts, ['meters.example.com', '*.ts.net']);
    assert.equal(c.tlsCertPath, null);
    for (const port of [0, 1023, 65536, -1, 'abc', null]) assert.equal(normalizeConfig({ port }).port, DEFAULT_PORT);
    assert.equal(normalizeConfig({ port: '9000' }).port, 9000);
  });

  it('saves owner-only and loads back; a damaged file means defaults', () => {
    const dir = path.join(tmp, 'cfg');
    saveConfig(dir, { enabled: true, port: 9001, permissions: { firmware: true } });
    const file = configPath(dir);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(dir).mode & 0o777, 0o700, 'a settings folder made here is the owner\'s alone');
    }
    assert.equal(loadConfig(dir).port, 9001);
    assert.equal(loadConfig(dir).permissions.firmware, true);
    assert.deepEqual(fs.readdirSync(dir), ['network-access.json'], 'no temporary file left behind');
    fs.writeFileSync(file, '{ not json');
    assert.deepEqual(loadConfig(dir), normalizeConfig(null));
    assert.deepEqual(loadConfig(path.join(tmp, 'missing')), normalizeConfig(null));
  });

  it('never shows the password hash', () => {
    const view = publicView({ password: { algo: 'scrypt', N: 16384, r: 8, p: 1, salt: 'c2FsdHNhbHQ=', hash: 'aGFzaGhhc2hoYXNoaGFzaA==' } });
    assert.equal(view.hasPassword, true);
    assert.equal(JSON.stringify(view).includes('aGFzaG'), false);
    assert.equal('password' in view, false);
  });
});

describe('RemoteAccessService', () => {
  it('starts off and stays off until a password is set and it is turned on', async () => {
    await service.init();
    let state = service.getState();
    assert.equal(state.remote, false);
    assert.equal(state.status.running, false);
    assert.equal(state.config.enabled, false);
    assert.equal(state.config.hasPassword, false);
    assert.deepEqual(state.status.addresses, []);

    state = await service.update({ enabled: true });
    assert.match(state.error, /Set a password/);
    assert.equal(state.config.enabled, false);
    assert.equal(state.status.running, false);

    state = await service.setPassword('short');
    assert.match(state.error, /at least 8/);
    assert.equal(state.config.hasPassword, false);

    state = await service.setPassword('long enough pw');
    assert.equal(state.error, undefined);
    assert.equal(state.config.hasPassword, true);
    assert.equal(state.status.running, false, 'a password alone does not turn it on');
  });

  it('serves on the chosen port, restarts on a port change and stops when turned off', async () => {
    const [p1, p2] = [await freePort(), await freePort()];
    await service.setPassword('long enough pw');
    let state = await service.update({ port: p1, bindAddress: '127.0.0.1', enabled: true });
    assert.equal(state.status.running, true);
    assert.equal(state.status.port, p1);
    assert.equal(state.status.error, null);
    assert.ok(state.status.addresses.some((a) => a.url === `https://sim-host.local:${p1}`));
    assert.equal((await request(`https://127.0.0.1:${p1}`, '/login')).status, 200);

    const browser = await TestBrowser.signIn(`https://127.0.0.1:${p1}`, 'long enough pw');
    assert.equal(service.getState().status.sessions, 1);

    state = await service.update({ port: p2 });
    assert.equal(state.status.port, p2);
    await assert.rejects(request(`https://127.0.0.1:${p1}`, '/login'), /ECONNREFUSED/);
    assert.equal((await request(`https://127.0.0.1:${p2}`, '/login')).status, 200);
    assert.equal(service.getState().status.sessions, 0, 'a restart signs browsers out');
    assert.ok(browser);

    state = await service.update({ enabled: false });
    assert.equal(state.status.running, false);
    await assert.rejects(request(`http://127.0.0.1:${p2}`, '/login'), /ECONNREFUSED/);
  });

  it('remembers its settings, and comes back on by itself', async () => {
    const port = await freePort();
    await service.setPassword('long enough pw');
    await service.update({ port, bindAddress: '127.0.0.1', enabled: true, permissions: { firmware: true } });
    await service.dispose();

    service = makeService();
    assert.equal(service.getState().status.running, false);
    await service.init();
    const state = service.getState();
    assert.equal(state.status.running, true);
    assert.equal(state.config.permissions.firmware, true);
    await TestBrowser.signIn(`https://127.0.0.1:${port}`, 'long enough pw');
    const saved = fs.readFileSync(configPath(path.join(tmp, 'data')), 'utf8');
    assert.equal(saved.includes('long enough pw'), false, 'the password itself is never stored');
  });

  it('keeps the same certificate across restarts, and makes none while encryption is off', async () => {
    const port = await freePort();
    await service.setPassword('long enough pw');
    let state = await service.update({ port, bindAddress: '127.0.0.1', enabled: true });
    const first = state.status.certificate.fingerprint256;
    assert.match(first, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    await service.dispose();
    service = makeService();
    await service.init();
    assert.equal(service.getState().status.certificate.fingerprint256, first, 'a browser that trusted it once is not asked again');

    // The pairing code for the phone app: where this computer is and its key's fingerprint.
    const pairing = service.getState().status.pairing;
    const url = new URL(pairing.code);
    assert.equal(url.protocol, 'dwmcontrol:');
    assert.equal(url.host, 'pair');
    assert.equal(url.searchParams.get('v'), '1');
    assert.equal(url.searchParams.get('k'), service.getState().status.certificate.keyPin);
    assert.match(url.searchParams.get('k'), /^[A-Za-z0-9_-]{43}$/);
    assert.equal(url.searchParams.get('p'), String(port));
    assert.ok(url.searchParams.getAll('a').length >= 1);
    assert.ok(url.searchParams.get('n'));
    // Not the two-letter end of it: a key's fingerprint is 43 random characters and holds "pw" about one time in a hundred.
    assert.doesNotMatch(pairing.code, /long|enough/, 'never the password');
    assert.equal(pairing.qr.rows.length, pairing.qr.size);
    assert.equal(service.getState().status.pairing, pairing, 'drawn once, not at every look');

    state = await service.update({ encrypt: false });
    assert.equal(state.status.running, true);
    assert.equal(state.status.secure, false);
    assert.equal(state.status.certificate, null);
    assert.equal(state.status.pairing, null, 'no pairing without encryption: there is no key to recognise the computer by');
    assert.ok(state.status.addresses.every((a) => a.url.startsWith('http://')));
    assert.equal((await request(`http://127.0.0.1:${port}`, '/login')).status, 200);
    state = await service.update({ encrypt: true });
    assert.equal(state.status.certificate.fingerprint256, first);
    assert.equal((await request(`http://127.0.0.1:${port}`, '/login')).status, 308);
  });

  it('carries no server until it is turned on', async () => {
    const loaded = () => Object.keys(require.cache).some((file) => /lib[\\/]remote-access[\\/](server|tls-cert)\.js$/.test(file));
    for (const file of Object.keys(require.cache)) if (/lib[\\/]remote-access[\\/](server|tls-cert)\.js$/.test(file)) delete require.cache[file];
    await service.init();
    await service.setPassword('long enough pw');
    await service.update({ permissions: { firmware: true } });
    assert.equal(loaded(), false, 'the server code is not even loaded while network access is off');
    assert.equal(service.server, null);
    await service.update({ port: await freePort(), bindAddress: '127.0.0.1', enabled: true });
    assert.equal(loaded(), true);
  });

  it('explains a port that is taken, and recovers when another is chosen', async () => {
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const taken = blocker.address().port;
    try {
      await service.setPassword('long enough pw');
      let state = await service.update({ port: taken, bindAddress: '127.0.0.1', enabled: true });
      assert.equal(state.status.running, false);
      assert.match(state.status.error, new RegExp(`Port ${taken} is already in use`));
      state = await service.update({ port: await freePort() });
      assert.equal(state.status.running, true);
      assert.equal(state.status.error, null);
    } finally {
      await new Promise((r) => blocker.close(r));
    }
  });

  it('rejects ports it should not use', async () => {
    for (const port of [80, 0, 70000, 'x']) {
      const state = await service.update({ port });
      assert.match(state.error, /1024 to 65535/, String(port));
    }
    assert.equal(service.getState().config.port, DEFAULT_PORT);
  });

  it('merges permission changes one switch at a time', async () => {
    await service.update({ permissions: { meterSettings: true } });
    await service.update({ permissions: { firmware: true } });
    assert.deepEqual(service.getState().config.permissions, { allowAll: false, meterSettings: true, meterRestart: false, firmware: true, files: false, sites: false, rawCommands: false });
    await service.update({ permissions: { allowAll: true } });
    await service.update({ permissions: { allowAll: false, meterSettings: false } });
    assert.deepEqual(service.getState().config.permissions, { allowAll: false, meterSettings: false, meterRestart: false, firmware: true, files: false, sites: false, rawCommands: false });
    assert.equal(loadConfig(path.join(tmp, 'data')).permissions.firmware, true);
  });

  it('applies changes in order when they arrive together', async () => {
    const port = await freePort();
    await service.setPassword('long enough pw');
    const results = await Promise.all([
      service.update({ port, bindAddress: '127.0.0.1', enabled: true }),
      service.update({ enabled: false }),
      service.update({ enabled: true }),
      service.update({ enabled: false }),
    ]);
    assert.deepEqual(results.map((r) => r.status.running), [true, false, true, false]);
    await assert.rejects(request(`http://127.0.0.1:${port}`, '/login'), /ECONNREFUSED/);
  });
});
