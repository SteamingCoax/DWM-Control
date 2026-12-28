'use strict';
// renderer/modules/host-meters.js: the interface as a viewer of the Meter Host's poller.
// The real interface code runs against a real AppCore on simulated meters; only drawing
// is stubbed out.
const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppCore } = require('../lib/core/app-core');
const { SimMeter, makeSimDwmCore } = require('./helpers/sim-meter');
const { loadRenderer, makeControlStub } = require('./helpers/renderer-harness');

const A = '/dev/ttyACM0';
const B = '/dev/ttyACM1';
const KEY_A = `port:${A}`;
const KEY_B = `port:${B}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, timeoutMs = 4000) {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

let P;
let tmp;
let core;
let sim;
let meters;

before(() => {
  loadRenderer();
  P = globalThis.DWMControl.prototype;
});

beforeEach(() => {
  document.getElementById = () => null;
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-host-'));
  meters = [
    new SimMeter({ path: A, uid: '1A2B3C4D5E6F7A8B9C0D1E2F', name: 'forward', watts: 48.2 }),
    new SimMeter({ path: B, uid: '7F9E1A20AABBCCDDEEFF0011', name: 'reflected', watts: 1.7 }),
  ];
  sim = makeSimDwmCore(meters);
  core = new AppCore({
    dwmCore: sim.core, serialManager: sim.serialManager,
    userDataDir: path.join(tmp, 'data'), documentsDir: path.join(tmp, 'docs'), homeDir: path.join(tmp, 'home'),
    hubOptions: { frameGapMs: 1, listCacheMs: 0 },
    meterOptions: { scanMs: 20, rateMs: 20, pacingMs: 0, timeoutMs: 200, probeTimeoutMs: 200 },
  });
});

afterEach(async () => {
  delete globalThis.window.electronAPI;
  await core.dispose();
  fs.rmSync(tmp, { recursive: true, force: true });
});

// window.electronAPI as preload.js (host window) or the browser bridge (remote) provides
// it, wired straight to the core. Payloads are copied, as they are across IPC.
function connectWindow({ remote = false, permissions = null, clientId = remote ? 'web:test' : 'local' } = {}) {
  const listeners = [];
  const calls = [];
  const copy = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
  const send = (channel, payload) => { if (channel === 'meters-event') listeners.forEach((l) => l(copy(payload))); };
  core.attachClient(clientId, { isLocal: !remote, send, getPermissions: () => permissions });
  const ctx = { clientId, remote, getPermissions: () => permissions, send };
  const invoke = async (channel, ...args) => { calls.push(channel); return copy(await core.invoke(channel, ctx, ...copy(args))); };
  const api = {
    metersSetEnabled: remote
      ? async () => ({ success: false, hostOnly: true, error: 'host only' })
      : async (on) => ({ success: true, enabled: await core.setHostPolling(on === true) }),
    metersSetDemo: remote
      ? async () => ({ success: false, hostOnly: true, error: 'host only' })
      : async (on) => ({ success: true, demo: core.setHostDemo(on === true) }),
    metersSubscribe: (opts) => invoke('meters-subscribe', opts),
    meterEnterDfu: (key) => invoke('meter-enter-dfu', { key }),
    metersSetRate: (rateMs) => invoke('meters-set-rate', { rateMs }),
    meterRefresh: (key) => invoke('meter-refresh', { key }),
    meterSetConfig: (opts) => invoke('meter-set-config', opts),
    meterRename: (key, name) => invoke('meter-rename', { key, name }),
    meterSave: (key) => invoke('meter-save', { key }),
    meterRestart: (key) => invoke('meter-restart', { key }),
    meterConnect: (key) => invoke('meter-connect', { key }),
    meterDisconnect: (key) => invoke('meter-disconnect', { key }),
    onMetersEvent: (callback) => { listeners.push(callback); },
    getSerialPorts: () => invoke('get-serial-ports'),
    openSerialPort: (portPath, baudRate) => invoke('open-serial-port', { portPath, baudRate }),
    closeSerialPort: (portPath) => invoke('close-serial-port', { portPath }),
    writeSerial: (portPath, data) => invoke('write-serial', { portPath, data }),
  };
  globalThis.window.electronAPI = api;
  return { api, calls };
}

function makeWindow(config = {}) {
  const seen = { output: [], status: [], announce: [], board: 0, saved: 0 };
  const ctl = makeControlStub({
    // These tests say who polls; a window with no saved choice is covered by its own test.
    config: { meterCardOrder: [], boardCardOrder: [], hostPolling: false, ...config },
    appendOutput(text) { seen.output.push(text); },
    setMeterStatus(key, text, tone) { seen.status.push({ key, text, tone }); },
    announce(text) { seen.announce.push(text); },
    saveConfig() { seen.saved += 1; },
    refreshMeterBoard() { seen.board += 1; },
    // Drawing only; everything that decides what to draw is the real code.
    updateMeterCardUI() {}, resetMeterReadings() {}, _setMeterCardLayout() {}, appendMeterDebug() {}, updateMeterLastFrame() {},
    updateSnapshotMeterEl() {}, _updateGaugeScale() {}, _updateMeterGauges() {}, _drawMeterHistory() {},
    _updateSwrCardsForMeter() {}, _a11yOnSnapshot() {}, _fwOnReconnected() {},
  });
  return { ctl, seen };
}

const bothLive = (ctl) => until(() => {
  const a = ctl.meterRegistry.get(KEY_A);
  const b = ctl.meterRegistry.get(KEY_B);
  return a && b && [a, b].every((r) => r.connectionState === 'connected' && r.state && r.state.history.length >= 2 && r.hostView.averagingS !== null);
}, 'both meters live in the window');

describe('host polling is on unless it was switched off', () => {
  it('a window with no saved choice asks the host to poll', async () => {
    connectWindow();
    const { ctl } = makeWindow({ hostPolling: undefined });
    await ctl.setupHostPolling();
    assert.equal(ctl.hostPollingMode, 'host');
    assert.equal(core.hostPolling, true);
    await bothLive(ctl);
  });
});

describe('host polling switched off', () => {
  it('the window polls for itself, exactly as before', async () => {
    const { calls } = connectWindow();
    const { ctl } = makeWindow({ hostPolling: false });
    let scans = 0;
    ctl.connectMeter = async () => { scans += 1; };
    assert.equal(await ctl.setupHostPolling(), false);
    assert.equal(ctl.hostPollingMode, 'local');
    assert.equal(core.hostPolling, false);
    await until(() => calls.includes('get-serial-ports'), 'its own discovery scan');
    await until(() => scans >= 2, 'its own connects');
    assert.deepEqual([...ctl.meterRegistry.values()].map((r) => Boolean(r.isHosted)), [false, false]);
  });

  it('holds its own discovery back until the host has answered', async () => {
    const { calls } = connectWindow();
    const { ctl } = makeWindow({ hostPolling: true });
    const ready = ctl.setupHostPolling();
    assert.equal(ctl.hostPollingMode, 'pending');
    await ctl.scanAndSyncMeters({ allowAutoConnect: true });
    assert.equal(calls.includes('get-serial-ports'), false);
    await ready;
  });

  it('polls for itself if the host never answers', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let scans = 0;
    globalThis.window.electronAPI = {
      metersSubscribe: () => new Promise(() => {}),
      onMetersEvent() {},
      getSerialPorts: async () => { scans += 1; return { success: true, ports: [] }; },
    };
    const { ctl, seen } = makeWindow();
    const ready = ctl.setupHostPolling();
    await Promise.resolve();
    await Promise.resolve();
    t.mock.timers.tick(5000);
    assert.equal(await ready, false);
    assert.equal(ctl.hostPollingMode, 'local');
    assert.ok(seen.output.some((line) => /Could not ask the host/.test(line)));
    assert.equal(scans, 1);
  });

  it('a window without the new bridge methods just polls for itself', async () => {
    globalThis.window.electronAPI = { getSerialPorts: async () => ({ success: true, ports: [] }) };
    const { ctl } = makeWindow();
    assert.equal(await ctl.setupHostPolling(), false);
    assert.equal(ctl.hostPollingMode, 'local');
  });
});

describe('host polling on: the host computer\'s own window', () => {
  let ctl;
  let seen;
  let calls;
  beforeEach(async () => {
    ({ calls } = connectWindow());
    ({ ctl, seen } = makeWindow({ hostPolling: true, globalSampleIntervalMs: 20 }));
    assert.equal(await ctl.setupHostPolling(), true);
    await bothLive(ctl);
  });

  it('shows the host\'s meters and their readings without touching a port itself', async () => {
    assert.equal(ctl.hostPollingMode, 'host');
    assert.equal(ctl.hostIsThisComputer, true);
    const record = ctl.meterRegistry.get(KEY_A);
    assert.equal(record.isHosted, true);
    assert.equal(record.portPath, A);
    assert.equal(record.apiUid, meters[0].uid);
    assert.equal(record.elementRating, 100);
    assert.equal(record.state.maxPowerW, 200);
    assert.equal(record.elementProfiles.length, 8);
    assert.equal(Number.parseFloat(record.state.lastSnapshotRaw.inst), 48.2);
    assert.equal(record.state.history[record.state.history.length - 1].inst, 48.2);
    assert.equal(ctl.isConnected, true);
    assert.ok(ctl.activeMeterKey);
    assert.ok(seen.output.some((line) => /polled by the host/.test(line)));
    for (const channel of ['get-serial-ports', 'open-serial-port', 'write-serial']) {
      assert.equal(calls.includes(channel), false, `the window called ${channel}`);
    }
    assert.ok(seen.status.some((s) => s.key === KEY_A && /20ms polling active/.test(s.text)));
  });

  it('keeps receiving readings with no timer of its own', async () => {
    const record = ctl.meterRegistry.get(KEY_A);
    assert.equal(record.state.monitorTimer ?? null, null);
    const from = record.state.history.length;
    await until(() => record.state.history.length >= from + 5, 'more readings');
    ctl.stopMeterMonitoring(KEY_A, true);
    await sleep(60);
    const paused = record.state.history.length;
    await sleep(100);
    assert.equal(record.state.history.length, paused, 'paused cards stop updating');
    await ctl.startMeterMonitoring(KEY_A);
    await until(() => record.state.history.length > paused, 'readings after resuming');
  });

  it('answers reads from what the host said, with no request at all', async () => {
    calls.length = 0;
    assert.equal((await ctl.sendApiCommand(KEY_A, 'sys.id')).uid, meters[0].uid);
    assert.equal((await ctl.sendApiCommand(KEY_A, 'sys.nget')).dname, 'forward');
    assert.equal((await ctl.sendApiCommand(KEY_A, 'cfg.get', { key: 'bright' })).val, '7');
    assert.equal((await ctl.sendApiCommand(KEY_A, 'cfg.get', { key: 'avgw' })).val, '1.000');
    assert.equal((await ctl.sendApiCommand(KEY_A, 'pwr.info')).range, '2x');
    assert.match((await ctl.sendApiCommand(KEY_A, 'sys.fw')).fver, /2\.6\.8/);
    assert.match((await ctl.sendApiCommand(KEY_A, 'sys.cmds')).cmds, /pwr\.snap/);
    assert.equal((await ctl.sendApiCommand(KEY_A, 'pwr.get', { met: 'peak' })).value, (48.2 * 1.2).toFixed(6));
    assert.deepEqual(calls, []);
  });

  it('turns a setting change into a named request, and sees the result at once', async () => {
    const reply = await ctl.sendApiCommand(KEY_A, 'cfg.set', { key: 'range', val: 2 });
    assert.equal(reply.val, '2');
    assert.equal(meters[0].cfg.range, '2');
    assert.equal((await ctl.sendApiCommand(KEY_A, 'pwr.info')).range, '4x', 'the very next read has the new range');
    await ctl.sendApiCommand(KEY_A, 'cfg.set', { key: 'bright', val: '4' });
    assert.equal(meters[0].cfg.bright, '4');
    assert.equal((await ctl.sendApiCommand(KEY_A, 'sys.nset', { name: 'tower' })).dname, 'tower');
    assert.equal(meters[0].name, 'tower');
    await ctl.sendApiCommand(KEY_A, 'sys.save');
    await ctl.sendApiCommand(KEY_A, 'sys.rst');
    assert.ok(meters[0].commands().includes('sys.save'));
    assert.ok(meters[0].commands().includes('sys.rst'));
    assert.equal(calls.includes('write-serial'), false);
  });

  it('the existing settings code works unchanged on a hosted meter', async () => {
    await ctl.applyCfgValue(KEY_A, 'avgw', '2.5');
    assert.equal(Number(meters[0].cfg.avgw), 2.5);
    await until(() => core.meters.get(KEY_A).averagingS === 2.5, 'the host to know');
    assert.equal(await ctl.refreshCfgAvgw(KEY_A, { quiet: true }), '2.500');
  });

  it('passes the meter\'s own refusal through with its code', async () => {
    delete meters[0].cfg.bright;
    await assert.rejects(ctl.sendApiCommand(KEY_A, 'cfg.set', { key: 'bright', val: 3 }), { code: 'ERR_BAD_ENUM' });
  });

  it('starts a firmware update from the card: the host sends the meter to update mode and steps aside', async () => {
    const record = ctl.meterRegistry.get(KEY_A);
    record.state.fwUpdate = { stage: 'entering-dfu', version: '9.9.9' };
    await ctl._fwEnterDfu(KEY_A);
    assert.equal(meters[0].commands().filter((c) => c === 'sys.dfu').length, 1);
    assert.equal(sim.serialManager.isOpen(A), false, 'the port is free for the update');
    assert.equal(record.connectionState, 'updating');
    assert.equal(record.state.fwUpdate.dfuSent, true);
    assert.equal(core.meters.get(KEY_A).state, 'released');
    assert.equal(ctl.meterRegistry.get(KEY_B).connectionState, 'connected', 'the other meter carries on');

    // Update mode, then flashed and restarted: the card comes back by itself.
    sim.serialManager.unplug(A);
    await sleep(100);
    assert.equal(ctl.meterRegistry.get(KEY_A), record, 'its card stays while it is away');
    assert.equal(record.connectionState, 'updating');
    record.connectionState = 'available'; // what the card's update steps do once the upload is done
    sim.serialManager.replug(A);
    const found = await ctl._fwFindReturnedMeter({ key: KEY_A, serialNumber: record.serialNumber });
    assert.equal(found, null, 'not back yet');
    await until(() => record.connectionState === 'connected', 'the meter to return');
    assert.equal(await ctl._fwFindReturnedMeter({ key: KEY_A, serialNumber: record.serialNumber }), record);
  });

  it('keeps the card of an update this window started when the host stops listing the meter, and drops a bystander\'s', async () => {
    core.meters.opts.dfuGoneMs = 60;
    const mine = ctl.meterRegistry.get(KEY_A);
    mine.state.fwUpdate = { stage: 'entering-dfu', version: '9.9.9' };
    await ctl._fwEnterDfu(KEY_A);
    await core.meters.enterDfu(KEY_B); // started from somewhere else
    await until(() => ctl.meterRegistry.get(KEY_B).connectionState === 'updating', 'the other card to show it');
    sim.serialManager.unplug(A);
    sim.serialManager.unplug(B);
    await until(() => core.meters.list().length === 0, 'the host to stop listing both');
    await until(() => !ctl.meterRegistry.has(KEY_B), 'the bystander\'s card to go');
    assert.equal(ctl.meterRegistry.get(KEY_A), mine, 'this window\'s update keeps its card');
  });

  it('"Enter DFU mode" by hand waits for the host, remembers the meter, and finds it again afterwards', async () => {
    globalThis.window.confirm = () => true;
    const record = ctl.meterRegistry.get(KEY_A);
    await ctl.enterDfuForUpdate(KEY_A);
    assert.equal(core.meters.get(KEY_A).state, 'released');
    assert.deepEqual(ctl._dfuMeterIdentity, { key: KEY_A, serialNumber: record.serialNumber });
    assert.ok(seen.status.some((s) => s.key === KEY_A && /sys\.dfu sent/.test(s.text)));
    await until(() => record.connectionState === 'updating', 'the card to show it');

    // The Firmware tab's wait, with nothing known about which meter it was.
    sim.serialManager.unplug(A);
    await sleep(60);
    const wait = ctl._fwWaitForMeterReturn({}, 3000, 20);
    assert.equal(await ctl._fwFindReturnedMeter({}), null, 'the other, untouched meter is not mistaken for it');
    sim.serialManager.replug(A);
    assert.equal(await wait, record);
  });

  it('the plain "enter update mode" command goes the same way', async () => {
    await ctl.sendApiCommand(KEY_A, 'sys.dfu');
    assert.equal(core.meters.get(KEY_A).state, 'released');
    await until(() => ctl.meterRegistry.get(KEY_A).connectionState === 'updating', 'the card to show it');
  });

  it('changes the refresh rate on the host, for everyone, and remembers it', async () => {
    ctl._applyGlobalTimingMs(500, { persist: true });
    await until(() => core.meters.rateMs === 500, 'the host rate');
    await until(() => ctl.meterRegistry.get(KEY_A).state.pollIntervalMs === 500, 'the card to show it');
    assert.equal(ctl._getGlobalTimingMs(), 500);
    assert.equal(ctl.config.globalSampleIntervalMs, 500);
    assert.equal(ctl.config.globalApiPacingMs, undefined, 'command pacing is no longer tied to the refresh rate');
    assert.ok(seen.saved >= 1);
  });

  it('Disconnect and Connect on a card ask the host', async () => {
    await ctl.disconnectMeter(KEY_B);
    assert.equal(ctl.meterRegistry.get(KEY_B).connectionState, 'disconnected');
    assert.equal(core.meters.get(KEY_B).state, 'disconnected');
    assert.equal(sim.serialManager.isOpen(B), false);
    assert.equal(ctl.meterRegistry.get(KEY_A).connectionState, 'connected');
    await ctl.connectMeter(KEY_B, { autoConnect: true });
    assert.equal(core.meters.get(KEY_B).state, 'disconnected', 'the window\'s own auto-connect does nothing');
    await ctl.connectMeter(KEY_B);
    await until(() => ctl.meterRegistry.get(KEY_B).connectionState === 'connected', 'the card to reconnect');
  });

  it('removes a card when the meter is unplugged and adds it back when it returns', async () => {
    sim.serialManager.unplug(B);
    await until(() => !ctl.meterRegistry.has(KEY_B), 'the card to go');
    assert.ok(seen.output.some((line) => line === `Meter removed: ${B}`));
    sim.serialManager.replug(B);
    await until(() => ctl.meterRegistry.get(KEY_B)?.connectionState === 'connected', 'the card to return');
  });

  it('shows a meter that reboots as available, keeps its history, then reconnects', async () => {
    const record = ctl.meterRegistry.get(KEY_A);
    const had = record.state.history.length;
    sim.serialManager.openPorts.delete(A);
    sim.serialManager.emit('close', { portPath: A });
    await until(() => record.connectionState !== 'connected', 'the card to notice');
    assert.equal(record.state.monitorActive, false);
    await until(() => record.connectionState === 'connected' && record.state.monitorActive, 'the card to reconnect');
    assert.ok(record.state.history.length >= had);
    assert.equal(ctl.meterRegistry.get(KEY_A), record, 'the same card');
  });

  it('a raw command still goes to the port as typed', async () => {
    const input = { value: 'proto=2 type=cmd cmd=sys.fw req=900' };
    document.getElementById = (id) => (id.endsWith('-raw-command') ? input : null);
    ctl.writeSerialData = (portPath, data) => window.electronAPI.writeSerial(portPath, data);
    await ctl.sendRawMeterCommand(KEY_A);
    assert.ok(calls.includes('open-serial-port'));
    await until(() => meters[0].frames.some((f) => f.cmd === 'sys.fw' && f.req), 'the frame to reach the meter');
    assert.equal(sim.serialManager.openCount.get(A), 1, 'the port is shared, not reopened');
  });

  it('turning host polling off hands the meters back to the window', async () => {
    ctl.connectMeter = async () => {};
    assert.equal(await ctl.setHostPolling(false), true);
    assert.equal(ctl.config.hostPolling, false);
    await until(() => ctl.hostPollingMode === 'local', 'local mode');
    await until(() => calls.includes('get-serial-ports'), 'its own scan');
    await until(() => ctl.meterRegistry.size === 2, 'its own records');
    assert.deepEqual([...ctl.meterRegistry.values()].map((r) => Boolean(r.isHosted)), [false, false]);
    assert.equal(core.hostPolling, false);
  });
});

describe('host polling switched on while the window is polling for itself', () => {
  it('lets go of its own ports and follows the host', async () => {
    const { calls } = connectWindow();
    const { ctl } = makeWindow();
    await ctl.setupHostPolling();
    // A meter this window opened itself, the old way.
    await window.electronAPI.openSerialPort(A, 115200);
    const own = ctl.upsertMeterRecord(KEY_A, { path: A });
    own.connectionState = 'connected';
    own.state = ctl.createMeterState();
    assert.equal(core.hub.isOpenFor('local', A), true);

    assert.equal(await ctl.setHostPolling(true), true);
    await bothLive(ctl);
    assert.equal(ctl.meterRegistry.get(KEY_A).isHosted, true);
    assert.notEqual(ctl.meterRegistry.get(KEY_A), own);
    assert.equal(core.hub.isOpenFor('local', A), false, 'the window no longer holds the port');
    assert.ok(calls.includes('close-serial-port'));
  });
});

describe('host polling on: a browser on the network', () => {
  beforeEach(async () => { await core.setHostPolling(true); });

  it('view only: watches, and is told why a change was refused', async () => {
    connectWindow({ remote: true, permissions: {} });
    const { ctl, seen } = makeWindow({ hostPolling: false, globalSampleIntervalMs: 777 });
    assert.equal(await ctl.setupHostPolling(), true, 'follows the host whatever its own saved setting says');
    assert.equal(ctl.hostIsThisComputer, false);
    await bothLive(ctl);
    assert.equal(core.meters.rateMs, 20, 'a browser\'s saved rate is not pushed to the host');

    await assert.rejects(ctl.sendApiCommand(KEY_A, 'cfg.set', { key: 'bright', val: 3 }), (error) => {
      assert.equal(error.code, 'NOT_ALLOWED');
      assert.match(error.message, /changing meter settings/i);
      return true;
    });
    await assert.rejects(ctl.sendApiCommand(KEY_A, 'sys.rst'), { code: 'NOT_ALLOWED' });
    assert.equal(meters[0].cfg.bright, '7');
    await assert.rejects(ctl._fwEnterDfu(KEY_A), /updating firmware/i, 'a firmware update stops with the reason');
    globalThis.window.confirm = () => true;
    await ctl.systemDfu(KEY_A);
    assert.ok(seen.status.some((s) => s.key === KEY_A && s.tone === 'error' && /DFU failed: .*updating firmware/i.test(s.text)), 'so does Enter DFU mode by hand');
    assert.equal(ctl._dfuMeterIdentity, null);
    assert.equal(ctl.meterRegistry.get(KEY_A).connectionState, 'connected');
    assert.equal(meters[0].commands().includes('sys.dfu'), false);

    await ctl.disconnectMeter(KEY_A);
    assert.equal(ctl.meterRegistry.get(KEY_A).connectionState, 'connected');
    assert.ok(seen.status.some((s) => s.key === KEY_A && s.tone === 'warning' && /changing meter settings/i.test(s.text)));

    ctl._applyGlobalTimingMs(500, { persist: true });
    await until(() => seen.output.some((line) => /Refresh rate not changed/.test(line)), 'the refusal to be shown');
    assert.equal(core.meters.rateMs, 20);
    assert.equal(await ctl.setHostPolling(false), false, 'only the host computer can change who polls');
    assert.equal(core.hostPolling, true);
  });

  it('with the switch on, a change goes through and every viewer sees it', async () => {
    connectWindow({ remote: true, permissions: { meterSettings: true } });
    const { ctl } = makeWindow();
    await ctl.setupHostPolling();
    await bothLive(ctl);
    await ctl.sendApiCommand(KEY_A, 'cfg.set', { key: 'range', val: 0 });
    assert.equal(meters[0].cfg.range, '0');
    assert.equal(core.meters.get(KEY_A).range.label, '1x');
    ctl._applyGlobalTimingMs(250, { persist: true });
    await until(() => ctl._getGlobalTimingMs() === 250, 'the new rate');
    assert.equal(ctl.config.globalSampleIntervalMs, undefined, 'the host\'s rate is not saved as this browser\'s own');
  });

  it('a viewer that joins late is given the recent readings, on its own clock', async () => {
    await until(() => core.meters.history(KEY_A).length >= 10, 'the host to have history');
    connectWindow({ remote: true, permissions: {} });
    const { ctl } = makeWindow();
    const realNow = Date.now;
    Date.now = () => realNow() + 3600_000; // this viewer's clock is an hour ahead
    try {
      await ctl.setupHostPolling();
      await until(() => ctl.meterRegistry.get(KEY_A)?.state?.history.length >= 10, 'the backfill');
      const history = ctl.meterRegistry.get(KEY_A).state.history;
      const newest = history[history.length - 1].t;
      assert.ok(Math.abs(newest - Date.now()) < 2000, 'the newest point is "now" for this viewer');
      for (let i = 1; i < history.length; i += 1) assert.ok(history[i].t >= history[i - 1].t);
    } finally {
      Date.now = realNow;
    }
  });

  it('follows the host when polling is turned off there', async () => {
    connectWindow({ remote: true, permissions: {} });
    const { ctl, seen } = makeWindow();
    ctl.connectMeter = async () => {};
    await ctl.setupHostPolling();
    await bothLive(ctl);
    await core.setHostPolling(false);
    await until(() => ctl.hostPollingMode === 'local', 'local mode');
    assert.ok(seen.output.some((line) => /stopped polling/.test(line)));
    await until(() => ctl.meterRegistry.size === 2 && [...ctl.meterRegistry.values()].every((r) => !r.isHosted), 'its own records');
  });
});

describe('demo mode while the host polls', () => {
  const demoCards = (ctl) => [...ctl.meterRegistry.values()].filter((r) => r.isHostedDemo);
  const demoLive = (ctl) => until(() => {
    const cards = demoCards(ctl);
    return cards.length === 2 && cards.every((r) => r.connectionState === 'connected' && r.state && r.state.history.length >= 2) ? cards : null;
  }, 'both demo cards live');

  it('the host window\'s Demo mode switch shows the host\'s demo meters, to a browser too', async () => {
    connectWindow();
    const { ctl } = makeWindow({ hostPolling: true });
    await ctl.setupHostPolling();
    await bothLive(ctl);
    assert.equal(ctl.setDemoMode(true), true);
    const cards = await demoLive(ctl);
    await until(() => cards.every((r) => r.hostView.name), 'the demo meters\' names');
    assert.deepEqual(cards.map((r) => [r.key, r.friendlyName]), [['demo:steady', 'Demo Steady'], ['demo:voice', 'Demo Voice']]);
    assert.ok(cards.every((r) => r.isHosted && !r.isDemo), 'they are the host\'s, not this window\'s own');
    assert.equal((await ctl.sendApiCommand('demo:steady', 'sys.id')).dname, 'Demo Steady', 'the name the card is given after connecting');
    assert.equal(ctl.config.demoMode, true);
    assert.equal(core.meters.demo, true);
    assert.equal(ctl.meterRegistry.size, 4);

    // A setting on a demo meter goes to the host like any other.
    await ctl.sendApiCommand('demo:steady', 'cfg.set', { key: 'range', val: 2 });
    assert.equal(core.meters.get('demo:steady').range.label, '4x');

    connectWindow({ remote: true, permissions: {} });
    const browser = makeWindow();
    await browser.ctl.setupHostPolling();
    await demoLive(browser.ctl);
    assert.equal(browser.ctl.setDemoMode(false), false, 'a browser cannot turn the host\'s demo off');
    assert.ok(browser.seen.output.some((line) => /set on the host computer/.test(line)));
    assert.equal(core.meters.demo, true);
  });

  it('a host window that had demo mode on carries it over, and puts its own demo meters away', async () => {
    connectWindow();
    const { ctl } = makeWindow({ demoMode: true });
    ctl.connectMeter = async () => {};
    ctl._autoQueryMeterOnConnect = () => {};
    await ctl.setupHostPolling();
    await until(() => [...ctl.meterRegistry.values()].filter((r) => r.isDemo).length === 2, 'its own demo meters');
    assert.equal(await ctl.setHostPolling(true), true);
    await until(() => demoCards(ctl).length === 2, 'the host\'s demo meters');
    assert.equal([...ctl.meterRegistry.values()].filter((r) => r.isDemo).length, 0);
    assert.equal(core.meters.demo, true);

    assert.equal(await ctl.setHostPolling(false), true);
    await until(() => ctl.hostPollingMode === 'local', 'local mode');
    await until(() => [...ctl.meterRegistry.values()].filter((r) => r.isDemo).length === 2, 'its own demo meters again');
    assert.equal(demoCards(ctl).length, 0);
    ctl.setDemoMode(false); // stops this window's own demo timers
  });
});

describe('host polling: staying in step with the host', () => {
  it('the host window\'s saved refresh rate is carried to the host, not overwritten by it', async () => {
    connectWindow();
    const { ctl } = makeWindow({ hostPolling: true, globalSampleIntervalMs: 500 });
    await ctl.setupHostPolling();
    await until(() => core.meters.rateMs === 500, 'the saved rate to reach the host');
    await until(() => ctl._getGlobalTimingMs() === 500, 'the window to show it');
    assert.equal(ctl.config.globalSampleIntervalMs, 500);
  });

  it('a scan that was under way when the host took over adds nothing and opens nothing', async () => {
    const { api } = connectWindow();
    const { ctl } = makeWindow();
    ctl._autoQueryMeterOnConnect = () => {};
    await ctl.setupHostPolling();
    assert.equal(ctl.hostPollingMode, 'local');

    // The next scan's port list is held back until the host has taken over.
    const realList = api.getSerialPorts;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    api.getSerialPorts = async () => { const result = await realList(); await held; return result; };
    const scan = ctl.scanAndSyncMeters({ allowAutoConnect: true });
    assert.equal(await ctl.setHostPolling(true), true);
    await until(() => ctl.hostPollingMode === 'host', 'host mode');
    release();
    await scan;
    await bothLive(ctl);
    assert.deepEqual([...ctl.meterRegistry.values()].map((r) => r.isHosted), [true, true]);
    await until(() => !core.hub.isOpenFor('local', A) && !core.hub.isOpenFor('local', B), 'the window to hold no port');
  });

  it('a connect that finishes after the host took over gives its port back', async () => {
    const { api } = connectWindow();
    const { ctl } = makeWindow();
    ctl._autoQueryMeterOnConnect = () => {};
    const realOpen = api.openSerialPort;
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let opened = 0;
    api.openSerialPort = async (...args) => { await held; const result = await realOpen(...args); if (result.success) opened += 1; return result; };
    await ctl.setupHostPolling();
    await until(() => ctl.meterRegistry.size === 2, 'its own cards');
    assert.equal(await ctl.setHostPolling(true), true);
    await until(() => ctl.hostPollingMode === 'host', 'host mode');
    release();
    await bothLive(ctl);
    await until(() => opened >= 1, 'the late connect to open its port');
    await until(() => !core.hub.isOpenFor('local', A) && !core.hub.isOpenFor('local', B), 'the window to give the port back');
    await sleep(100);
    assert.equal(core.hub.isOpenFor('local', A), false, 'and it stays given back');
    assert.equal(core.hub.isOpenFor('local', B), false);
    assert.deepEqual([...ctl.meterRegistry.values()].map((r) => r.isHosted), [true, true]);
  });

  it('notices news it never received and asks the host for the whole picture again', async () => {
    connectWindow({ remote: true, permissions: {} });
    const { ctl, seen } = makeWindow();
    let listening = true;
    await core.setHostPolling(true);
    await ctl.setupHostPolling();
    await bothLive(ctl);
    assert.equal(ctl._hostCheckFresh(), false, 'nothing to do while readings arrive');
    const board = seen.board;

    // Out of reach: a meter is unplugged and nothing tells this browser.
    const handler = ctl._hostOnEvent;
    ctl._hostOnEvent = function(event) { if (listening) handler.call(this, event); };
    listening = false;
    sim.serialManager.unplug(A);
    await until(() => core.meters.get(KEY_A) === null, 'the host to drop the meter');
    assert.ok(ctl.meterRegistry.has(KEY_A), 'the browser has not heard');
    listening = true;
    assert.equal(ctl._hostCheckFresh(Date.now() + 6000), true, 'a meter that should be reading has gone quiet');
    await until(() => !ctl.meterRegistry.has(KEY_A), 'the card to go');
    assert.equal(ctl.meterRegistry.get(KEY_B).connectionState, 'connected');
    assert.ok(seen.board > board);

    // A routine check with nothing changed leaves the board alone.
    const settled = seen.board;
    assert.equal(ctl._hostCheckFresh(Date.now() + 61000), true);
    await until(() => !ctl._hostResyncing, 'the check to finish');
    assert.equal(seen.board, settled);

    // The host stops polling and nothing tells this browser.
    listening = false;
    await core.setHostPolling(false);
    listening = true;
    assert.equal(ctl.hostPollingMode, 'host');
    assert.equal(ctl._hostCheckFresh(Date.now() + 61000), true);
    await until(() => ctl.hostPollingMode === 'local', 'the browser to take the polling back');
  });

  it('a board redraw that was declined (a control in use) is tried again until every meter has its card', async () => {
    connectWindow();
    const { ctl } = makeWindow({ hostPolling: true });
    // A stand-in board: it draws a card per meter, unless a control on it is in use.
    const drawn = new Set();
    let inUse = false;
    let asked = 0;
    ctl.refreshMeterBoard = () => {
      asked += 1;
      if (inUse) return;
      drawn.clear();
      for (const key of ctl.meterRegistry.keys()) drawn.add(`meter-card-${ctl.meterSafeId(key)}`);
    };
    document.getElementById = (id) => (id === 'meter-board' || drawn.has(id) ? {} : null);
    document.querySelectorAll = () => [...drawn];
    try {
      await ctl.setupHostPolling();
      await bothLive(ctl);
      assert.equal(drawn.size, 2);
      const settled = asked;
      await sleep(700);
      assert.equal(asked, settled, 'no redraws while the board is in step');

      inUse = true;
      core.setHostDemo(true);
      await until(() => ctl.meterRegistry.size === 4, 'the demo meters to be listed');
      await sleep(400);
      assert.equal(drawn.size, 2, 'not drawn under the user\'s hands');
      inUse = false;
      await until(() => drawn.size === 4, 'the cards to be drawn once the control is let go');

      inUse = true;
      core.setHostDemo(false);
      await until(() => ctl.meterRegistry.size === 2, 'the demo meters to go');
      inUse = false;
      await until(() => drawn.size === 2, 'the left-over cards to be taken away');
      const quiet = asked;
      await sleep(700);
      assert.equal(asked, quiet, 'and the retrying stops');
    } finally {
      document.querySelectorAll = () => [];
    }
  });

  it('who polls cannot be changed while a firmware update is running', async () => {
    connectWindow();
    const { ctl, seen } = makeWindow();
    ctl.connectMeter = async () => {};
    await ctl.setupHostPolling();
    ctl.isUploading = true;
    assert.equal(await ctl.setHostPolling(true), false);
    assert.equal(core.hostPolling, false);
    assert.ok(seen.output.some((line) => /firmware update is running/.test(line)));
    ctl.isUploading = false;
    assert.equal(await ctl.setHostPolling(true), true);
  });
});

describe('answering reads (pure)', () => {
  const view = {
    key: KEY_A, name: 'bench', uid: 'ABC', protocolVersion: '1', commands: ['pwr.snap', 'sys.id'],
    element: { elem: 2, etype: '100ua', eval: 250 }, range: { cfg: 2, multiplier: 4, label: '4x' },
    elementProfiles: [{ elem: 1, eval: 100, etype: '30ua' }, { elem: 2, eval: 250, etype: '100ua' }],
    brightness: 5, averagingS: 2, firmware: { raw: 'FW:_2.6.8', version: '2.6.8' },
  };
  const reading = { t: 1, inst: 1.5, avg: 1.25, peak: 3, max: 4, min: 0.5, dev: 0.1, pvolt: 1650.129, svolt: 4.96 };

  it('builds a snapshot the existing decoder reads back exactly', () => {
    const resp = P._hostAnswerRead(view, reading, 'pwr.snap');
    assert.equal(resp.d, '1.500000,1.250000,3.000000,4.000000,0.500000,0.100000,1650.13,5.0');
    assert.deepEqual([resp.proto, resp.elem, resp.etype, resp.eval, resp.range], ['1', '2', '100ua', '250.000', '4x']);
    const decoded = globalThis.window.DWMProtocol.decodeSnapshot(resp);
    assert.equal(decoded.peak, 3);
    assert.equal(decoded.maxPowerW, 1000);
  });

  it('answers element and setting reads', () => {
    const profiles = P._hostAnswerRead(view, reading, 'cfg.elems');
    assert.deepEqual([profiles.e1v, profiles.e1t, profiles.e2v, profiles.e2t], ['100.000', '30ua', '250.000', '100ua']);
    assert.deepEqual(P._hostAnswerRead(view, reading, 'cfg.elem', { elem: 1 }), { proto: '1', type: 'resp', status: 'ok', cmd: 'cfg.elem', elem: '1', eval: '100.000000', etype: '30ua' });
    assert.equal(P._hostAnswerRead(view, reading, 'cfg.get', { key: 'range' }).val, '2');
    assert.equal(P._hostAnswerRead(view, reading, 'cfg.get', { key: 'eval', elem: 1 }).val, '100.000000');
    assert.equal(P._hostAnswerRead(view, reading, 'cfg.get', { key: 'etype' }).val, '100ua');
    assert.throws(() => P._hostAnswerRead(view, reading, 'cfg.get', { key: 'nope' }), { code: 'ERR_BAD_ENUM' });
    assert.throws(() => P._hostAnswerRead(view, reading, 'cfg.elem', { elem: 7 }), { code: 'ERR_VALUE_RANGE' });
  });

  it('says so when the host has no reading yet, and leaves writes to the host', () => {
    assert.throws(() => P._hostAnswerRead(view, null, 'pwr.snap'), { code: 'ERR_NO_READING' });
    for (const command of ['cfg.set', 'sys.nset', 'sys.save', 'sys.rst', 'sys.dfu', 'made.up']) {
      assert.equal(P._hostAnswerRead(view, reading, command, {}), null, command);
    }
  });
});
