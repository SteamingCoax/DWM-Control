'use strict';
// lib/core/paired-hosts.js: the Meter Hosts this computer is paired with, pairing one, and
// where its password is kept. Run against the real network server on simulated meters,
// with a stand-in for the operating system's keychain.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startSimServer } = require('./helpers/sim-server');
const { PairedHosts, FILE } = require('../lib/core/paired-hosts');
const { CHANNELS } = require('../lib/core/app-core');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

// Seals reversibly and recognisably, and counts what it was asked.
function fakeKeychain({ available = true } = {}) {
  const chain = {
    available,
    sealedCount: 0,
    canKeep: () => chain.available,
    seal(text) { chain.sealedCount += 1; return Buffer.from(`sealed:${Buffer.from(text).toString('hex')}`); },
    open(buffer) {
      const text = Buffer.from(buffer).toString();
      if (!text.startsWith('sealed:')) throw new Error('not sealed by this keychain');
      return Buffer.from(text.slice(7), 'hex').toString();
    },
  };
  return chain;
}

describe('paired Meter Hosts', () => {
  let sim;
  let keyPin;
  let dataDir;
  const codeFor = (pin = keyPin, extra = '') => `dwmcontrol://pair?v=1&k=${pin}&p=${sim.port}&a=127.0.0.1&n=Shack%20PC${extra}`;
  const make = (options = {}) => new PairedHosts({ dataDir, secrets: fakeKeychain(), ...options });
  const stored = () => fs.readFileSync(path.join(dataDir, FILE), 'utf8');

  before(async () => {
    sim = await startSimServer();
    keyPin = sim.service.getState().status.certificate.keyPin;
  });
  after(() => sim.stop());
  beforeEach(() => { dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-paired-')); });

  it('pairs with a Meter Host that shows the code\'s key and accepts the password', async () => {
    const hosts = make();
    const answer = await hosts.pair(`  ${codeFor()}\n`, sim.password);
    assert.equal(answer.success, true, JSON.stringify(answer));
    assert.deepEqual(answer.host, { id: keyPin, name: 'Shack PC', port: sim.port, addresses: ['127.0.0.1'], addedAt: answer.host.addedAt, password: 'kept' });
    assert.equal(answer.again, false);
    assert.deepEqual(hosts.list().hosts, [answer.host]);
    assert.deepEqual(hosts.get(keyPin), { keyPin, port: sim.port, addresses: ['127.0.0.1'], name: 'Shack PC' });
    assert.equal(sim.service.server.sessions.sessions.size, 0, 'it signed out again: no session is left on the Meter Host');
  });

  it('writes an owner-only file that holds the password only as the keychain sealed it', async () => {
    const hosts = make();
    await hosts.pair(codeFor(), sim.password);
    const text = stored();
    assert.doesNotMatch(text, new RegExp(sim.password));
    const [entry] = JSON.parse(text).hosts;
    assert.equal(Buffer.from(entry.sealed, 'base64').toString(), `sealed:${Buffer.from(`${keyPin}\n${sim.password}`).toString('hex')}`);
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dataDir, FILE)).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(dataDir), [FILE], 'no temporary file left behind');

    // The next run opens it through the keychain.
    const next = make();
    assert.equal(next.list().hosts[0].password, 'kept');
    assert.equal(next.passwordFor(keyPin), sim.password);
  });

  it('answers a window with no password, whatever is asked', async () => {
    const hosts = make();
    const answers = [
      await hosts.pair(codeFor(), sim.password),
      hosts.list(),
      await hosts.setPassword(keyPin, sim.password),
      hosts.rename(keyPin, 'Tower'),
      await hosts.pair(codeFor(), 'wrong-password'),
    ];
    const text = JSON.stringify(answers);
    assert.doesNotMatch(text, new RegExp(`${sim.password}|wrong-password|sealed`));
    assert.equal(answers[3].host.name, 'Tower');
  });

  it('holds the password in memory only when there is no keychain', async () => {
    const hosts = make({ secrets: fakeKeychain({ available: false }) });
    const answer = await hosts.pair(codeFor(), sim.password);
    assert.equal(answer.host.password, 'session');
    assert.equal(hosts.list().canKeepPasswords, false);
    assert.equal(hosts.passwordFor(keyPin), sim.password);
    assert.equal(JSON.parse(stored()).hosts[0].sealed, null);
    assert.doesNotMatch(stored(), new RegExp(sim.password));

    const next = make({ secrets: null });
    assert.equal(next.list().hosts[0].password, 'none');
    assert.equal(next.passwordFor(keyPin), null);
  });

  it('asks again when the keychain no longer opens what it sealed', async () => {
    await make().pair(codeFor(), sim.password);
    const broken = fakeKeychain();
    broken.open = () => { throw new Error('keychain was reset'); };
    assert.equal(make({ secrets: broken }).passwordFor(keyPin), null);
  });

  it('gives a kept password to the Meter Host it was sealed for and to no other', async () => {
    await make().pair(codeFor(), sim.password);
    // Someone edits the file so that the entry names another key and another address.
    const file = JSON.parse(stored());
    file.hosts[0].keyPin = 'Z'.repeat(43);
    file.hosts[0].addresses = ['10.9.9.9'];
    fs.writeFileSync(path.join(dataDir, FILE), JSON.stringify(file));
    const hosts = make();
    assert.equal(hosts.list().hosts[0].id, 'Z'.repeat(43));
    assert.equal(hosts.passwordFor('Z'.repeat(43)), null);
    assert.equal(hosts.passwordFor(keyPin), null);
  });

  it('remembers nothing when the password is wrong', async () => {
    const hosts = make();
    const answer = await hosts.pair(codeFor(), 'not-the-password');
    assert.equal(answer.success, false);
    assert.equal(answer.code, 'WRONG_PASSWORD');
    assert.deepEqual(hosts.list().hosts, []);
    assert.equal(fs.existsSync(path.join(dataDir, FILE)), false);
    for (const empty of ['', null, undefined, 5, 'x'.repeat(2000)]) assert.equal((await hosts.pair(codeFor(), empty)).code, 'WRONG_PASSWORD');
  });

  it('remembers nothing, and sends nothing, when the computer there has another key', async () => {
    const hosts = make();
    const other = `${keyPin.slice(0, -1)}${keyPin.endsWith('A') ? 'B' : 'A'}`;
    const answer = await hosts.pair(codeFor(other), sim.password);
    assert.equal(answer.code, 'WRONG_KEY');
    assert.deepEqual(hosts.list().hosts, []);
    assert.equal(fs.existsSync(path.join(dataDir, FILE)), false);
  });

  it('says what is wrong with text that is not a pairing code', async () => {
    const hosts = make();
    assert.equal((await hosts.pair('hello', sim.password)).code, 'NOT_A_CODE');
    assert.equal((await hosts.pair(codeFor().replace('v=1', 'v=2'), sim.password)).code, 'NEWER_FORMAT');
    assert.equal((await hosts.pair(codeFor().replace(/&a=[^&]+/, ''), sim.password)).code, 'INCOMPLETE');
    assert.equal((await hosts.pair({ toString: () => codeFor() }, sim.password)).code, 'NOT_A_CODE');
  });

  it('says whose code it is before any password is asked for, and sends nothing', async () => {
    const hosts = make();
    const sessions = sim.service.server.sessions.sessions.size;
    assert.deepEqual(hosts.readCode(`  ${codeFor()}\n`), { success: true, id: keyPin, name: 'Shack PC', known: false });
    assert.equal(hosts.readCode('hello').code, 'NOT_A_CODE');
    assert.equal(hosts.readCode(codeFor().replace('v=1', 'v=2')).code, 'NEWER_FORMAT');
    assert.equal(hosts.readCode({ toString: () => codeFor() }).code, 'NOT_A_CODE');
    assert.equal(make({ ownKeyPin: () => keyPin }).readCode(codeFor()).code, 'SELF');
    assert.deepEqual(hosts.list().hosts, [], 'nothing is remembered');
    assert.equal(sim.service.server.sessions.sessions.size, sessions, 'and the Meter Host heard nothing');
    // Already paired: it says so, under the name the user knows it by.
    await hosts.pair(codeFor(), sim.password);
    hosts.rename(keyPin, 'Hilltop');
    assert.deepEqual(hosts.readCode(codeFor()), { success: true, id: keyPin, name: 'Hilltop', known: true });
    assert.ok(!JSON.stringify(hosts.readCode(codeFor())).includes(sim.password));
  });

  it('looks at an address without a code: the key and fingerprint it shows, and nothing sent or kept', async () => {
    const hosts = make();
    const sessions = sim.service.server.sessions.sessions.size;
    const certificate = sim.service.getState().status.certificate;
    const seen = await hosts.lookAtAddress(` https://127.0.0.1:${sim.port}/ `, 8380);
    assert.deepEqual(seen, {
      success: true, id: keyPin, fingerprint: certificate.fingerprint256, address: '127.0.0.1', port: sim.port,
      code: `dwmcontrol://pair?v=1&k=${keyPin}&p=${sim.port}&a=127.0.0.1`, name: null, known: false,
    });
    assert.equal((await hosts.lookAtAddress('127.0.0.1', sim.port)).id, keyPin, 'the port may come apart from the address');
    assert.deepEqual(hosts.list().hosts, [], 'nothing is remembered');
    assert.equal(sim.service.server.sessions.sessions.size, sessions, 'and the Meter Host heard no request');
    assert.equal((await make({ ownKeyPin: () => keyPin }).lookAtAddress('127.0.0.1', sim.port)).code, 'SELF');

    // What it gives is an ordinary pairing code: pairing with it accepts that key alone.
    const paired = await hosts.pair(seen.code, sim.password);
    assert.equal(paired.success, true);
    assert.equal(paired.host.id, keyPin);
    assert.equal(paired.host.name, 'sim-host', 'named as the Meter Host names itself');
    assert.equal((await hosts.lookAtAddress('127.0.0.1', sim.port)).known, true);
    const other = 'B'.repeat(43);
    assert.equal((await make().pair(seen.code.replace(keyPin, other), sim.password)).code, 'WRONG_KEY', 'a different key at that address gets no password');
  });

  it('refuses what is not an address, and says so when nothing answers there', async () => {
    const hosts = make();
    for (const bad of ['', '   ', 'two words', 'a b/c', 'x'.repeat(400), null, { toString: () => '127.0.0.1' }, '<b>']) {
      assert.equal((await hosts.lookAtAddress(bad, sim.port)).code, 'BAD_ADDRESS', String(bad).slice(0, 20));
    }
    for (const bad of [0, 70000, 'abc', '', null, 1.5]) assert.equal((await hosts.lookAtAddress('127.0.0.1', bad)).code, 'BAD_ADDRESS', String(bad));
    // A port nothing listens on, and a server that does not speak TLS.
    const net = require('node:net');
    const plain = net.createServer((socket) => { socket.on('error', () => {}); socket.resume(); socket.end('HTTP/1.1 200 OK\r\n\r\n'); });
    await new Promise((resolve) => plain.listen(0, '127.0.0.1', resolve));
    const closedPort = plain.address().port;
    const answer = await hosts.lookAtAddress('127.0.0.1', closedPort);
    await new Promise((resolve) => plain.close(resolve));
    assert.equal(answer.code, 'UNREACHABLE');
    assert.match(answer.error, /encryption on/);
    assert.equal((await hosts.lookAtAddress('127.0.0.1', closedPort)).code, 'UNREACHABLE');
  });

  it('does not pair this computer with itself', async () => {
    const hosts = make({ ownKeyPin: () => keyPin });
    assert.equal((await hosts.pair(codeFor(), sim.password)).code, 'SELF');
    assert.deepEqual(hosts.list().hosts, []);
  });

  it('pairing again keeps the name the user gave and takes the new addresses', async () => {
    const hosts = make();
    await hosts.pair(codeFor(), sim.password);
    hosts.rename(keyPin, 'Tower');
    const answer = await hosts.pair(codeFor(keyPin, '&a=localhost'), sim.password);
    assert.equal(answer.again, true);
    assert.equal(answer.host.name, 'Tower');
    assert.deepEqual(answer.host.addresses, ['127.0.0.1', 'localhost']);
    assert.equal(hosts.list().hosts.length, 1);
  });

  it('takes a new password only if it works', async () => {
    const hosts = make();
    await hosts.pair(codeFor(), sim.password);
    assert.equal((await hosts.setPassword(keyPin, 'not-the-password')).code, 'WRONG_PASSWORD');
    assert.equal(hosts.passwordFor(keyPin), sim.password);
    assert.equal((await hosts.setPassword('A'.repeat(43), sim.password)).code, 'NO_HOST');
    assert.equal((await hosts.setPassword(keyPin, sim.password)).success, true);
  });

  it('renames with a one-line name and forgets with the password', async () => {
    const hosts = make();
    await hosts.pair(codeFor(), sim.password);
    assert.equal(hosts.rename(keyPin, '  Shack\r\n<b>two</b>\u0000 ').host.name, 'Shack <b>two</b>');
    assert.equal(hosts.rename(keyPin, '   ').code, 'BAD_NAME');
    assert.equal(hosts.rename(keyPin, { name: 'x' }).code, 'BAD_NAME');
    assert.equal(hosts.rename('nope', 'x').code, 'NO_HOST');

    assert.equal(hosts.forget(keyPin).success, true);
    assert.equal(hosts.passwordFor(keyPin), null);
    assert.deepEqual(JSON.parse(stored()).hosts, []);
    assert.equal(hosts.forget(keyPin).code, 'NO_HOST');
    assert.equal(make().passwordFor(keyPin), null);
  });

  it('does one pairing at a time', async () => {
    const hosts = make();
    const [first, second] = await Promise.all([hosts.pair(codeFor(), sim.password), hosts.pair(codeFor(), sim.password)]);
    assert.equal(first.success, true);
    assert.equal(second.code, 'BUSY');
  });

  it('reads a damaged or tampered file without trusting it', () => {
    const good = { keyPin: 'B'.repeat(43), port: 8380, addresses: ['10.0.0.5'], name: 'Good', addedAt: 1, sealed: null };
    fs.writeFileSync(path.join(dataDir, FILE), JSON.stringify({ hosts: [
      good,
      { ...good },                                              // twice
      { ...good, keyPin: 'short' },
      { ...good, keyPin: 'C'.repeat(43), port: 0 },
      { ...good, keyPin: 'D'.repeat(43), addresses: ['evil.example/path', 'a b'] },
      { ...good, keyPin: 'E'.repeat(43), addresses: 'not a list' },
      { ...good, keyPin: 'F'.repeat(43), name: 'x\r\ny', sealed: '<script>', extra: { __proto__: { polluted: true } } },
      null, 7, 'text',
    ] }));
    const hosts = make();
    assert.deepEqual(hosts.list().hosts.map((h) => [h.id[0], h.name, h.password]), [['B', 'Good', 'none'], ['F', 'x y', 'none']]);
    assert.equal({}.polluted, undefined);

    fs.writeFileSync(path.join(dataDir, FILE), '{ not json');
    assert.deepEqual(make().list().hosts, []);
    fs.writeFileSync(path.join(dataDir, FILE), JSON.stringify({ hosts: Array.from({ length: 100 }, (_, i) => ({ ...good, keyPin: String(i).padStart(43, 'G') })) }));
    assert.equal(make().list().hosts.length, 32);
  });
});

describe('paired Meter Hosts stay on this computer', () => {
  const main = read('main.js');
  const channels = [...main.matchAll(/ipcMain\.handle\('(paired-hosts?-[a-z-]+)'/g)].map((m) => m[1]);

  it('are reachable from this window only: not from the core, a browser or a phone', () => {
    assert.deepEqual(channels.sort(), ['paired-host-add', 'paired-host-forget', 'paired-host-fw-devices', 'paired-host-fw-download', 'paired-host-fw-upload', 'paired-host-look-at', 'paired-host-raw-close', 'paired-host-raw-write', 'paired-host-read-code', 'paired-host-rename', 'paired-host-set-password', 'paired-host-set-site', 'paired-host-try-again', 'paired-hosts-list', 'paired-hosts-remove-site', 'paired-hosts-remove-site-item', 'paired-hosts-rename-site', 'paired-hosts-set-site-item', 'paired-hosts-set-site-schematic', 'paired-hosts-site-schematic', 'paired-hosts-sites', 'paired-hosts-subscribe']);
    for (const channel of channels) assert.equal(channel in CHANNELS, false, `${channel} is in the core`);
    for (const file of ['lib/web/client/bridge.js', 'lib/web/remote-app.js', 'lib/core/app-core.js', 'lib/web/headless.js']) {
      assert.doesNotMatch(read(file), /paired-?host/i, `${file} knows about paired Meter Hosts`);
    }
  });

  it('never hand a password back to the window', () => {
    assert.doesNotMatch(main, /ipcMain\.handle\('paired[^\n]*passwordFor/);
    assert.doesNotMatch(read('preload.js'), /passwordFor/);
    assert.doesNotMatch(read('lib/core/paired-hosts.js'), /console\.|require\('electron'\)/);
  });

  it('seal passwords with the operating system\'s keychain, and not with Linux\'s fixed-key fallback', () => {
    assert.match(main, /safeStorage\.isEncryptionAvailable\(\)/);
    assert.match(main, /getSelectedStorageBackend\(\) === 'basic_text'/);
    assert.match(main, /safeStorage\.encryptString/);
  });
});
