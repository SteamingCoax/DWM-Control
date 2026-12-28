'use strict';
// How viewers reach the Meter Host's own poller: subscribe, be sent events, and ask for
// changes by name. Checked for the desktop window (trusted) and for a browser on the
// network (held to the owner's remote-control switches).
const { describe, it, before, after, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { CHANNELS } = require('../lib/core/app-core');
const { startSimServer } = require('./helpers/sim-server');
const { TestBrowser, waitFor } = require('./helpers/web-client');

const A = '/dev/ttyACM0';
const KEY_A = `port:${A}`;
const KEY_B = 'port:/dev/ttyACM1';
const FAST = { limits: { loginFailDelayMs: 0 } };
const METER_OPTIONS = { scanMs: 20, rateMs: 20, pacingMs: 0, timeoutMs: 200, probeTimeoutMs: 200 };
const HUB_OPTIONS = { frameGapMs: 1, listCacheMs: 0 };

const start = (options = {}) => startSimServer({ serverOptions: FAST, meterOptions: METER_OPTIONS, hubOptions: HUB_OPTIONS, ...options });

// The desktop window, as main.js presents it to the core.
function localViewer(core, clientId = 'local') {
  const events = [];
  const send = (channel, payload) => events.push({ channel, payload });
  core.attachClient(clientId, { isLocal: true, send });
  const ctx = { clientId, remote: false, getPermissions: () => null, send };
  return { events, ctx, call: (channel, ...args) => core.invoke(channel, ctx, ...args), of: (type) => events.filter((e) => e.payload.type === type) };
}

const bothConnected = (core) => waitFor(() => {
  const list = core.meters.list();
  return list.length === 2 && list.every((m) => m.state === 'connected' && m.reading && m.averagingS !== null);
}, 4000, 'both meters connected');

describe('viewer interface: the desktop window', () => {
  let s;
  let viewer;
  before(async () => {
    s = await start();
    viewer = localViewer(s.core);
  });
  after(async () => { await s.stop(); });

  it('is told the host is not polling until it is turned on', async () => {
    assert.equal(s.core.hostPolling, false);
    const reply = await viewer.call('meters-subscribe');
    assert.deepEqual(reply, { success: true, enabled: false, rateMs: 20, demo: false, meters: [], history: {} });
    assert.deepEqual(await viewer.call('meter-save', { key: KEY_A }), { success: false, error: 'The host is not polling meters', code: 'NOT_RUNNING' });
    assert.equal(s.meters[0].frames.length, 0, 'nothing has touched the meter');
  });

  it('is told when polling is turned on, then sent meters and readings', async () => {
    assert.equal(await s.core.setHostPolling(true), true);
    assert.deepEqual(viewer.of('enabled').map((e) => e.payload.enabled), [true]);
    await bothConnected(s.core);
    await waitFor(() => viewer.of('reading').length >= 4, 2000, 'readings');
    assert.ok(viewer.events.every((e) => e.channel === 'meters-event'));
    assert.ok(viewer.of('meters').length >= 1);
    assert.ok(viewer.of('meter').length >= 2);
    const reading = viewer.of('reading').find((e) => e.payload.key === KEY_A).payload.reading;
    assert.equal(reading.inst, 48.2);
  });

  it('a second viewer is handed the meters and their recent readings on subscribing', async () => {
    const second = localViewer(s.core, 'second');
    const reply = await second.call('meters-subscribe', { historyMs: 60000 });
    assert.equal(reply.enabled, true);
    assert.equal(reply.rateMs, 20);
    assert.deepEqual(reply.meters.map((m) => m.name).sort(), ['forward', 'reflected']);
    assert.ok(reply.history[KEY_A].length >= 2);
    assert.ok(reply.history[KEY_B].length >= 2);
    const before = second.of('reading').length;
    await waitFor(() => second.of('reading').length > before + 2, 2000, 'readings for the second viewer');
    await second.call('meters-unsubscribe');
    await new Promise((r) => setTimeout(r, 60));
    const after = second.of('reading').length;
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(second.of('reading').length, after, 'nothing more after unsubscribing');
    await s.core.detachClient('second');
  });

  it('two viewers do not add traffic to the meter', async () => {
    const second = localViewer(s.core, 'third');
    const count = () => s.meters[0].frames.filter((f) => f.cmd === 'pwr.snap').length;
    const rate = async () => { const from = count(); await new Promise((r) => setTimeout(r, 400)); return count() - from; };
    const alone = await rate();
    await second.call('meters-subscribe');
    const shared = await rate();
    assert.ok(Math.abs(shared - alone) <= Math.max(3, alone * 0.3), `alone ${alone}, with a second viewer ${shared}`);
    await s.core.detachClient('third');
  });

  it('asks for changes by name', async () => {
    const set = await viewer.call('meter-set-config', { key: KEY_A, name: 'range', value: 2 });
    assert.equal(set.success, true);
    assert.equal(set.value, '2');
    assert.equal(set.meter.range.label, '4x', 'the reply carries the meter as it now is');
    assert.equal(s.meters[0].cfg.range, '2');
    await waitFor(() => viewer.of('meter').some((e) => e.payload.meter.key === KEY_A && e.payload.meter.range && e.payload.meter.range.label === '4x'), 1500, 'the new range');
    const renamed = await viewer.call('meter-rename', { key: KEY_A, name: 'tower' });
    assert.equal(renamed.name, 'tower');
    assert.equal(renamed.meter.name, 'tower');
    assert.deepEqual(await viewer.call('meter-save', { key: KEY_A }), { success: true });
    assert.equal((await viewer.call('meter-refresh', { key: KEY_A })).meter.name, 'tower');
    assert.deepEqual(await viewer.call('meters-set-rate', { rateMs: 50 }), { success: true, rateMs: 50 });
    assert.deepEqual(viewer.of('rate').map((e) => e.payload.rateMs), [50]);
    assert.equal((await viewer.call('meter-disconnect', { key: KEY_B })).meter.state, 'disconnected');
    assert.equal((await viewer.call('meter-connect', { key: KEY_B })).meter.state, 'connected');
    assert.deepEqual(await viewer.call('meter-restart', { key: KEY_A }), { success: true });
    assert.ok(s.meters[0].commands().includes('sys.rst'));
  });

  it('refuses requests that are not well formed, without touching the meter', async () => {
    const sets = () => s.meters[0].frames.filter((f) => f.cmd === 'cfg.set' || f.cmd === 'sys.nset').length;
    const before = sets();
    const bad = [
      ['meter-set-config', { key: KEY_A, name: 'secret', value: 1 }],
      ['meter-set-config', { key: KEY_A, name: 'bright', value: '1 cmd=sys.dfu' }],
      ['meter-set-config', { key: KEY_A, name: 'bright', value: { toString: () => '1' } }],
      ['meter-set-config', { key: KEY_A, name: 'eval', value: 100, element: 9 }],
      ['meter-set-config', { name: 'bright', value: 1 }],
      ['meter-set-config', null],
      ['meter-rename', { key: KEY_A, name: '' }],
      ['meter-rename', { key: KEY_A, name: 'x'.repeat(65) }],
      ['meter-rename', { key: KEY_A, name: 7 }],
      ['meter-save', {}],
      ['meter-save', { key: 5 }],
      ['meters-set-rate', { rateMs: 'fast' }],
      ['meters-set-rate', undefined],
    ];
    for (const [channel, arg] of bad) {
      const reply = await viewer.call(channel, arg);
      assert.equal(reply.success, false, `${channel} ${JSON.stringify(arg)}`);
      assert.equal(reply.code, 'BAD_REQUEST', `${channel} ${JSON.stringify(arg)}`);
    }
    assert.equal(sets(), before);
    assert.deepEqual(await viewer.call('meter-save', { key: 'port:/dev/nope' }), { success: false, error: 'No such meter', code: 'NO_METER' });
  });

  it('is told when polling is turned off, and the ports are let go', async () => {
    await s.core.setHostPolling(false);
    assert.deepEqual(viewer.of('enabled').map((e) => e.payload.enabled), [true, false]);
    assert.equal(s.sim.serialManager.isOpen(A), false);
    assert.equal((await viewer.call('meters-subscribe')).enabled, false);
  });
});

describe('viewer interface: a browser on the network', () => {
  let s;
  afterEach(async () => { if (s) await s.stop(); s = null; });

  const CHANGES = [
    ['meter-set-config', { key: KEY_A, name: 'bright', value: 3 }, 'meterSettings'],
    ['meter-rename', { key: KEY_A, name: 'mine' }, 'meterSettings'],
    ['meter-save', { key: KEY_A }, 'meterSettings'],
    ['meter-identify', { key: KEY_A }, 'meterSettings'],
    ['meter-connect', { key: KEY_A }, 'meterSettings'],
    ['meter-disconnect', { key: KEY_A }, 'meterSettings'],
    ['meters-set-rate', { rateMs: 500 }, 'meterSettings'],
    ['meter-restart', { key: KEY_A }, 'meterRestart'],
    ['meter-enter-dfu', { key: KEY_A }, 'firmware'],
  ];

  it('every channel that changes something names the switch it needs', () => {
    for (const [channel, , permission] of CHANGES) {
      assert.deepEqual(CHANNELS[channel], { permission, refuse: 'result' }, channel);
    }
    for (const channel of ['meters-subscribe', 'meters-unsubscribe', 'meter-refresh']) {
      assert.deepEqual(CHANNELS[channel], { permission: null }, channel);
    }
    const known = new Set([...CHANGES.map(([c]) => c), 'meters-subscribe', 'meters-unsubscribe', 'meter-refresh']);
    const all = Object.keys(CHANNELS).filter((c) => c.startsWith('meter-') || c.startsWith('meters-'));
    assert.deepEqual(all.filter((c) => !known.has(c)), [], 'a new meter channel needs a line in this test');
  });

  it('view only: can watch, cannot change anything', async () => {
    s = await start();
    await s.core.setHostPolling(true);
    await bothConnected(s.core);
    const browser = await TestBrowser.signIn(s.origin, s.password);
    await browser.openEvents();
    const reply = await browser.rpc('meters-subscribe');
    assert.equal(reply.enabled, true);
    assert.equal(reply.meters.length, 2);
    await waitFor(() => browser.named('meters-event').filter((e) => e.data.type === 'reading').length >= 3, 2000, 'readings over the event stream');
    assert.equal((await browser.rpc('meter-refresh', { key: KEY_A })).success, true);

    const writes = () => s.meters[0].frames.filter((f) => !['pwr.snap', 'sys.id', 'sys.nget', 'cfg.elems', 'pwr.info', 'sys.cmds', 'cfg.get', 'sys.fw'].includes(f.cmd)).length;
    const before = writes();
    for (const [channel, arg] of CHANGES) {
      const refused = await browser.rpc(channel, arg);
      assert.equal(refused.success, false, channel);
      assert.equal(refused.notAllowed, true, channel);
    }
    assert.equal(writes(), before, 'no changing command reached the meter');
    assert.equal(s.core.meters.rateMs, 20);
    assert.equal(s.core.meters.get(KEY_A).state, 'connected');
    browser.closeEvents();
  });

  it('with "change meter settings" on: settings yes, restart still no', async () => {
    s = await start({ permissions: { meterSettings: true } });
    await s.core.setHostPolling(true);
    await bothConnected(s.core);
    const browser = await TestBrowser.signIn(s.origin, s.password);
    assert.equal((await browser.rpc('meter-set-config', { key: KEY_A, name: 'bright', value: 3 })).meter.brightness, 3);
    assert.deepEqual(await browser.rpc('meters-set-rate', { rateMs: 500 }), { success: true, rateMs: 500 });
    assert.equal((await browser.rpc('meter-disconnect', { key: KEY_B })).meter.state, 'disconnected');
    const refused = await browser.rpc('meter-restart', { key: KEY_A });
    assert.equal(refused.notAllowed, true);
    assert.ok(!s.meters[0].commands().includes('sys.rst'));
  });

  it('with "restart a meter" on: restart yes, settings no', async () => {
    s = await start({ permissions: { meterRestart: true } });
    await s.core.setHostPolling(true);
    await bothConnected(s.core);
    const browser = await TestBrowser.signIn(s.origin, s.password);
    assert.deepEqual(await browser.rpc('meter-restart', { key: KEY_A }), { success: true });
    assert.equal((await browser.rpc('meter-save', { key: KEY_A })).notAllowed, true);
  });

  it('stops being sent events when its tab goes away', async () => {
    s = await start();
    await s.core.setHostPolling(true);
    await bothConnected(s.core);
    const browser = await TestBrowser.signIn(s.origin, s.password);
    await browser.openEvents();
    await browser.rpc('meters-subscribe');
    const id = `web:${browser.clientId}`;
    assert.equal(s.core.viewers.has(id), true);
    await s.service.server._removeClient(id);
    assert.equal(s.core.viewers.has(id), false);
    browser.closeEvents();
  });

  it('needs a signed-in session like every other call', async () => {
    s = await start();
    const stranger = new TestBrowser(s.origin, '');
    await assert.rejects(stranger.rpc('meters-subscribe'), /401/);
  });
});
