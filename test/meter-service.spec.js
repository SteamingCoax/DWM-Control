'use strict';
// lib/core/meter-service.js: the Meter Host's own poller, against simulated meters.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dwmCore = require('dwm-core');
const { SerialHub } = require('../lib/core/serial-hub');
const { MeterService, buildMeterKey } = require('../lib/core/meter-service');
const { SimMeter, SimSerialManager } = require('./helpers/sim-meter');

const A = '/dev/ttyACM0';
const B = '/dev/ttyACM1';
const KEY_A = `port:${A}`;
const KEY_B = `port:${B}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(check, what, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) assert.fail(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

let service;
let hub;
let manager;
let meters;

function setup(meterOptions = [{ path: A }], serviceOptions = {}) {
  meters = meterOptions.map((options) => new SimMeter(options));
  manager = new SimSerialManager(meters);
  hub = new SerialHub({
    serialManager: manager,
    listPorts: async () => manager.listPorts(),
    isMeterPort: dwmCore.isDwmPort,
    frameGapMs: 1,
    replyWaitMs: 80,
    listCacheMs: 0,
  });
  service = new MeterService({
    hub, dwmCore, scanMs: 20, rateMs: 10, pacingMs: 0, timeoutMs: 120, probeTimeoutMs: 120, ...serviceOptions,
  });
  return meters[0];
}

const connected = (key = KEY_A) => until(() => {
  const view = service.get(key);
  return view && view.state === 'connected' && view.reading && view.name ? view : null;
}, `${key} to connect and read`);

afterEach(async () => {
  if (service) await service.stop();
  if (hub) await hub.dispose();
  service = null;
  hub = null;
});

describe('meter service: finding and connecting', () => {
  it('needs nothing from Electron', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'core', 'meter-service.js'), 'utf8');
    assert.deepEqual([...source.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]), ['events', './demo-meter']);
    const demo = fs.readFileSync(path.join(__dirname, '..', 'lib', 'core', 'demo-meter.js'), 'utf8');
    assert.deepEqual([...demo.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]), ['events', './sim-meter']);
  });

  it('keys a meter by what is stable about it', () => {
    assert.equal(buildMeterKey({ path: '/dev/cu.usbmodem3975356A30331' }), 'usbmodem:3975356A30331');
    assert.equal(buildMeterKey({ path: 'COM7', pnpId: 'USB\\VID_0483&PID_A59C\\3975356A3033' }), 'usbserial:3975356A3033');
    assert.equal(buildMeterKey({ path: 'COM7', pnpId: 'USB\\VID_0483&PID_A59C\\6&1', serialNumber: '3975356A3033' }), 'port:COM7');
    assert.equal(buildMeterKey({ path: A, pnpId: 'usb-STMicroelectronics_DWM_V2_ComPort_39-if00' }), KEY_A);
  });

  it('connects with nobody watching, reads the meter\'s facts and starts polling', async () => {
    const meter = setup([{ path: A, name: 'bench', watts: 20 }]);
    service.start();
    await connected();
    await until(() => service.get(KEY_A).averagingS === 1 && service.get(KEY_A).brightness === 7, 'settings to be read');
    const view = service.get(KEY_A);
    assert.equal(view.name, 'bench');
    assert.equal(view.uid, meter.uid);
    assert.equal(view.portPath, A);
    assert.deepEqual(view.element, { elem: 1, etype: '30ua', eval: 100 });
    assert.equal(view.range.label, '2x');
    assert.equal(view.maxPowerW, 200);
    assert.equal(view.elementProfiles.length, 8);
    assert.ok(service.get(KEY_A).commands.includes('pwr.snap'));
    assert.equal(view.reading.inst, 20);
    assert.equal(view.reading.peak, 24);
    assert.ok(Number.isFinite(view.reading.t));
  });

  it('polls with pwr.snap only once the first reads are done', async () => {
    const meter = setup();
    service.start();
    await connected();
    await until(() => service.get(KEY_A).firmware !== null, 'first reads');
    await sleep(30);
    const from = meter.frames.length;
    await until(() => meter.frames.length - from >= 3, 'more polls');
    const later = meter.frames.slice(from).map((f) => f.cmd);
    assert.deepEqual([...new Set(later)], ['pwr.snap']);
  });

  it('handles several meters, each with its own readings', async () => {
    setup([{ path: A, name: 'one', watts: 5 }, { path: B, name: 'two', watts: 50 }]);
    service.start();
    const [a, b] = await Promise.all([connected(KEY_A), connected(KEY_B)]);
    assert.equal(a.reading.inst, 5);
    assert.equal(b.reading.inst, 50);
    assert.deepEqual(service.list().map((m) => m.name).sort(), ['one', 'two']);
  });

  it('announces meters, facts and readings as events', async () => {
    setup();
    const seen = { meters: 0, meter: 0, reading: [] };
    service.on('meters', (list) => { seen.meters += 1; seen.last = list; });
    service.on('meter', () => { seen.meter += 1; });
    service.on('reading', (event) => seen.reading.push(event));
    service.start();
    await connected();
    await until(() => seen.reading.length >= 3, 'readings');
    assert.ok(seen.meters >= 1);
    assert.equal(seen.last[0].key, KEY_A);
    assert.ok(seen.meter >= 2);
    assert.equal(seen.reading[0].key, KEY_A);
    assert.equal(seen.reading[0].reading.inst, 12.5);
  });

  it('leaves a meter that does not answer the API alone', async () => {
    const meter = setup();
    meter.silent = true;
    service.start();
    const view = await until(() => (service.get(KEY_A)?.state === 'not-configured' ? service.get(KEY_A) : null), 'not-configured');
    assert.match(view.lastError, /API probe/);
    const frames = meter.frames.length;
    await sleep(120);
    assert.equal(meter.frames.length, frames, 'no further traffic');
    assert.equal(manager.isOpen(A), false);
  });

  it('remembers a proto=1 meter and keeps reading it', async () => {
    const meter = setup();
    const original = meter.handle.bind(meter);
    meter.handle = (line) => {
      if (line.startsWith('proto=2')) {
        original(line);
        const req = (line.match(/ req=(\d+)/) || [])[1];
        return `proto=1 type=err status=error cmd=${line.match(/cmd=(\S+)/)[1]} req=${req} code=ERR_BAD_FRAME msg=bad_frame`;
      }
      return original(line).replace(/^proto=2/, 'proto=1');
    };
    service.start();
    const view = await connected();
    await until(() => service.get(KEY_A).protocolVersion === '1', 'proto 1');
    assert.equal(view.reading.inst, 12.5);
  });
});

describe('meter service: readings kept for viewers', () => {
  it('keeps recent readings, oldest first, and drops old ones', async () => {
    setup([{ path: A }], { historyKeepMs: 150 });
    service.start();
    await connected();
    await sleep(450);
    const history = service.history(KEY_A);
    assert.ok(history.length >= 3, `${history.length} samples`);
    for (let i = 1; i < history.length; i += 1) assert.ok(history[i].t >= history[i - 1].t);
    assert.ok(history[history.length - 1].t - history[0].t <= 150);
    assert.ok(service.history(KEY_A, 50).length < history.length);
    assert.deepEqual(service.history('nope'), []);
  });

  it('never keeps more than the sample limit', async () => {
    setup([{ path: A }], { historyMaxSamples: 5 });
    service.start();
    await connected();
    await until(() => service.history(KEY_A).length === 5, 'five samples');
    await sleep(100);
    assert.equal(service.history(KEY_A).length, 5);
  });

  it('hands a new viewer everything at once', async () => {
    setup();
    service.start();
    await connected();
    await until(() => service.history(KEY_A).length >= 2, 'two samples');
    const snapshot = service.snapshot();
    assert.equal(snapshot.running, true);
    assert.equal(snapshot.rateMs, 10);
    assert.equal(snapshot.meters.length, 1);
    assert.ok(snapshot.history[KEY_A].length >= 2);
    snapshot.meters[0].element.eval = 1;
    assert.equal(service.get(KEY_A).element.eval, 100, 'viewers get copies');
  });

  it('changes how often it reads, within limits, for every meter', async () => {
    const meter = setup([{ path: A }], { rateMs: 200 });
    const rates = [];
    service.on('rate', (ms) => rates.push(ms));
    service.start();
    await connected();
    assert.equal(service.setRate(1), 10);
    assert.equal(service.setRate(999999), 2000);
    assert.equal(service.setRate(10), 10);
    assert.equal(service.setRate('nonsense'), 100);
    service.setRate(10);
    assert.deepEqual(rates, [10, 2000, 10, 100, 10]);
    const from = meter.frames.filter((f) => f.cmd === 'pwr.snap').length;
    await until(() => meter.frames.filter((f) => f.cmd === 'pwr.snap').length - from >= 4, 'readings at the new rate', 1200);
  });
});

describe('meter service: meters coming and going', () => {
  it('drops an unplugged meter and picks it up again when it returns', async () => {
    setup();
    const lists = [];
    service.on('meters', (list) => lists.push(list.map((m) => m.key)));
    service.start();
    await connected();
    manager.unplug(A);
    await until(() => service.list().length === 0, 'the meter to go');
    manager.replug(A);
    const view = await connected();
    assert.equal(view.state, 'connected');
    assert.deepEqual(lists, [[KEY_A], [], [KEY_A]]);
  });

  it('reconnects a meter that rebooted without leaving USB', async () => {
    setup();
    service.start();
    await connected();
    const opens = manager.openCount.get(A);
    manager.openPorts.delete(A);
    manager.emit('close', { portPath: A });
    await until(() => manager.openCount.get(A) > opens, 'a reopen');
    await connected();
    assert.equal(service.list().length, 1);
  });

  it('rebuilds the connection after a run of unanswered polls', async () => {
    const meter = setup();
    service.start();
    await connected();
    const opens = manager.openCount.get(A);
    meter.silent = true;
    await until(() => service.get(KEY_A).state !== 'connected', 'the service to notice', 4000);
    meter.silent = false;
    await until(() => manager.openCount.get(A) > opens && service.get(KEY_A).state === 'connected', 'a reconnect', 4000);
  });

  it('stops cleanly: ports closed, nothing listed, no more polling', async () => {
    const meter = setup();
    service.start();
    await connected();
    await service.stop();
    assert.equal(manager.isOpen(A), false);
    assert.deepEqual(service.list(), []);
    assert.equal(hub.hasClient('meter-service'), false);
    const frames = meter.frames.length;
    await sleep(80);
    assert.equal(meter.frames.length, frames);
  });

  it('shares the port with another hub client instead of taking it over', async () => {
    const meter = setup();
    const got = [];
    hub.attachClient('window', { isLocal: true, send: (channel, payload) => got.push(payload.data) });
    await hub.open('window', A, 115200);
    service.start();
    await connected();
    assert.equal(manager.openCount.get(A), 1, 'opened once for both');
    await hub.write('window', A, 'proto=2 type=cmd cmd=sys.fw req=7\r\n');
    await until(() => got.some((text) => /cmd=sys\.fw req=7 /.test(text)), 'the window\'s own reply');
    assert.ok(!got.some((text) => /cmd=pwr\.snap/.test(text)), 'the window is not sent the service\'s replies');
    await service.stop();
    assert.equal(manager.isOpen(A), true, 'the other client still holds it');
    assert.ok(meter.frames.length > 0);
  });
});

describe('meter service: what viewers may ask for', () => {
  it('changes a setting on the meter and reports the new facts', async () => {
    const meter = setup();
    service.start();
    await connected();
    const changes = [];
    service.on('meter', (view) => changes.push(view));
    assert.equal(await service.setConfig(KEY_A, 'range', 2), '2');
    assert.equal(meter.cfg.range, '2');
    assert.equal(service.get(KEY_A).range.label, '4x');
    assert.equal(service.get(KEY_A).maxPowerW, 400);
    await service.setConfig(KEY_A, 'bright', 3);
    assert.equal(service.get(KEY_A).brightness, 3);
    await service.setConfig(KEY_A, 'avgw', 2.5);
    assert.equal(service.get(KEY_A).averagingS, 2.5);
    assert.ok(changes.length >= 3);
  });

  it('refuses a setting it does not know', async () => {
    const meter = setup();
    service.start();
    await connected();
    const before = meter.frames.length;
    await assert.rejects(service.setConfig(KEY_A, 'secret', 1), { code: 'BAD_SETTING' });
    assert.ok(!meter.frames.slice(before).some((f) => f.cmd === 'cfg.set'));
  });

  it('passes the meter\'s own error code through', async () => {
    const meter = setup();
    service.start();
    await connected();
    delete meter.cfg.bright;
    await assert.rejects(service.setConfig(KEY_A, 'bright', 3), { code: 'ERR_BAD_ENUM' });
  });

  it('renames, saves and reads the firmware version', async () => {
    const meter = setup();
    service.start();
    await connected();
    assert.equal(await service.rename(KEY_A, 'tower 2'), 'tower_2');
    assert.equal(meter.name, 'tower_2');
    assert.equal(service.get(KEY_A).name, 'tower_2');
    await service.save(KEY_A);
    assert.ok(meter.commands().includes('sys.save'));
    await service.readFirmware(KEY_A);
    assert.match(service.get(KEY_A).firmware.raw, /2\.6\.8/);
  });

  it('refresh reads everything again', async () => {
    const meter = setup();
    service.start();
    await connected();
    meter.name = 'renamed_elsewhere';
    meter.cfg.bright = '2';
    const view = await service.refresh(KEY_A);
    assert.equal(view.name, 'renamed_elsewhere');
    assert.equal(view.brightness, 2);
    assert.match(view.firmware.raw, /2\.6\.8/);
  });

  it('restart sends the reset command', async () => {
    const meter = setup();
    service.start();
    await connected();
    await service.restart(KEY_A);
    assert.ok(meter.commands().includes('sys.rst'));
  });

  it('identify blinks the display and puts the brightness back', async () => {
    const meter = setup();
    service.start();
    await connected();
    await service.identify(KEY_A, { sequence: [0, 8], stepMs: 5 });
    const sets = meter.frames.filter((f) => f.cmd === 'cfg.set' && f.key === 'bright').map((f) => f.val);
    assert.deepEqual(sets, ['0', '8', '7']);
  });

  it('disconnect stops the traffic until connect is asked for', async () => {
    const meter = setup();
    service.start();
    await connected();
    const view = await service.disconnect(KEY_A);
    assert.equal(view.state, 'disconnected');
    assert.equal(view.reading, null);
    assert.equal(manager.isOpen(A), false);
    const frames = meter.frames.length;
    await sleep(100);
    assert.equal(meter.frames.length, frames, 'the scan leaves it alone');
    await assert.rejects(service.setConfig(KEY_A, 'bright', 1), { code: 'NOT_CONNECTED' });
    await service.connect(KEY_A);
    await connected();
  });

  it('release steps aside, keeps the meter listed while it is off USB, and reclaim takes it back', async () => {
    const meter = setup();
    service.start();
    await connected();
    await service.release(KEY_A);
    assert.equal(manager.isOpen(A), false);
    manager.unplug(A); // in DFU mode it is not a serial port
    await sleep(80);
    assert.equal(service.get(KEY_A).state, 'released');
    manager.replug(A);
    await sleep(80);
    assert.equal(service.get(KEY_A).state, 'released');
    const frames = meter.frames.length;
    await service.reclaim(KEY_A);
    await connected();
    assert.ok(meter.frames.length > frames);
  });

  it('reports an unknown meter', async () => {
    setup();
    service.start();
    await connected();
    await assert.rejects(service.save('port:/dev/nope'), { code: 'NO_METER' });
    assert.equal(service.get('port:/dev/nope'), null);
  });
});

describe('meter service: timing', () => {
  const snaps = (meter) => meter.frames.filter((f) => f.cmd === 'pwr.snap').length;

  it('slowing the rate down really slows the traffic, however often it is changed', async () => {
    const meter = setup();
    service.start();
    await connected();
    for (let i = 0; i < 20; i += 1) { service.setRate(i % 2 ? 10 : 15); await sleep(3); }
    service.setRate(2000);
    await sleep(60);
    const from = snaps(meter);
    await sleep(400);
    assert.ok(snaps(meter) - from <= 1, `${snaps(meter) - from} readings in 400 ms at one every 2 s`);
  });

  it('speeding the rate up does not wait out the old interval', async () => {
    const meter = setup([{ path: A }], { rateMs: 2000 });
    service.start();
    await connected();
    await sleep(50);
    const from = snaps(meter);
    service.setRate(10);
    await until(() => snaps(meter) - from >= 5, 'readings at the new rate', 1200);
  });

  it('a meter that is slow to answer does not hold up finding another', async () => {
    setup([{ path: A }, { path: B, name: 'second' }], { probeTimeoutMs: 600, timeoutMs: 600 });
    meters[0].silent = true;
    service.start();
    await connected(KEY_B);
    assert.notEqual(service.get(KEY_A).state, 'connected');
    const started = Date.now();
    await service.stop();
    assert.ok(Date.now() - started < 400, `stop took ${Date.now() - started} ms`);
    assert.equal(manager.isOpen(A), false);
  });

  it('a port that drops during the first probe is tried again, not written off', async () => {
    const meter = setup([{ path: A }], { probeTimeoutMs: 300 });
    meter.silent = true;
    service.start();
    await until(() => meter.frames.length >= 1, 'the probe to start');
    manager.openPorts.delete(A);
    manager.emit('close', { portPath: A }); // rebooting: closed, still listed
    meter.silent = false;
    const view = await connected();
    assert.equal(view.state, 'connected');
  });

  it('a meter that worked and then went quiet is tried again when it answers', async () => {
    const meter = setup();
    service.start();
    await connected();
    meter.silent = true;
    await until(() => service.get(KEY_A).state !== 'connected', 'the service to notice', 4000);
    await sleep(300); // long enough for a failed probe
    assert.notEqual(service.get(KEY_A).state, 'not-configured');
    meter.silent = false;
    await until(() => service.get(KEY_A).state === 'connected', 'a reconnect', 4000);
  });

  it('asks a meter that never answered again after a while', async () => {
    const meter = setup([{ path: A }], { notConfiguredRetryMs: 150 });
    meter.silent = true;
    service.start();
    await until(() => service.get(KEY_A)?.state === 'not-configured', 'not-configured');
    meter.silent = false;
    await connected();
  });

  it('release during a connect still lets go of the port', async () => {
    const meter = setup();
    meter.replyDelayMs = 40;
    service.start();
    await until(() => service.get(KEY_A)?.state === 'connecting', 'connecting');
    await service.release(KEY_A);
    await sleep(150);
    assert.equal(service.get(KEY_A).state, 'released');
    assert.equal(manager.isOpen(A), false);
    assert.equal(hub.isOpenFor('meter-service', A), false);
  });

  it('disconnect during a connect wins, and connect during a disconnect wins', async () => {
    const meter = setup();
    meter.replyDelayMs = 30;
    service.start();
    await until(() => service.get(KEY_A)?.state === 'connecting', 'connecting');
    await service.disconnect(KEY_A);
    await sleep(150);
    assert.equal(service.get(KEY_A).state, 'disconnected');
    assert.equal(manager.isOpen(A), false);
    meter.replyDelayMs = 2;
    await service.connect(KEY_A);
    await connected();
    const leaving = service.disconnect(KEY_A);
    const back = service.connect(KEY_A);
    await Promise.all([leaving, back]);
    await connected();
    assert.equal(manager.openCount.get(A) >= 2, true);
  });

  it('release waits for a close already under way', async () => {
    const meter = setup();
    service.start();
    await connected();
    const realClose = hub.close.bind(hub);
    hub.close = async (...args) => { await sleep(80); return realClose(...args); };
    meter.silent = true;
    await until(() => service.get(KEY_A).state === 'available', 'the dead connection to be dropped', 4000);
    await service.release(KEY_A);
    assert.equal(manager.isOpen(A), false, 'the port is closed by the time release returns');
    hub.close = realClose;
  });

  it('turning it off and straight back on leaves a working service', async () => {
    setup();
    service.start();
    await connected();
    const stopping = service.stop();
    const again = service.stop();
    const starting = service.start();
    await Promise.all([stopping, again, starting]);
    assert.equal(service.running, true);
    assert.equal(hub.hasClient('meter-service'), true);
    await connected();
  });

  it('forgets an error once the meter answers again', async () => {
    const meter = setup([{ path: A }], { failuresBeforeReconnect: 50 });
    service.start();
    await connected();
    meter.silent = true;
    await until(() => service.get(KEY_A).lastError, 'a missed poll', 2000);
    meter.silent = false;
    await until(() => service.get(KEY_A).lastError === null, 'the error to clear', 2000);
    assert.equal(service.get(KEY_A).state, 'connected');
  });

  it('a listener that throws does not break polling', async () => {
    const meter = setup();
    service.on('reading', () => { throw new Error('viewer bug'); });
    service.start();
    await connected();
    const opens = manager.openCount.get(A);
    const from = snaps(meter);
    await until(() => snaps(meter) - from >= 5, 'polling to carry on');
    assert.equal(manager.openCount.get(A), opens, 'no reconnect');
  });
});

describe('meter service: demo mode', () => {
  const demoLive = () => until(() => {
    const list = service.list().filter((m) => m.demo);
    return list.length === 2 && list.every((m) => m.state === 'connected' && m.reading && m.averagingS !== null) ? list : null;
  }, 'both demo meters');

  it('adds two pretend meters that are polled like real ones, beside the real one', async () => {
    setup();
    const demoEvents = [];
    service.on('demo', (on) => demoEvents.push(on));
    service.start();
    await connected();
    assert.equal(service.setDemo(true), true);
    const list = await demoLive();
    assert.deepEqual(list.map((m) => m.key), ['demo:steady', 'demo:voice']);
    assert.deepEqual(list.map((m) => m.name), ['Demo_Steady', 'Demo_Voice']);
    assert.ok(Math.abs(list[0].reading.inst - 50) < 1);
    assert.equal(service.get(KEY_A).demo, false);
    assert.equal(service.snapshot().demo, true);
    await until(() => service.history('demo:voice').length >= 3, 'demo readings to be kept');
    assert.deepEqual(demoEvents, [true]);
  });

  it('a demo meter takes settings like a real one and survives USB scans', async () => {
    setup([]);
    service.setDemo(true);
    service.start();
    await demoLive();
    await service.setConfig('demo:steady', 'range', 2);
    assert.equal(service.get('demo:steady').range.label, '4x');
    assert.equal(await service.rename('demo:steady', 'Bench'), 'Bench');
    await sleep(100); // several scans that list no such port
    assert.equal(service.get('demo:steady').state, 'connected');
    assert.equal(manager.openPorts.size, 0, 'no serial port is involved');
  });

  it('turning demo mode off removes them and nothing else', async () => {
    setup();
    service.setDemo(true);
    service.start();
    await demoLive();
    await connected();
    const lists = [];
    service.on('meters', (list) => lists.push(list.map((m) => m.key)));
    assert.equal(service.setDemo(false), false);
    assert.deepEqual(service.list().map((m) => m.key), [KEY_A]);
    assert.deepEqual(lists, [[KEY_A]]);
    assert.equal(service.get(KEY_A).state, 'connected');
  });

  it('remembers demo mode across a stop and start', async () => {
    setup([]);
    service.setDemo(true);
    service.start();
    await demoLive();
    await service.stop();
    assert.deepEqual(service.list(), []);
    await service.start();
    await demoLive();
  });
});

describe('meter service: firmware update hand-over', () => {
  it('sends the meter into update mode, lets go of the port, and takes the meter back when it returns', async () => {
    const meter = setup();
    const states = [];
    service.on('meter', (view) => { if (states[states.length - 1] !== view.state) states.push(view.state); });
    service.start();
    await connected();
    states.length = 0;
    const view = await service.enterDfu(KEY_A);
    assert.equal(view.state, 'released');
    assert.equal(meter.commands().filter((c) => c === 'sys.dfu').length, 1);
    assert.equal(manager.isOpen(A), false, 'the port is free for the update');
    const frames = meter.frames.length;

    manager.unplug(A); // in update mode it is not a serial port
    await sleep(100);
    assert.equal(service.get(KEY_A).state, 'released', 'still listed, so its card stays');
    assert.equal(meter.frames.length, frames, 'nothing is sent while it is away');

    manager.replug(A); // flashed and restarted; nobody asks for it back
    await connected();
    assert.ok(meter.frames.length > frames);
    assert.deepEqual(states.filter((st) => st !== 'connecting' && st !== 'available'), ['released', 'connected']);
  });

  it('carries on with a meter that never left for update mode', async () => {
    const meter = setup([{ path: A }], { dfuReturnMs: 400 });
    service.start();
    await connected();
    await service.enterDfu(KEY_A);
    // Checked at once: a slow machine (Windows CI) can use up any fixed wait before the return.
    assert.equal(service.get(KEY_A).state, 'released');
    const frames = meter.frames.length;
    await connected();
    await until(() => meter.frames.length > frames + 3, 'polling to resume');
  });

  it('drops a meter that left for update mode and did not come back, and finds it again if it does', async () => {
    setup([{ path: A }], { dfuGoneMs: 400 });
    service.start();
    await connected();
    await service.enterDfu(KEY_A);
    manager.unplug(A);
    assert.equal(service.get(KEY_A).state, 'released');
    await until(() => service.get(KEY_A) === null, 'the absent meter to be dropped');
    manager.replug(A);
    await connected();
  });

  it('a meter that refuses update mode is polled again, with the refusal passed on', async () => {
    const meter = setup();
    const handle = meter.handle.bind(meter);
    meter.handle = (line) => {
      if (!/cmd=sys\.dfu/.test(line)) return handle(line);
      handle(line);
      return `proto=2 type=err status=error cmd=sys.dfu req=${/req=(\d+)/.exec(line)[1]} code=ERR_BUSY msg=busy`;
    };
    service.start();
    await connected();
    await assert.rejects(service.enterDfu(KEY_A), { code: 'ERR_BUSY' });
    assert.notEqual(service.get(KEY_A).state, 'released');
    const frames = meter.frames.length;
    await connected();
    await until(() => meter.frames.filter((f) => f.cmd === 'pwr.snap').length > 3 && meter.frames.length > frames + 5, 'polling to resume');
  });

  it('a meter released by hand is not taken back by itself', async () => {
    setup([{ path: A }], { dfuReturnMs: 40 });
    service.start();
    await connected();
    await service.enterDfu(KEY_A);
    await service.release(KEY_A);
    await sleep(150);
    assert.equal(service.get(KEY_A).state, 'released');
  });

  it('needs a connected meter, and leaves a demo meter running', async () => {
    setup([]);
    service.setDemo(true);
    service.start();
    await until(() => service.get('demo:steady') && service.get('demo:steady').state === 'connected', 'the demo meter');
    assert.equal((await service.enterDfu('demo:steady')).state, 'connected');
    await assert.rejects(service.enterDfu('nope'), { code: 'NO_METER' });
  });
});
