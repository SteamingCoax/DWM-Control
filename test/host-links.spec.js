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
const { HostLinks, REQUESTS, ACTIONS } = require('../lib/core/host-links');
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
    assert.equal(links.handles('upload-firmware', { key: meter.key }), false);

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

  it('sends a raw command to a Meter there and hears its answer, as far as that Meter Host allows', async () => {
    begin();
    await waitFor(() => state() === 'connected' && host().meters.every((m) => m.state === 'connected'));
    const [meter] = host().meters;
    const read = await links.act('raw-write', { key: meter.key, data: 'proto=2 type=cmd cmd=sys.fw req=9\r\n' });
    assert.equal(read.success, true, JSON.stringify(read));
    await waitFor(() => events.some((e) => e.type === 'raw' && e.key === meter.key && /req=9/.test(e.data)));
    // Its raw commands switch is off: a command it does not know is refused there.
    const refused = await links.act('raw-write', { key: meter.key, data: 'proto=2 type=cmd cmd=zz.unknown req=10\r\n' });
    assert.equal(refused.success, false);
    assert.equal(refused.notAllowed, true);
    // And so is every step of a firmware update, its firmware switch being off.
    assert.equal((await links.act('fw-download', { key: meter.key })).success, false);
    assert.equal((await links.act('fw-devices', { key: meter.key })).notAllowed, true);
    assert.equal((await links.request('meter-enter-dfu', { key: meter.key })).notAllowed, true);
    assert.equal((await links.act('raw-close', { key: meter.key })).success, true);
  });

  it('sends on only the requests of the first version, rebuilt from checked fields', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    const [meter] = host().meters;
    assert.deepEqual(Object.keys(REQUESTS).sort(), ['meter-connect', 'meter-disconnect', 'meter-enter-dfu', 'meter-identify', 'meter-refresh', 'meter-rename', 'meter-restart', 'meter-save', 'meter-set-config']);
    for (const channel of ['open-serial-port', 'write-serial', 'download-latest-firmware', 'upload-firmware', 'meters-set-rate', 'sv-ws-save', 'sites-put', '__proto__', 'constructor']) {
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

  it('tries a Meter Host again when asked, but not one that needs a password or asked it to wait', async () => {
    begin();
    await waitFor(() => state() === 'connected');
    assert.deepEqual(links.tryAgain(keyPin), { success: true }, 'nothing to do while connected');
    assert.equal(state(), 'connected');
    assert.equal(links.tryAgain('Z'.repeat(43)).code, 'NO_HOST');
    const link = links.links.get(keyPin);
    link._later(60000, 'unreachable', 'The Meter Host does not answer.');
    assert.equal(links.tryAgain(keyPin).success, true);
    await waitFor(() => state() === 'connected');
    link._later(60000, 'waiting', 'Too many sign-in attempts on this Meter Host.', 60);
    assert.equal(links.tryAgain(keyPin).code, 'TOO_MANY_ATTEMPTS');
    assert.equal(state(), 'waiting');
    link.run += 1; link._drop(); link._set('needs-password', 'x');
    assert.equal(links.tryAgain(keyPin).code, 'WRONG_PASSWORD');
    assert.equal(state(), 'needs-password');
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

describe('raw commands and firmware updates on another Meter Host', () => {
  const HOST = 'R'.repeat(43);
  const PORT = '/dev/cu.usbmodemTOWER1';
  const key = data.qualify(HOST, 'port:a');
  let links;
  afterEach(() => { if (links) links.stop(); links = null; });

  // A stand-in Meter Host with one Meter, answering as the test says.
  async function start(answers = {}, permissions = { rawCommands: true, firmware: true }) {
    const calls = [];
    const script = {};
    const paired = { list: () => ({ hosts: [{ id: HOST, name: 'Tower' }] }), get: () => ({ keyPin: HOST, port: 1, addresses: ['10.0.0.1'], name: 'Tower' }), passwordFor: () => 'pw', passwordRefused() {} };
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
          if (channel === 'meters-subscribe') return { success: true, enabled: true, rateMs: 100, meters: [{ key: 'port:a', state: 'connected', portPath: PORT }, { key: 'port:b', state: 'connected', portPath: 'bad\nport' }], history: {} };
          if (channel === 'sites-list') return { success: true, sites: [] };
          calls.push([channel, arg]);
          const answer = Object.prototype.hasOwnProperty.call(answers, channel) ? answers[channel] : { success: true };
          return typeof answer === 'function' ? answer(arg, script) : answer;
        },
      };
    } };
    links = new HostLinks({ paired, hostClient, retryMs: [5] });
    const events = [];
    links.on('event', (payload) => events.push(payload));
    links.start();
    await waitFor(() => events.some((e) => e.type === 'meters'));
    return { calls, events, script };
  }
  const of = (events, type) => events.filter((e) => e.type === type);

  it('are the whole list of what else may be asked', async () => {
    assert.deepEqual(Object.keys(ACTIONS).sort(), ['fw-devices', 'fw-download', 'fw-upload', 'raw-close', 'raw-write']);
    const { calls } = await start();
    for (const name of ['upload-firmware', 'write-serial', '__proto__', 'constructor', 'toString']) assert.equal((await links.act(name, { key, data: 'x' })).code, 'BAD_REQUEST', name);
    assert.equal((await links.act('raw-write', { key: 'port:a', data: 'x' })).code, 'BAD_REQUEST', 'a plain key is this computer\'s own');
    assert.equal((await links.act('raw-write', { key: data.qualify('Z'.repeat(43), 'port:a'), data: 'x' })).code, 'NO_HOST');
    assert.deepEqual(calls, []);
  });

  it('sends a raw command to the port its Meter Host gave for the Meter, and no other', async () => {
    const { calls, events, script } = await start();
    // Nothing is passed on before a command was sent from here.
    script.say('serial-data', { portPath: PORT, data: 'early\r\n' });
    const sent = await links.act('raw-write', { key, data: 'proto=2 type=cmd cmd=sys.fw req=1\r\n', portPath: '/etc/passwd', baudRate: 1 });
    assert.deepEqual(sent, { success: true });
    assert.deepEqual(calls, [['open-serial-port', { portPath: PORT, baudRate: 115200 }], ['write-serial', { portPath: PORT, data: 'proto=2 type=cmd cmd=sys.fw req=1\r\n' }]]);
    await links.act('raw-write', { key, data: 'again\r\n' });
    assert.equal(calls.filter(([c]) => c === 'open-serial-port').length, 1, 'opened once');

    script.say('serial-data', { portPath: PORT, data: 'proto=2 type=rsp fver=2.6.8\r\n' });
    script.say('serial-data', { portPath: '/dev/other', data: 'not asked for\r\n' });
    script.say('serial-data', { portPath: PORT, data: `a\u0000\u001b[31m<img src=x>\u202e${'x'.repeat(50000)}` });
    script.say('serial-data', { portPath: PORT, data: { toString: () => 'x' } });
    script.say('serial-data', 'junk');
    const raw = of(events, 'raw');
    assert.equal(raw.length, 2);
    assert.deepEqual(raw[0], { type: 'raw', host: HOST, key, data: 'proto=2 type=rsp fver=2.6.8\r\n' });
    assert.equal(raw[1].data.length <= data.LIMITS.raw, true);
    assert.doesNotMatch(raw[1].data, /[\u0000\u001b]/);

    // A Meter whose port it described badly, a command too long, and nothing at all.
    assert.equal((await links.act('raw-write', { key: data.qualify(HOST, 'port:b'), data: 'x' })).code, 'NO_METER');
    assert.equal((await links.act('raw-write', { key: data.qualify(HOST, 'port:zz'), data: 'x' })).code, 'NO_METER');
    assert.equal((await links.act('raw-write', { key, data: 'x'.repeat(data.LIMITS.rawCommand + 1) })).code, 'BAD_REQUEST');
    assert.equal((await links.act('raw-write', { key, data: { length: 3 } })).code, 'BAD_REQUEST');

    assert.deepEqual(await links.act('raw-close', { key }), { success: true });
    assert.deepEqual(calls.at(-1), ['close-serial-port', { portPath: PORT }]);
    script.say('serial-data', { portPath: PORT, data: 'late\r\n' });
    assert.equal(of(events, 'raw').length, 2, 'and nothing after it was closed');
  });

  it('shows that Meter Host\'s refusal, and is not drowned by its answers', async () => {
    const { events, script } = await start({ 'write-serial': { success: false, notAllowed: true, error: 'Raw commands are off <b>' } });
    const refused = await links.act('raw-write', { key, data: 'cmd\r\n' });
    assert.equal(refused.success, false);
    assert.equal(refused.notAllowed, true);
    for (let i = 0; i < 5000; i += 1) script.say('serial-data', { portPath: PORT, data: 'flood\r\n' });
    assert.ok(of(events, 'raw').length <= 200, String(of(events, 'raw').length));
  });

  it('does not send a command to a port its Meter left while it was being opened', async () => {
    const { calls, script } = await start({ 'open-serial-port': async (_arg, s) => { s.say('meters-event', { type: 'meters', meters: [{ key: 'port:c', state: 'connected', portPath: PORT }] }); return { success: true }; } });
    const sent = await links.act('raw-write', { key, data: 'sys.rst\r\n' });
    assert.equal(sent.code, 'NO_METER');
    assert.equal(calls.some(([c]) => c === 'write-serial'), false);
    assert.deepEqual(calls.at(-1), ['close-serial-port', { portPath: PORT }]);
  });

  it('leaves nothing open there for a command that was refused, and is not drowned by long answers', async () => {
    const { calls, events, script } = await start({ 'write-serial': { success: false, notAllowed: true } });
    for (let i = 0; i < 20; i += 1) await links.act('raw-write', { key, data: 'cmd\r\n' });
    assert.equal(calls.filter(([c]) => c === 'open-serial-port').length, calls.filter(([c]) => c === 'close-serial-port').length);
    links.stop();
    const again = await start();
    await links.act('raw-write', { key, data: 'cmd\r\n' });
    for (let i = 0; i < 150; i += 1) again.script.say('serial-data', { portPath: PORT, data: 'x'.repeat(4096) });
    const got = of(again.events, 'raw').reduce((n, e) => n + e.data.length, 0);
    assert.ok(got <= 65536 * 2, String(got)); // a second may turn over while this runs
    assert.ok(got < 150 * 4096);
  });

  it('lets go of what was open when the Meter goes or moves', async () => {
    const { calls, script } = await start();
    await links.act('raw-write', { key, data: 'cmd\r\n' });
    script.say('meters-event', { type: 'meter', meter: { key: 'port:a', state: 'connected', portPath: '/dev/cu.usbmodemTOWER2' } });
    await waitFor(() => calls.some(([c, a]) => c === 'close-serial-port' && a.portPath === PORT));
    await links.act('raw-write', { key, data: 'cmd\r\n' });
    assert.deepEqual(calls.filter(([c]) => c === 'open-serial-port').map(([, a]) => a.portPath), [PORT, '/dev/cu.usbmodemTOWER2']);
  });

  it('has the Meter Host do each step of a firmware update, and keeps its file\'s place to itself', async () => {
    const devices = [{ serial: 'ABC123', name: 'DFU <b>', path: '1-2', extra: 1 }, { serial: '$(rm -rf)', name: 5 }, 'junk', ...Array.from({ length: 20 }, () => ({ serial: 'S' }))];
    const { calls, events, script } = await start({
      'download-latest-firmware': { success: true, filePath: '/home/op/fw/DWM_V2.hex', fileName: 'DWM_V2.hex', version: 'v2.7.0\n<i>', size: 5 },
      'get-dfu-devices': { success: true, devices, output: 'x'.repeat(9999) },
      'upload-firmware': async (_arg, s) => { s.say('upload-progress', 'Download\t[=====    ]  20%'); s.say('upload-progress', { message: 'x'.repeat(5000) }); return { success: true, output: 'secret path' }; },
    });
    assert.equal((await links.act('fw-upload', { key, device: { serial: 'ABC123' } })).code, 'BAD_REQUEST', 'nothing downloaded yet');
    script.say('upload-progress', 'not uploading');

    const got = await links.act('fw-download', { key });
    assert.deepEqual(got, { success: true, version: 'v2.7.0 <i>' });
    const found = await links.act('fw-devices', { key });
    assert.equal(found.success, true);
    assert.equal(found.devices.length, data.LIMITS.dfuDevices);
    assert.deepEqual(found.devices.slice(0, 2), [{ serial: 'ABC123', name: 'DFU <b>' }, { serial: '', name: null }]);
    assert.equal('output' in found, false);

    const done = await links.act('fw-upload', { key, device: { serial: 'ABC123', path: 'x' }, hexFilePath: '/etc/passwd' });
    assert.deepEqual(done, { success: true });
    assert.deepEqual(calls.at(-1), ['upload-firmware', { hexFilePath: '/home/op/fw/DWM_V2.hex', deviceInfo: { serial: 'ABC123' } }]);
    await links.act('fw-upload', { key, device: { serial: '-S evil; rm' } });
    assert.deepEqual(calls.at(-1)[1].deviceInfo, {}, 'a serial that is not one picks nothing');
    const progress = of(events, 'fw-progress');
    assert.equal(progress.length, 4, 'two lines for each upload, none outside one');
    assert.equal(progress[0].line, 'Download [=====    ]  20%');
    assert.ok(progress[1].line.length <= data.LIMITS.progress);
    assert.ok(script.options.timeoutMsFor['upload-firmware'] >= 120000);
  });

  it('does not take a made-up place for the file, nor an upload that is refused as done', async () => {
    for (const filePath of ['', 'a\nb', 'x'.repeat(5000), 7, undefined]) {
      const { calls } = await start({ 'download-latest-firmware': { success: true, filePath } });
      assert.equal((await links.act('fw-download', { key })).code, 'HOST_FAILED');
      assert.equal((await links.act('fw-upload', { key })).code, 'BAD_REQUEST');
      assert.equal(calls.some(([c]) => c === 'upload-firmware'), false);
      links.stop();
    }
    await start({ 'download-latest-firmware': { filePath: '/x/fw.hex' }, 'upload-firmware': { success: false, notAllowed: true, error: 'Firmware updates are off' }, 'get-dfu-devices': { success: false, notAllowed: true } });
    await links.act('fw-download', { key });
    const refused = await links.act('fw-upload', { key });
    assert.equal(refused.success, false);
    assert.equal(refused.notAllowed, true);
    const none = await links.act('fw-devices', { key });
    assert.deepEqual([none.success, none.notAllowed, none.devices], [false, true, []]);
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
