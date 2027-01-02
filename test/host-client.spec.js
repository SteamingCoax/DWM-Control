'use strict';
// lib/host-client: this computer as a client of another Meter Host, the way the phone app
// is one. Run against the real network server on simulated meters.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const tls = require('node:tls');
const util = require('node:util');
const { builtinModules } = require('node:module');
const { startSimServer } = require('./helpers/sim-server');
const { waitFor } = require('./helpers/web-client');
const { generateCertificate } = require('../lib/remote-access/tls-cert');
const { HostClient, HostClientError, signInToHost, connectPinned, parsePairingCode, PairingCodeError } = require('../lib/host-client');
const { EventStreamParser } = require('../lib/host-client/client');

const MODULE_DIR = path.join(__dirname, '..', 'lib', 'host-client');
const PIN = 'A'.repeat(43);
const code = (query) => `dwmcontrol://pair?${query}`;
const parse = (text) => parsePairingCode(text, { scheme: 'dwmcontrol', fallbackName: 'Meter Host' });
const rejectsWith = (promise, errorCode) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof HostClientError, `a HostClientError, not ${error && error.stack}`);
  assert.equal(error.code, errorCode);
  return true;
});

describe('the module stands alone', () => {
  it('requires nothing but Node itself and its own files', () => {
    const builtins = new Set(builtinModules);
    let checked = 0;
    for (const name of fs.readdirSync(MODULE_DIR).filter((f) => f.endsWith('.js'))) {
      const source = fs.readFileSync(path.join(MODULE_DIR, name), 'utf8');
      for (const match of source.matchAll(/require\(([^)]*)\)/g)) {
        const literal = /^'([^']+)'$/.exec(match[1].trim());
        assert.ok(literal, `${name}: require of something other than a fixed name`);
        checked += 1;
        if (literal[1].startsWith('./')) assert.ok(fs.existsSync(path.join(MODULE_DIR, `${literal[1]}.js`)), `${name} -> ${literal[1]}`);
        else assert.ok(literal[1].startsWith('node:') && builtins.has(literal[1].slice(5)), `${name} requires ${literal[1]}`);
      }
      assert.doesNotMatch(source, /electron/i, `${name} mentions Electron`);
      assert.doesNotMatch(source, /Math\.random\(/, `${name} uses a non-cryptographic random source`);
      assert.doesNotMatch(source, /writeFile|appendFile|createWriteStream|console\./, `${name} stores or prints something`);
    }
    assert.ok(checked >= 6);
  });

  it('turns the certificate authority check off in one place only, beside the key check', () => {
    const source = fs.readFileSync(path.join(MODULE_DIR, 'client.js'), 'utf8');
    assert.equal(source.match(/rejectUnauthorized/g).length, 1);
    assert.equal(source.match(/tlsConnect\(/g).length, 1, 'one place opens a connection: handshake()');
    assert.equal(source.match(/\bhandshake\(/g).length, 3, 'its definition, connectPinned() and lookAt(), and nothing else');
    // lookAt() hands out no connection: only connectPinned()'s is ever given to a request.
    const lookAt = source.slice(source.indexOf('function lookAt('), source.indexOf('// Step 3:'));
    assert.match(lookAt, /socket\.destroy\(\);/);
    assert.doesNotMatch(lookAt, /return socket|requestOn|\.write\(|\.end\(/);
    assert.equal(source.match(/\blookAt\b(?=\()/g).length, 1, 'nothing in the client calls lookAt()');
    assert.doesNotMatch(source, /require\('node:https'\)|NODE_TLS_REJECT_UNAUTHORIZED/);
  });
});

describe('reading a pairing code', () => {
  it('reads what a Meter Host shows', () => {
    const read = parse(` ${code(`v=1&k=${PIN}&p=8380&a=192.168.1.20&a=fe80%3A%3A1&a=shack.local&n=Shack%20PC`)}\n`);
    assert.deepEqual(read, { keyPin: PIN, port: 8380, addresses: ['192.168.1.20', 'fe80::1', 'shack.local'], name: 'Shack PC' });
  });

  it('says what is wrong with anything else', () => {
    const problem = (text, errorCode) => assert.throws(() => parse(text), (error) => error instanceof PairingCodeError && error.code === errorCode, text);
    problem('', 'NOT_A_CODE');
    problem('https://example.com/', 'NOT_A_CODE');
    problem(`other://pair?v=1&k=${PIN}&p=8380&a=10.0.0.1`, 'NOT_A_CODE');
    problem(code(`v=2&k=${PIN}&p=8380&a=10.0.0.1`), 'NEWER_FORMAT');
    problem(code(`k=${PIN}&p=8380&a=10.0.0.1`), 'INCOMPLETE');
    problem(code(`v=1&k=${PIN.slice(1)}&p=8380&a=10.0.0.1`), 'INCOMPLETE');
    problem(code(`v=1&k=${PIN}&p=0&a=10.0.0.1`), 'INCOMPLETE');
    problem(code(`v=1&k=${PIN}&p=70000&a=10.0.0.1`), 'INCOMPLETE');
    problem(code(`v=1&k=${PIN}&p=8380`), 'INCOMPLETE');
    problem(code(`v=1&k=${PIN}&p=8380&a=${'x'.repeat(3000)}`), 'NOT_A_CODE');
  });

  it('keeps only addresses that are addresses, and a name that is one line', () => {
    const read = parse(code(`v=1&k=${PIN}&p=8380&a=evil.example%2Fpath&a=user%40host&a=10.0.0.1%0d%0aX&a=10.0.0.2&a=10.0.0.2&n=a%0d%0ab%00c`));
    assert.deepEqual(read.addresses, ['10.0.0.2']);
    assert.equal(read.name, 'a b c');
    assert.equal(parse(code(`v=1&k=${PIN}&p=8380&a=10.0.0.2`)).name, 'Meter Host');
    assert.equal(parse(code(`v=1&k=${PIN}&p=8380&${Array.from({ length: 20 }, (_, i) => `a=10.0.0.${i}`).join('&')}`)).addresses.length, 8);
  });

  it('never carries or accepts a password', () => {
    const read = parse(code(`v=1&k=${PIN}&p=8380&a=10.0.0.2&password=hunter2&pw=hunter2`));
    assert.deepEqual(Object.keys(read).sort(), ['addresses', 'keyPin', 'name', 'port']);
  });
});

describe('the event stream', () => {
  it('reads events split anywhere, and skips comments and what is not JSON', () => {
    const parser = new EventStreamParser();
    const text = 'retry: 1500\n\n: ping\n\nid: 7\nevent: meters-event\ndata: {"type":"rate","rateMs":100}\n\nevent: x\ndata: not json\n\nid: 8\r\nevent: y\r\ndata: 1\r\n\r\n';
    const out = [];
    for (const piece of text.match(/[\s\S]{1,5}/g)) out.push(...parser.feed(piece));
    assert.deepEqual(out, [
      { id: 7, event: 'meters-event', data: { type: 'rate', rateMs: 100 } },
      { id: 8, event: 'y', data: 1 },
    ]);
  });

  it('gives up on an event that never ends', () => {
    const parser = new EventStreamParser(1000);
    assert.throws(() => { for (let i = 0; i < 50; i += 1) parser.feed('data: '.padEnd(100, 'x')); }, HostClientError);
    const lines = new EventStreamParser(1000);
    assert.throws(() => { for (let i = 0; i < 50; i += 1) lines.feed(`data: ${'x'.repeat(100)}\n`); }, HostClientError);
  });
});

describe('a Meter Host as seen from another computer', () => {
  let sim;
  let host;
  const clients = [];
  const client = (extra = {}) => {
    const made = new HostClient({ address: '127.0.0.1', port: sim.port, keyPin: host.keyPin, ...extra });
    clients.push(made);
    return made;
  };

  before(async () => {
    sim = await startSimServer({ permissions: { meterSettings: true } });
    const status = sim.service.getState().status;
    host = { keyPin: status.certificate.keyPin, port: sim.port, addresses: ['127.0.0.1'] };
    assert.match(host.keyPin, /^[A-Za-z0-9_-]{43}$/);
  });
  after(async () => {
    for (const c of clients) c.close();
    await sim.stop();
  });

  it('signs in, asks who it is talking to, calls a channel and follows events', async () => {
    const c = client();
    assert.equal(await c.signIn(sim.password), 1);
    assert.equal(c.signedIn, true);
    const session = await c.session();
    assert.equal(session.hostName, 'sim-host');
    assert.equal(session.permissions.meterSettings, true);
    assert.equal(session.permissions.firmware, false);

    const events = [];
    const stream = await c.openEvents({ onEvent: (event) => events.push(event) });
    await waitFor(() => events.some((e) => e.event === 'remote-ready'));
    const snapshot = await c.call('meters-subscribe', { historyMs: 1000 });
    assert.equal(snapshot.success, true);
    assert.equal(snapshot.meters.length, 2);
    await waitFor(() => events.some((e) => e.event === 'meters-event' && e.data.type === 'reading'));
    assert.ok(events.every((e) => Number.isInteger(e.id)));

    // A switch that is off answers, and says so.
    const refused = await c.call('meter-restart', { key: snapshot.meters[0].key });
    assert.equal(refused.notAllowed, true);

    let closedWith = 'not called';
    stream.close();
    const seen = events.length;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(events.length, seen, 'nothing arrives after close()');
    assert.equal(closedWith, 'not called');
    closedWith = null;
    await c.signOut();
    assert.equal(c.signedIn, false);
    await rejectsWith(c.call('meters-subscribe', {}), 'SIGNED_OUT');
  });

  it('never shows its session when printed', async () => {
    const c = client();
    await c.signIn(sim.password);
    const printed = `${util.inspect(c, { depth: 5, showHidden: true })} ${JSON.stringify(c)}`;
    assert.doesNotMatch(printed, /session_|__Host-|sim-password/);
  });

  it('says so when the Meter Host has ended the session, and when the stream is lost', async () => {
    const c = client();
    await c.signIn(sim.password);
    let closedWith = null;
    await c.openEvents({ onEvent: () => {}, onClose: (error) => { closedWith = error; } });
    sim.service.signOutAll();
    await waitFor(() => closedWith !== null);
    assert.equal(closedWith.code, 'UNREACHABLE');
    await rejectsWith(c.call('meters-subscribe', {}), 'SIGNED_OUT');
    assert.equal(c.signedIn, false);
    await rejectsWith(c.openEvents({ onEvent: () => {} }), 'SIGNED_OUT');
  });

  it('refuses a channel name that is not one, without connecting', async () => {
    const c = client();
    await c.signIn(sim.password);
    for (const name of ['../session', 'a/b', 'A', '', 'x?y', 'a b', 5]) await assert.rejects(c.call(name), TypeError);
  });

  it('tries the addresses together and signs in once, so a wrong password costs one attempt', async () => {
    const both = { ...host, addresses: ['127.0.0.1', 'localhost'] };
    // Five wrong attempts lock an address out. Four tries over two addresses stay under that
    // only if each try sends the password once.
    for (let i = 0; i < 4; i += 1) await rejectsWith(signInToHost(both, 'not-the-password'), 'WRONG_PASSWORD');
    const c = await signInToHost(both, sim.password);
    clients.push(c);
    assert.equal(c.signedIn, true);
    assert.equal((await c.session()).ok, true);
  });

  it('sends every request on a connection whose key it has checked, and on no other', async () => {
    const pinned = [];
    const c = client({ tlsConnect: (options) => { const socket = tls.connect(options); pinned.push(socket); return socket; } });
    await c.signIn(sim.password);
    await c.session();
    await c.call('meters-subscribe', {});
    const stream = await c.openEvents({ onEvent: () => {} });
    stream.close();
    assert.equal(pinned.length, 4, 'one connection per request');
    for (const socket of pinned) {
      assert.equal(socket.encrypted, true);
      assert.ok(socket.bytesWritten > 0, 'the request went out on it');
    }
    const source = fs.readFileSync(path.join(MODULE_DIR, 'client.js'), 'utf8');
    assert.doesNotMatch(source, /^\s*agent\s*:/m, 'an agent would open a connection of its own');
    assert.equal(source.match(/= http\.request\(/g).length, 1, 'requests are made in requestOn() only');
  });

  it('works with an older Meter Host only if it says an API number this client knows', async () => {
    await rejectsWith(client({ minimumApi: 99 }).signIn(sim.password), 'TOO_OLD');
  });

  it('stops when closed', async () => {
    const c = client();
    await c.signIn(sim.password);
    c.close();
    assert.equal(c.signedIn, false);
    await rejectsWith(c.signIn(sim.password), 'UNREACHABLE');
  });
});

describe('a computer that is not the paired one', () => {
  let impostor;
  let port;
  let heard;
  let handshakes;
  let real;

  before(async () => {
    real = generateCertificate({ dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
    const other = generateCertificate({ dnsNames: ['localhost'], ipAddresses: ['127.0.0.1'] });
    heard = [];
    handshakes = 0;
    // It holds another key, and would answer any sign-in with "welcome".
    impostor = tls.createServer({ cert: other.certPem, key: other.keyPem }, (socket) => {
      socket.on('data', (chunk) => {
        heard.push(chunk);
        socket.end('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nSet-Cookie: s=1\r\nConnection: close\r\n\r\n{"ok":true,"api":1}');
      });
      socket.on('error', () => {});
    });
    impostor.on('connection', () => { handshakes += 1; });
    await new Promise((resolve) => impostor.listen(0, '127.0.0.1', resolve));
    port = impostor.address().port;
  });
  after(() => new Promise((resolve) => impostor.close(resolve)));

  it('is refused before anything is sent to it: no request, no password', async () => {
    const c = new HostClient({ address: '127.0.0.1', port, keyPin: real.keyPin });
    await rejectsWith(c.signIn('the-real-password'), 'WRONG_KEY');
    await rejectsWith(signInToHost({ keyPin: real.keyPin, port, addresses: ['127.0.0.1', 'localhost'] }, 'the-real-password'), 'WRONG_KEY');
    await rejectsWith(connectPinned({ address: '127.0.0.1', port, keyPin: real.keyPin }), 'WRONG_KEY');
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(handshakes >= 3, 'it was reached');
    assert.equal(Buffer.concat(heard).length, 0, 'and heard nothing');
    assert.equal(c.signedIn, false);
  });

  it('is reported ahead of an address that does not answer', async () => {
    const dead = await new Promise((resolve) => {
      const probe = require('node:net').createServer().listen(0, '127.0.0.1', () => {
        const free = probe.address().port;
        probe.close(() => resolve(free));
      });
    });
    await rejectsWith(signInToHost({ keyPin: real.keyPin, port: dead, addresses: ['127.0.0.1'] }, 'pw', { connectTimeoutMs: 1500 }), 'UNREACHABLE');
  });

  it('is not talked to in plain text either', async () => {
    const seen = [];
    const plain = require('node:net').createServer((socket) => {
      socket.on('data', (chunk) => seen.push(chunk.toString('latin1')));
      socket.on('error', () => {});
    });
    await new Promise((resolve) => plain.listen(0, '127.0.0.1', resolve));
    const c = new HostClient({ address: '127.0.0.1', port: plain.address().port, keyPin: real.keyPin, connectTimeoutMs: 500, requestTimeoutMs: 500 });
    await rejectsWith(c.signIn('the-real-password'), 'UNREACHABLE');
    plain.close();
    assert.doesNotMatch(seen.join(''), /the-real-password|POST|login/);
  });
});

describe('what the other computer may make this one hold', () => {
  const { DEFAULTS } = require('../lib/host-client/client');

  it('an answer and an event are small unless the caller asks for more', () => {
    assert.ok(DEFAULTS.maxResponseBytes <= 256 * 1024);
    assert.ok(DEFAULTS.maxEventBytes <= 256 * 1024);
    assert.deepEqual(DEFAULTS.maxBytesFor, {});
  });
});

describe('an event stream that never ends an event', () => {
  it('is refused by its number of lines, whatever they hold', () => {
    const parser = new EventStreamParser(1e9, 100);
    assert.throws(() => { for (let i = 0; i < 200; i += 1) parser.feed('data:\n'); }, /too large/);
    const comments = new EventStreamParser(1e9, 100);
    assert.throws(() => { for (let i = 0; i < 200; i += 1) comments.feed('x\n'); }, /too large/);
  });

  it('counts empty values toward its size', () => {
    const parser = new EventStreamParser(50, 1e9);
    assert.throws(() => { for (let i = 0; i < 100; i += 1) parser.feed('data:\n'); }, /too large/);
  });

  it('is not searched from the start again for every small piece', () => {
    const parser = new EventStreamParser(8 * 1024 * 1024);
    parser.feed(`data: "${'x'.repeat(4 * 1024 * 1024)}`);
    const started = process.hrtime.bigint();
    for (let i = 0; i < 2000; i += 1) parser.feed('y');
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(ms < 500, `${ms} ms for 2000 one-letter pieces`);
    assert.deepEqual(parser.feed('"\n\n').map((e) => e.data.length), [4 * 1024 * 1024 + 2000]);
  });

  it('still reads ordinary events, and pings between them cost nothing', () => {
    const parser = new EventStreamParser(1000, 10);
    for (let i = 0; i < 500; i += 1) assert.deepEqual(parser.feed(': ping\n\n'), []);
    assert.deepEqual(parser.feed('id: 7\nevent: meters-event\ndata: {"a":1}\n\n'), [{ id: 7, event: 'meters-event', data: { a: 1 } }]);
  });
});
