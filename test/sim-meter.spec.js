'use strict';
// The simulated meters in lib/core/sim-meter.js: the constant reading the other tests
// rely on, and the two moving signals that demo mode uses.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SimMeter, createSignal, createRng, SIGNAL_PROFILES } = require('../lib/core/sim-meter');
const helper = require('./helpers/sim-meter');
const { loadRenderer } = require('./helpers/renderer-harness');

const snap = (meter) => {
  const reply = meter.handle('proto=2 type=cmd cmd=pwr.snap req=1');
  return reply.match(/ d=(\S+)/)[1].split(',').map(Number);
};
const run = (signal, ms, step = 100) => {
  const out = [];
  for (let t = step; t <= ms; t += step) out.push(signal.sample(t));
  return out;
};

describe('simulated meter', () => {
  it('is the same class the test helper hands out', () => {
    assert.equal(helper.SimMeter, SimMeter);
  });

  it('does not depend on Electron or on anything under test/', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'core', 'sim-meter.js'), 'utf8');
    const required = [...source.matchAll(/require\('([^']+)'\)/g)].map((m) => m[1]);
    assert.deepEqual(required, ['node:events']);
  });

  it('reads a constant by default: inst, avg, peak, max, min, dev, then the two voltages', () => {
    assert.deepEqual(snap(new SimMeter({ watts: 10 })), [10, 9.8, 12, 13, 5, 0.04321, 3299, 5]);
  });

  it('with a signal, readings move with the clock and repeat for the same seed', () => {
    let t = 0;
    const a = new SimMeter({ signal: 'voice', seed: 7, now: () => t });
    const b = new SimMeter({ signal: 'voice', seed: 7, now: () => t });
    const seen = new Set();
    for (t = 100; t <= 3000; t += 100) {
      const reading = snap(a);
      assert.deepEqual(snap(b), reading);
      seen.add(reading[0]);
    }
    assert.ok(seen.size > 5, 'the voice reading changes over three seconds');
  });

  it('pwr.get returns the metric asked for when a signal is running', () => {
    let t = 2000;
    const meter = new SimMeter({ signal: 'steady', seed: 3, now: () => t });
    const [, avg, peak] = snap(meter);
    const value = (met) => Number(meter.handle(`proto=2 type=cmd cmd=pwr.get met=${met} req=2`).match(/value=(\S+)/)[1]);
    assert.equal(value('avg'), avg);
    assert.equal(value('peak'), peak);
  });

  it('cfg.set avgw changes the signal\'s averaging window', () => {
    let t = 0;
    const meter = new SimMeter({ signal: 'voice', seed: 11, now: () => t });
    const other = new SimMeter({ signal: 'voice', seed: 11, now: () => t });
    meter.handle('proto=2 type=cmd cmd=cfg.set key=avgw val=0.100000 req=1');
    t = 5000;
    assert.notEqual(snap(meter)[1], snap(other)[1]);
  });
});

describe('demo signals', () => {
  it('names the two profiles', () => {
    assert.deepEqual(SIGNAL_PROFILES, ['steady', 'voice']);
  });

  it('the random source is deterministic per seed', () => {
    const a = createRng(42), b = createRng(42), c = createRng(43);
    const first = [a(), a(), a()];
    assert.deepEqual([b(), b(), b()], first);
    assert.notDeepEqual([c(), c(), c()], first);
    assert.ok(first.every((v) => v >= 0 && v < 1));
  });

  it('steady stays within half a watt of 50 W', () => {
    for (const s of run(createSignal('steady', 3), 10_000)) {
      assert.ok(Math.abs(s.inst - 50) <= 0.5, `inst ${s.inst}`);
      assert.ok(Math.abs(s.avg - 50) <= 0.5, `avg ${s.avg}`);
    }
  });

  it('voice stays between 0 and 100 W, goes quiet and gets loud', () => {
    const samples = run(createSignal('voice', 11), 10_000, 20);
    assert.ok(samples.every((s) => s.inst >= 0 && s.inst <= 100));
    assert.ok(samples.some((s) => s.inst < 1), 'has gaps');
    assert.ok(samples.some((s) => s.inst > 20), 'has bursts');
  });

  it('keeps peak at or above inst, and max and min as running extremes', () => {
    for (const profile of SIGNAL_PROFILES) {
      for (const s of run(createSignal(profile, 5), 5000, 37)) {
        assert.ok(s.peak >= s.inst - 1e-9);
        assert.ok(s.max >= s.peak - 1e-9);
        assert.ok(s.min <= s.inst + 1e-9);
        assert.ok(s.dev >= 0);
      }
    }
  });

  it('does not keep more history than its windows need, and ignores time going backwards', () => {
    const signal = createSignal('voice', 2);
    signal.sample(60_000);
    assert.ok(signal._historyLength() <= 1000 / 5 + 2);
    const at = signal.sample(70_000);
    assert.deepEqual(signal.sample(65_000), at);
  });
});

describe('demo signals match the desktop demo mode', () => {
  // renderer/modules/demo.js still carries its own copy until demo mode moves into the
  // Meter Host; until then the two must not drift apart.
  it('same readings for the same profile, seed and times', () => {
    loadRenderer();
    const P = globalThis.DWMControl.prototype;
    for (const profile of SIGNAL_PROFILES) {
      assert.deepEqual(run(createSignal(profile, 9), 4000, 35), run(P._demoCreateSignal(profile, 9), 4000, 35));
    }
  });
});
