'use strict';
// De-Embed tab (renderer/modules/deembed.js): what it reads from a meter, and what it
// must not pretend to do.
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, makeControlStub } = require('./helpers/renderer-harness');
const { CHANNELS } = require('../lib/core/app-core');

const KEY = 'usbmodem:TEST1';

before(() => loadRenderer());

function control({ connectionState = 'connected', snapshot } = {}) {
  const sent = [];
  const output = [];
  const ctl = makeControlStub({
    activeMeterKey: KEY,
    meterRegistry: new Map([[KEY, { key: KEY, connectionState }]]),
    sendApiCommand: async (key, command) => { sent.push({ key, command }); return snapshot; },
    appendOutput: (text, kind) => output.push({ text, kind }),
    announce: () => {},
  });
  return { ctl, sent, output };
}

describe('reading the detector voltage', () => {
  it('takes it from the power snapshot of the active meter, in millivolts', async () => {
    const { ctl, sent } = control({ snapshot: { d: '1.234567,1.180000,2.100000,2.500000,0.900000,0.043210,1234.56,5.0' } });
    assert.equal(await ctl.readDetectorVoltage(), 1234.56);
    assert.deepEqual(sent, [{ key: KEY, command: 'pwr.snap' }]);
  });

  it('says so when no meter is connected, without asking one', async () => {
    const { ctl, sent } = control({ connectionState: 'available' });
    await assert.rejects(ctl.readDetectorVoltage(), /Connect a meter first/);
    assert.equal(sent.length, 0);
  });

  it('refuses a snapshot that carries no voltage', async () => {
    for (const snapshot of [{}, { d: '1,2,3' }, { d: '1,2,3,4,5,6,not-a-number,5.0' }]) {
      const { ctl } = control({ snapshot });
      await assert.rejects(ctl.readDetectorVoltage(), /did not report a detector voltage/);
    }
  });

  it('has no made-up reading to fall back on', () => {
    assert.equal(Object.prototype.hasOwnProperty.call(CHANNELS, 'sample-voltage'), false);
  });
});

describe('uploading coefficients', () => {
  it('sends nothing and does not claim success: the firmware has no command for it', async () => {
    const { ctl, sent, output } = control();
    ctl.currentCoefficients = [1, 2, 3];
    ctl.isConnected = true;
    await ctl.uploadCoefficients();
    assert.equal(sent.length, 0);
    assert.equal(output.length, 1);
    assert.equal(output[0].kind, 'error');
    assert.match(output[0].text, /cannot be uploaded.*Nothing was sent/);
    assert.ok(!output.some((line) => /success/i.test(line.text)));
  });
});
