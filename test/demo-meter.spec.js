'use strict';
// lib/core/demo-meter.js: the pretend meters the Meter Host shows in demo mode.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const dwmCore = require('dwm-core');
const { DemoMeter, DemoConnection, DEMO_METERS, DEMO_COMMANDS } = require('../lib/core/demo-meter');
const { parseFrame } = require('../lib/core/sim-meter');

const ask = (meter, text) => parseFrame(meter.handle(`proto=2 type=cmd cmd=${text}`));

describe('demo meter', () => {
  it('there are two, with fixed keys', () => {
    assert.deepEqual(DEMO_METERS.map((d) => [d.key, d.profile]), [['demo:steady', 'steady'], ['demo:voice', 'voice']]);
    assert.ok(DEMO_METERS.every((d) => /^[A-Za-z0-9_]{1,20}$/.test(d.name)), 'names are ones a meter would accept');
  });

  it('answers like a meter: envelope, request id, error codes', () => {
    const meter = new DemoMeter({ profile: 'steady', uid: 'U1', name: 'Demo_Steady' });
    assert.equal(meter.handle('proto=2 type=cmd cmd=sys.id req=7'), 'proto=2 type=resp status=ok cmd=sys.id req=7 uid=U1 dname=Demo_Steady');
    assert.equal(meter.handle('proto=2 type=cmd cmd=sys.save req=8'), 'proto=2 type=resp status=ok cmd=sys.save req=8');
    assert.equal(meter.handle('proto=2 type=cmd cmd=nope req=9'), 'proto=2 type=err status=error cmd=nope req=9 code=ERR_UNKNOWN_CMD msg=unknown_command');
    assert.equal(meter.handle('hello'), null);
    assert.equal(ask(meter, 'cfg.set req=1 key=bright val=11').code, 'ERR_VALUE_RANGE');
    assert.equal(ask(meter, 'cfg.set req=1 key=eval val=50').code, 'ERR_MISSING_KEY');
    assert.equal(ask(meter, 'sys.nset req=1 name=bad-name!').code, 'ERR_SETTING_REJECTED');
    assert.match(ask(meter, 'sys.fw req=1').fver, /\d+\.\d+\.\d+-demo/, 'a version the update check can read');
    assert.deepEqual(ask(meter, 'sys.cmds req=1').cmds.split(','), DEMO_COMMANDS);
  });

  it('keeps settings: element, rating, range, averaging, name', () => {
    const meter = new DemoMeter({ profile: 'steady' });
    assert.equal(ask(meter, 'cfg.set req=1 key=eval elem=2 val=250').val, '250.000000');
    assert.equal(ask(meter, 'cfg.set req=2 key=etype elem=2 val=100UA').val, '100ua');
    ask(meter, 'cfg.set req=3 key=elem val=2');
    ask(meter, 'cfg.set req=4 key=range val=2');
    const info = ask(meter, 'pwr.info req=5');
    assert.deepEqual([info.elem, info.etype, info.eval, info.range], ['2', '100ua', '250.000', '4x']);
    assert.equal(ask(meter, 'cfg.elems req=6').e2v, '250.000');
    assert.equal(ask(meter, 'cfg.set req=7 key=avgw val=2.5').val, '2.500');
    assert.equal(ask(meter, 'cfg.get req=8 key=avgw').val, '2.500');
    assert.equal(ask(meter, 'sys.nset req=9 name=Bench_1').dname, 'Bench_1');
    assert.equal(ask(meter, 'sys.nget req=10').dname, 'Bench_1');
  });

  it('readings follow the signal and the clock', () => {
    let t = 0;
    const meter = new DemoMeter({ profile: 'voice', seed: 4, now: () => t });
    const seen = new Set();
    for (t = 100; t <= 3000; t += 100) {
      const [inst, avg, peak] = ask(meter, 'pwr.snap req=1').d.split(',').map(Number);
      assert.ok(inst >= 0 && inst <= 100 && peak >= inst && avg >= 0);
      seen.add(inst);
    }
    assert.ok(seen.size > 5);
  });
});

describe('demo connection', () => {
  it('lets dwm-core\'s Device drive a demo meter like a real one', async () => {
    const meter = new DemoMeter({ profile: 'steady', uid: 'DEMO1', name: 'Demo_Steady' });
    let connection;
    const device = new dwmCore.Device('demo://steady', {
      pacingMs: 0,
      timeoutMs: 300,
      createConnection: (portPath) => { connection = new DemoConnection(meter, portPath, 1); return connection; },
    });
    await device.open({ probeTimeoutMs: 300 });
    assert.equal((await device.getIdentity()).uid, 'DEMO1');
    const snapshot = await device.getSnapshot();
    assert.ok(Math.abs(snapshot.inst - 50) < 1);
    assert.equal(snapshot.maxPowerW, 100);
    await device.setConfig('range', 2);
    assert.equal((await device.getPowerInfo()).range.label, '4x');
    await assert.rejects(device.setConfig('bright', 99), { code: 'ERR_VALUE_RANGE' });
    await device.close();
    assert.equal(connection.isOpen, false);
    await assert.rejects(connection.write('x\r\n'), /not open/);
  });
});
