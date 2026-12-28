'use strict';
// What is left of the serial path in the window (control-api.js): a raw command typed on
// a card, and showing the reply. Everything else goes through the host (host-meters.js).
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, makeControlStub } = require('./helpers/renderer-harness');

const KEY = 'usbmodem:TEST1';
const PORT = '/dev/tty.usbmodemTEST1';

let ctl;
let record;
let statuses;
let debug;

before(() => loadRenderer());

beforeEach(() => {
  statuses = [];
  debug = [];
  ctl = makeControlStub({
    config: {},
    setMeterStatus: (key, msg, level) => statuses.push({ key, msg, level }),
    appendMeterDebug: (key, direction, text) => debug.push([direction, text]),
  });
  record = { key: KEY, portPath: PORT, connectionState: 'connected', state: ctl.createMeterState() };
  ctl.meterRegistry.set(KEY, record);
});

describe('parseApiFrame', () => {
  it('splits space-separated key=value tokens and keeps the raw line', () => {
    const line = 'proto=2 type=resp status=ok cmd=pwr.snap req=101 avg=12.5 peak=40';
    assert.deepEqual(ctl.parseApiFrame(line), {
      raw: line, proto: '2', type: 'resp', status: 'ok', cmd: 'pwr.snap', req: '101', avg: '12.5', peak: '40',
    });
  });

  it('keeps everything after the first = as the value', () => {
    assert.equal(ctl.parseApiFrame('msg=a=b').msg, 'a=b');
  });

  it('ignores tokens without a key and returns only raw for non-frame lines', () => {
    assert.deepEqual(ctl.parseApiFrame('Hello from bootloader'), { raw: 'Hello from bootloader' });
    assert.deepEqual(ctl.parseApiFrame('=x proto=2'), { raw: '=x proto=2', proto: '2' });
  });
});

describe('replies to raw commands', () => {
  it('shows an error reply on the card, described, with or without a request id', () => {
    ctl.handleControlSerialLine(KEY, 'proto=2 type=err status=error cmd=pwr.get code=ERR_BUSY');
    ctl.handleControlSerialLine(KEY, 'proto=2 type=err status=error cmd=cfg.set req=8 code=ERR_VALUE_RANGE msg=bright_out_of_range');
    assert.deepEqual(statuses, [
      { key: KEY, msg: 'pwr.get failed: Device is temporarily unable to service the command', level: 'error' },
      { key: KEY, msg: 'cfg.set failed: Numeric value was out of the accepted range (bright_out_of_range)', level: 'error' },
    ]);
  });

  it('says nothing for an ok reply, a line that is not a frame, or an unsupported proto', () => {
    ctl.handleControlSerialLine(KEY, 'proto=2 type=resp status=ok cmd=sys.fw req=7');
    ctl.handleControlSerialLine(KEY, 'debug: type=err');
    ctl.handleControlSerialLine(KEY, 'proto=9 type=err status=error req=7');
    assert.deepEqual(statuses, []);
  });

  it('logs everything received, and puts frames that arrive in pieces back together', () => {
    ctl.handleControlSerialData(PORT, 'proto=2 type=err sta');
    assert.deepEqual(statuses, []);
    ctl.handleControlSerialData(PORT, 'tus=error cmd=sys.fw code=ERR_BUSY\r\nproto=2 ty');
    assert.equal(statuses.length, 1);
    assert.equal(record.state.serialBuffer, 'proto=2 ty');
    assert.deepEqual(debug, [['RX', 'proto=2 type=err sta'], ['RX', 'tus=error cmd=sys.fw code=ERR_BUSY\r\nproto=2 ty']]);
    ctl.handleControlSerialData('/dev/other', 'proto=2 type=err code=ERR_BUSY\r\n');
    assert.equal(statuses.length, 1, 'a port with no card is ignored');
  });
});

describe('sendApiCommand', () => {
  it('throws when the meter is not connected', async () => {
    record.connectionState = 'available';
    await assert.rejects(ctl.sendApiCommand(KEY, 'sys.fw'), { message: 'Device is not connected' });
    await assert.rejects(ctl.sendApiCommand('port:missing', 'sys.fw'), { message: 'Device is not connected' });
  });
});

describe('systemReset', () => {
  it('shows a refusal instead of claiming the meter is restarting', async () => {
    window.confirm = () => true;
    const status = {};
    document.getElementById = (id) => (id.endsWith('-sys-status') ? status : null);
    ctl.sendApiCommand = async () => { throw new Error('restarting a meter is turned off on the host'); };
    await ctl.systemReset(KEY);
    assert.match(status.textContent, /Reboot failed: .*turned off on the host/);
    ctl.sendApiCommand = async () => ({});
    await ctl.systemReset(KEY);
    assert.match(status.textContent, /Reboot command sent/);
  });
});
