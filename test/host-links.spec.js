'use strict';
// lib/core/host-links.js: this computer connected to the Meter Hosts it is paired with.
// Run against the real network server on simulated meters, and against a stand-in Meter
// Host that lies.
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startSimServer } = require('./helpers/sim-server');
const { waitFor } = require('./helpers/web-client');
const { PairedHosts } = require('../lib/core/paired-hosts');
const { HostLinks, REQUESTS } = require('../lib/core/host-links');
const data = require('../lib/core/host-data');

const root = path.join(__dirname, '..');
const keychain = { canKeep: () => true, seal: (text) => Buffer.from(text), open: (sealed) => Buffer.from(sealed).toString() };
const FAST = { retryMs: [50], wrongKeyRetryMs: 50, readyTimeoutMs: 3000 };

describe('links to paired Meter Hosts', () => {
  let sim;
  let keyPin;
  let paired;
  let links;
  let events;
  const code = () => `dwmcontrol://pair?v=1&k=${keyPin}&p=${sim.port}&a=127.0.0.1&n=Shack`;
  const host = () => links.snapshot().hosts.find((h) => h.id === keyPin);
  const state = () => (host() || {}).state;
  const begin = (options = {}) => {
    links = new HostLinks({ paired, ...FAST, ...options });
    events = [];
    links.on('event', (payload) => events.push(payload));
    links.start();
    return links;
  };

  beforeEach(async () => {
    sim = await startSimServer({ permissions: { meterSettings: true } });
    keyPin = sim.service.getState().status.certificate.keyPin;
    paired = new PairedHosts({ dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-links-')), secrets: keychain });
    assert.equal((await paired.pair(code(), sim.password)).success, true);
  });
  afterEach(async () => {
    if (links) links.stop();
    links = null;
    await sim.stop();
  });

  it('connects, and shows the Meter Host\'s Meters under this computer\'s names for them', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    const seen = host();
    assert.equal(seen.name, 'Shack');
    assert.equal(seen.permissions.meterSettings, true);
    assert.equal(seen.permissions.firmware, false);
    assert.equal(seen.meters.length, 2);
    for (const meter of seen.meters) {
      assert.deepEqual(data.split(meter.key), { hostId: keyPin, key: meter.hostKey });
      assert.equal(meter.portPath, null);
      assert.ok(Array.isArray(seen.history[meter.key]));
    }
    const first = events.find((e) => e.type === 'meters');
    assert.equal(first.host, keyPin);
    assert.equal(first.meters.length, 2);
    await waitFor(() => events.some((e) => e.type === 'reading'));
    const reading = events.find((e) => e.type === 'reading');
    assert.ok(data.split(reading.key));
    assert.equal(typeof reading.reading.avg, 'number');
    await waitFor(() => Object.values(host().history).every((kept) => kept.length > 0));
  });

  it('carries a request to the Meter Host, and brings the answer back checked', async () => {
    begin();
    await waitFor(() => state() === 'connected' && host().meters.every((m) => m.state === 'connected'));
    const [meter] = host().meters;
    assert.equal(links.handles('meter-rename', { key: meter.key }), true);
    assert.equal(links.handles('meter-rename', { key: meter.hostKey }), false, 'a plain key is this computer\'s own');
    assert.equal(links.handles('meter-enter-dfu', { key: meter.key }), false);

    const renamed = await links.request('meter-rename', { key: meter.key, name: 'tower_fwd', extra: 'dropped' });
    assert.equal(renamed.success, true, JSON.stringify(renamed));
    assert.equal(renamed.meter.key, meter.key);
    assert.equal(renamed.meter.name, 'tower_fwd');
    assert.equal(sim.core.meters.get(meter.hostKey).name, 'tower_fwd');

    // A switch that is off on the Meter Host is still off from here.
    const refused = await links.request('meter-restart', { key: meter.key });
    assert.equal(refused.success, false);
    assert.equal(refused.notAllowed, true);
  });

  it('sends on only the requests of the first version, rebuilt from checked fields', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    const [meter] = host().meters;
    assert.deepEqual(Object.keys(REQUESTS).sort(), ['meter-connect', 'meter-disconnect', 'meter-identify', 'meter-refresh', 'meter-rename', 'meter-restart', 'meter-save', 'meter-set-config']);
    for (const channel of ['meter-enter-dfu', 'write-serial', 'upload-firmware', 'meters-set-rate', 'sv-ws-save', 'sites-put', '__proto__', 'constructor']) {
      assert.equal((await links.request(channel, { key: meter.key })).code, 'BAD_REQUEST', channel);
    }
    assert.equal((await links.request('meter-set-config', { key: meter.key, name: 'evil', value: 1 })).code, 'BAD_REQUEST');
    assert.equal((await links.request('meter-set-config', { key: meter.key, name: 'bright', value: { toString: () => '1' } })).code, 'BAD_REQUEST');
    assert.equal((await links.request('meter-set-config', { key: meter.key, name: 'bright', value: 3, element: 99 })).code, 'BAD_REQUEST');
    assert.equal((await links.request('meter-rename', { key: meter.key, name: 5 })).code, 'BAD_REQUEST');
    assert.equal((await links.request('meter-refresh', { key: 'usbmodem:ABC' })).code, 'BAD_REQUEST');
    assert.equal((await links.request('meter-refresh', { key: data.qualify('Z'.repeat(43), 'k') })).code, 'NO_HOST');
    assert.equal((await links.request('meter-refresh', null)).code, 'BAD_REQUEST');
  });

  it('connects again by itself when the Meter Host ends the session', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    events.length = 0;
    sim.service.signOutAll();
    await waitFor(() => events.some((e) => e.type === 'host' && e.host.state === 'unreachable'));
    assert.equal(host().meters.length, 2, 'the Meters stay listed while it is away');
    await waitFor(() => state() === 'connected');
    assert.ok(events.some((e) => e.type === 'meters'), 'with a fresh picture');
  });

  it('stops and asks for the password when the Meter Host has changed it, and forgets the old one', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    await sim.service.setPassword('a-new-long-password');
    await waitFor(() => state() === 'needs-password');
    assert.equal(paired.passwordFor(keyPin), null);
    assert.equal(paired.list().hosts[0].password, 'none');
    const attemptsBefore = events.filter((e) => e.type === 'host' && e.host.state === 'connecting').length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(events.filter((e) => e.type === 'host' && e.host.state === 'connecting').length, attemptsBefore, 'it does not keep trying a wrong password');

    assert.equal((await paired.setPassword(keyPin, 'a-new-long-password')).success, true);
    links.sync({ retry: keyPin });
    await waitFor(() => state() === 'connected');
  });

  it('lets go of a Meter Host that is forgotten, and takes up one that is paired', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    paired.forget(keyPin);
    links.sync();
    assert.deepEqual(links.snapshot().hosts, []);
    assert.deepEqual(events[events.length - 1], { type: 'hosts', hosts: [] });
    assert.equal((await links.request('meter-refresh', { key: data.qualify(keyPin, 'k') })).code, 'NO_HOST');

    assert.equal((await paired.pair(code(), sim.password)).success, true);
    links.sync();
    await waitFor(() => state() === 'connected');
  });

  it('says nothing more after it is stopped', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    links.stop();
    const count = events.length;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(events.length, count);
    links = null;
  });
});

describe('a Meter Host that cannot be trusted with the window', () => {
  const HOST = 'K'.repeat(43);
  let links;
  after(() => { if (links) links.stop(); });

  // A stand-in for lib/host-client whose Meter Host says whatever the test makes it say.
  function lyingHost(script) {
    const calls = [];
    const paired = {
      list: () => ({ hosts: [{ id: HOST, name: 'Liar' }] }),
      get: () => ({ keyPin: HOST, port: 1, addresses: ['10.0.0.1'], name: 'Liar' }),
      passwordFor: () => 'pw',
      passwordRefused: () => { calls.push('refused'); },
    };
    const hostClient = {
      signInToHost: async () => {
        if (script.signIn) throw Object.assign(new Error('x'), script.signIn);
        return {
          close() {},
          openEvents: async ({ onEvent }) => {
            script.say = (event, payload) => onEvent({ id: 1, event, data: payload });
            setImmediate(() => onEvent({ id: 1, event: 'remote-ready', data: { epoch: 'e1', permissions: { meterSettings: true, admin: true } } }));
            return { close() {} };
          },
          call: async (channel, arg) => { calls.push([channel, arg]); return script.answer(channel, arg); },
        };
      },
    };
    links = new HostLinks({ paired, hostClient, ...FAST });
    const events = [];
    links.on('event', (payload) => events.push(payload));
    links.start();
    return { events, calls };
  }

  it('cannot put anything but checked Meters and readings in front of the window', async () => {
    const hostile = { key: 'port:x', name: '<img src=x onerror=1>\r\n', state: 'pwned', portPath: '/etc/passwd', html: '<script>', reading: { t: 1, inst: 1, avg: 1, peak: 1, max: 1, min: 1, dev: 1, evil: '<b>' } };
    const script = { answer: () => ({ success: true, enabled: true, rateMs: 100, meters: [hostile, ...Array.from({ length: 300 }, (_, i) => ({ key: `port:${i}` }))], history: { 'port:x': [{ t: 1, inst: 1, avg: 1, peak: 1, max: 1, min: 1, dev: 1 }, 'junk'] }, sites: ['x'] }) };
    const { events } = lyingHost(script);
    await waitFor(() => events.some((e) => e.type === 'meters'));
    const first = events.find((e) => e.type === 'meters');
    assert.equal(first.meters.length, data.LIMITS.meters);
    assert.equal(first.meters[0].state, 'available');
    assert.equal(first.meters[0].portPath, null);
    assert.equal('html' in first.meters[0], false);
    assert.equal('evil' in first.meters[0].reading, false);
    assert.doesNotMatch(first.meters[0].name, /[\r\n]/);
    assert.equal(first.history[data.qualify(HOST, 'port:x')].length, 1);
    assert.deepEqual(links.snapshot().hosts[0].permissions, { meterSettings: true, meterRestart: false, firmware: false, files: false, rawCommands: false, sites: false });

    events.length = 0;
    script.say('meters-event', { type: 'reading', key: 'port:never-listed', reading: hostile.reading });
    script.say('meters-event', { type: 'sites', sites: ['<script>'] });
    script.say('meters-event', 'text');
    script.say('some-other-event', { type: 'reading', key: 'port:x', reading: hostile.reading });
    script.say('meters-event', { type: 'meter', meter: { key: 'port:one-too-many' } });
    assert.deepEqual(events, [], 'none of those reach the window');
    script.say('meters-event', { type: 'reading', key: 'port:x', reading: { ...hostile.reading, t: 5 } });
    assert.deepEqual(events, [{ type: 'reading', host: HOST, key: data.qualify(HOST, 'port:x'), reading: { t: 5, inst: 1, avg: 1, peak: 1, max: 1, min: 1, dev: 1, pvolt: null, svolt: null } }]);
    links.stop();
  });

  it('cannot flood the window with readings', async () => {
    const script = { answer: () => ({ success: true, enabled: true, rateMs: 10, meters: [{ key: 'port:x' }, { key: 'port:y' }], history: {} }) };
    const { events } = lyingHost(script);
    await waitFor(() => events.some((e) => e.type === 'meters'));
    const started = Date.now();
    events.length = 0;
    for (let i = 0; i < 1500; i += 1) script.say('meters-event', { type: 'reading', key: 'port:x', reading: { t: i, inst: 1, avg: 1, peak: 1, max: 1, min: 1, dev: 1 } });
    script.say('meters-event', { type: 'reading', key: 'port:y', reading: { t: 1, inst: 1, avg: 1, peak: 1, max: 1, min: 1, dev: 1 } });
    const seconds = Math.floor(Date.now() / 1000) - Math.floor(started / 1000) + 1;
    const forX = events.filter((e) => e.type === 'reading' && e.key.endsWith('port:x')).length;
    assert.ok(forX <= 250 * seconds, `${forX} readings passed on`);
    assert.ok(forX >= 250);
    assert.equal(events.filter((e) => e.key && e.key.endsWith('port:y')).length, 1, 'another meter is not held back by it');
    links.stop();
  });

  const quiet = { t: 1, inst: 1, avg: 1, peak: 1, max: 1, min: 1, dev: 1 };

  it('is let go of when it sends more than any Meter Host would, and waited for longer each time', async () => {
    let subscribes = 0;
    const script = { answer: () => { subscribes += 1; return { success: true, meters: [{ key: 'port:x' }], history: {} }; } };
    const { events } = lyingHost(script);
    await waitFor(() => events.some((e) => e.type === 'meters'));
    const said = script.say;
    for (let i = 0; i < 9000; i += 1) said('meters-event', { type: 'reading', key: 'port:x', reading: quiet });
    assert.ok(events.some((e) => e.type === 'host' && e.host.state === 'unreachable'));
    const count = events.length;
    for (let i = 0; i < 100; i += 1) said('meters-event', { type: 'reading', key: 'port:x', reading: quiet });
    assert.equal(events.length, count, 'what still arrives from the old connection is not listened to');
    assert.equal(links.links.get(HOST).attempt, 1, 'a link that did not stay up does not start its waits afresh');
    links.stop();
  });

  it('is asked for the whole picture once at a time, however often it says it has forgotten this viewer', async () => {
    let asked = 0;
    let release;
    const script = { answer: (channel) => {
      if (channel !== 'meters-subscribe') return { success: true, sites: [] };
      asked += 1;
      return asked === 1 ? { success: true, meters: [], history: {} } : new Promise((r) => { release = () => r({ success: true, meters: [], history: {} }); });
    } };
    const { events } = lyingHost(script);
    await waitFor(() => events.some((e) => e.type === 'meters'));
    for (let i = 0; i < 90; i += 1) script.say('remote-ready', { epoch: `e${i + 2}`, permissions: {} });
    await waitFor(() => asked === 2);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(asked, 2, 'one question is on its way');
    release();
    await waitFor(() => asked === 3);
    release();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(asked, 3, 'and one more afterwards, not ninety');
    links.stop();
  });

  it('cannot make this computer remember an endless stream of made-up meters', async () => {
    const script = { answer: () => ({ success: true, meters: [{ key: 'port:real' }], history: {} }) };
    const { events } = lyingHost(script);
    await waitFor(() => events.some((e) => e.type === 'meters'));
    const seen = new Set();
    links.on('event', (e) => { if (e.type === 'meters') e.meters.forEach((m) => seen.add(m.key)); if (e.type === 'meter') seen.add(e.meter.key); });
    for (let round = 0; round < 40; round += 1) {
      script.say('meters-event', { type: 'meters', meters: Array.from({ length: 32 }, (_, i) => ({ key: `port:made-up-${round}-${i}` })) });
      script.say('meters-event', { type: 'meter', meter: { key: `port:one-${round}` } });
    }
    assert.ok(seen.size <= 2 * data.LIMITS.meters, `${seen.size} different meters reached the window`);
    assert.ok(seen.size >= data.LIMITS.meters);
    // One it has shown before is still welcome.
    events.length = 0;
    script.say('meters-event', { type: 'meters', meters: [{ key: 'port:real' }] });
    assert.deepEqual(events.map((e) => e.meters.map((m) => m.hostKey)), [['port:real']]);
    links.stop();
  });

  it('does not make the window redraw for switches that have not changed', async () => {
    const script = { answer: () => ({ success: true, meters: [], history: {} }) };
    const { events } = lyingHost(script);
    await waitFor(() => events.some((e) => e.type === 'meters'));
    events.length = 0;
    for (let i = 0; i < 500; i += 1) script.say('remote-permissions', { meterSettings: true });
    for (let i = 0; i < 500; i += 1) script.say('remote-ready', { epoch: 'e1', permissions: { meterSettings: true } });
    assert.deepEqual(events, []);
    script.say('remote-permissions', { meterSettings: true, firmware: true });
    assert.equal(events.length, 1);
    links.stop();
  });

  it('goes without recent readings when the Meter Host has more than this computer takes at once', async () => {
    const asked = [];
    const script = { answer: (channel, arg) => {
      asked.push(arg.historyMs);
      if (arg.historyMs !== 1) throw Object.assign(new Error('too large'), { code: 'TOO_LARGE' });
      return { success: true, meters: [{ key: 'port:x' }], history: {} };
    } };
    const { events } = lyingHost(script);
    await waitFor(() => events.some((e) => e.type === 'meters'));
    assert.deepEqual(asked, [5 * 60 * 1000, 1]);
    links.stop();
  });

  it('is told nothing, and is not tried in a loop, when it shows another key', async () => {
    const { events, calls } = lyingHost({ signIn: { code: 'WRONG_KEY' } });
    await waitFor(() => events.some((e) => e.type === 'host' && e.host.state === 'wrong-key'));
    assert.match(events.find((e) => e.type === 'host' && e.host.state === 'wrong-key').host.error, /Nothing was sent/);
    assert.deepEqual(calls, []);
    links.stop();
  });

  it('is waited for when it asks for a pause', async () => {
    const { events } = lyingHost({ signIn: { code: 'TOO_MANY_ATTEMPTS', retryAfter: 1e9 } });
    await waitFor(() => events.some((e) => e.type === 'host' && e.host.state === 'waiting'));
    assert.equal(events.find((e) => e.type === 'host' && e.host.state === 'waiting').host.retryAfter, 3600);
    links.stop();
  });
});

describe('Meters of other Meter Hosts stay with this window', () => {
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

  it('are not passed on to this computer\'s own Remote devices', () => {
    for (const file of ['lib/core/app-core.js', 'lib/core/meter-service.js', 'lib/web/remote-app.js', 'lib/web/headless.js', 'lib/web/client/bridge.js']) {
      assert.doesNotMatch(read(file), /host-links|host-data|paired-hosts/, file);
    }
    // main.js hands a request to the links only from this window's own handlers.
    const main = read('main.js');
    assert.equal(main.match(/hostLinks\.request\(/g).length, 1);
    assert.match(main, /ipcMain\.handle\(channel, \(_event, \.\.\.args\) => \{[\s\S]{0,400}hostLinks\.handles\(channel, args\[0\]\)/);
  });

  it('need nothing from Electron', () => {
    for (const file of ['lib/core/host-links.js', 'lib/core/host-data.js']) assert.doesNotMatch(read(file), /require\('electron'\)|console\./, file);
  });
});

describe('the Sites a paired Meter Host keeps', () => {
  const { HostLinks: Links } = require('../lib/core/host-links');
  const HOSTPIN = 'S'.repeat(43);
  const ID = '11111111-1111-4111-8111-111111111111';
  const kept = { id: ID, name: 'Hilltop', rev: 2, at: 2000, hosts: [{ k: HOSTPIN, p: 8380, a: ['10.0.0.5'], n: 'Shack' }], others: [], items: [] };

  function start(permissions, answers = {}) {
    const calls = [];
    const paired = { list: () => ({ hosts: [{ id: HOSTPIN, name: 'Shack' }] }), get: () => ({ keyPin: HOSTPIN, port: 1, addresses: ['10.0.0.1'], name: 'Shack' }), passwordFor: () => 'pw', passwordRefused() {} };
    const script = {};
    const hostClient = { signInToHost: async (_host, _password, options) => {
      script.options = options;
      return {
        close() {},
        openEvents: async ({ onEvent }) => {
          script.say = (event, payload) => onEvent({ id: 1, event, data: payload });
          setImmediate(() => onEvent({ id: 1, event: 'remote-ready', data: { epoch: 'e1', permissions } }));
          return { close() {} };
        },
        call: async (channel, arg) => {
          calls.push([channel, arg]);
          if (channel === 'meters-subscribe') return { success: true, meters: [], history: {} };
          if (channel === 'sites-list') return { success: true, sites: [kept, { id: 'bad' }] };
          return answers[channel];
        },
      };
    } };
    const links = new Links({ paired, hostClient, retryMs: [5] });
    const said = [];
    links.on('sites', (payload) => said.push(payload));
    links.start();
    return { links, calls, said, script };
  }
  const until = async (check) => { for (let i = 0; i < 200 && !check(); i += 1) await new Promise((r) => setTimeout(r, 5)); assert.ok(check()); };

  it('are asked for after connecting and followed as they change, each checked', async () => {
    const { links, said, script } = start({ sites: true });
    await until(() => said.length === 1);
    assert.deepEqual(said[0], { host: HOSTPIN, sites: [kept] });
    assert.ok(script.options.maxBytesFor['sites-list'] <= 1024 * 1024);
    script.say('sites-event', { type: 'sites', sites: [{ ...kept, name: 'Renamed', rev: 3, password: 'x' }] });
    assert.deepEqual(said[1].sites, [{ ...kept, name: 'Renamed', rev: 3 }]);
    script.say('sites-event', { type: 'other', sites: [kept] });
    assert.equal(said.length, 2);
    links.stop();
  });

  it('are handed over only where the "Change sites" switch is on', async () => {
    const off = start({ sites: false });
    await until(() => off.said.length === 1);
    assert.deepEqual(off.links.sitePeers(), []);
    assert.equal((await off.links.links.get(HOSTPIN).siteSend(kept)).success, false);
    assert.ok(!off.calls.some(([channel]) => channel === 'site-put'));
    off.links.stop();

    const on = start({ sites: true }, { 'site-put': { success: true, site: kept }, 'site-remove': { success: false, code: 'STALE', site: { ...kept, rev: 7, extra: '<b>' } } });
    await until(() => on.said.length === 1);
    const [peer] = on.links.sitePeers();
    assert.equal(peer.id, HOSTPIN);
    assert.deepEqual(await peer.send(kept), { success: true });
    assert.deepEqual(on.calls.at(-1), ['site-put', { site: kept }]);
    assert.deepEqual(await peer.send({ id: ID, rev: 3, at: 3000, removed: true }), { success: false, site: { ...kept, rev: 7 } });
    assert.deepEqual(on.calls.at(-1), ['site-remove', { id: ID, rev: 3, at: 3000 }]);
    on.links.stop();
  });

  it('cannot be sent through the window\'s requests', () => {
    const { REQUESTS } = require('../lib/core/host-links');
    assert.deepEqual(Object.keys(REQUESTS).filter((name) => /site/.test(name)), []);
  });
});
