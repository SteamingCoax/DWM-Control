'use strict';
// lib/core/host-data.js: nothing another Meter Host says reaches the window as it came.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const data = require('../lib/core/host-data');

const HOST = 'H'.repeat(43);
const reading = (t = 1000, extra = {}) => ({ t, inst: 1, avg: 2, peak: 3, max: 4, min: 0, dev: 0.5, pvolt: 12.1, svolt: 3.3, ...extra });
const meter = (extra = {}) => ({
  key: 'usbmodem:ABC123', portPath: '/dev/cu.usbmodemABC1231', state: 'connected', demo: false, uid: 'ABC123', name: 'Shack_FWD',
  serialNumber: 'SN1', protocolVersion: '2', firmware: { raw: '2.6.8', version: [2, 6, 8] }, commands: ['pwr.snap', 'sys.id'],
  element: { elem: 1, etype: '30ua', eval: 100 }, elementProfiles: [{ elem: 1, eval: 100, etype: '30ua' }],
  range: { cfg: 1, multiplier: 2, label: '2x' }, maxPowerW: 200, brightness: 4, averagingS: 0.5,
  reading: reading(), historyEpoch: 0, lastError: null, ...extra,
});

describe('a Meter of another Meter Host', () => {
  it('is named by its Meter Host and its key there', () => {
    const key = data.qualify(HOST, 'port:/dev/ttyACM0');
    assert.equal(key, `host:${HOST}|port:/dev/ttyACM0`);
    assert.deepEqual(data.split(key), { hostId: HOST, key: 'port:/dev/ttyACM0' });
    assert.deepEqual(data.split(data.qualify(HOST, 'a|b|c')), { hostId: HOST, key: 'a|b|c' });
  });

  it('is never mistaken for one of this computer\'s own', () => {
    for (const own of ['usbmodem:ABC', 'usbserial:1234', 'port:COM3', 'port:/dev/ttyACM0', 'demo:steady', 'host:short|x', `host:${HOST}`, `host:${HOST}|`, `host:${HOST}|has space`, '', null, 5, {}]) {
      assert.equal(data.split(own), null, String(own));
    }
  });

  it('comes through with the fields this app knows, under this computer\'s name for it', () => {
    const view = data.meter(HOST, meter());
    assert.equal(view.key, `host:${HOST}|usbmodem:ABC123`);
    assert.equal(view.host, HOST);
    assert.equal(view.hostKey, 'usbmodem:ABC123');
    assert.equal(view.portPath, null, 'a port on another computer means nothing here');
    assert.equal(view.name, 'Shack_FWD');
    assert.deepEqual(view.firmware, { raw: '2.6.8', version: [2, 6, 8] });
    assert.deepEqual(view.range, { cfg: 1, multiplier: 2, label: '2x' });
    assert.deepEqual(view.reading, reading());
    assert.deepEqual(view.commands, ['pwr.snap', 'sys.id']);
  });

  it('takes out what turns the direction of writing around', () => {
    assert.equal(data.meter(HOST, { key: 'port:a', name: 'fwd\u202egnp.exe\u2066' }).name, 'fwdgnp.exe');
    assert.equal(data.rawText('a\u202eb\r\n'), 'ab\r\n');
  });

  it('loses everything else', () => {
    const hostile = meter({
      name: 'a\r\n<img src=x onerror=1>\u0000'.padEnd(500, 'x'), state: 'owned', uid: { toString: () => 'x' }, protocolVersion: 9,
      firmware: { raw: 'x'.repeat(500), version: ['a', 1e99, -1, 2, 3, 4, 5] }, commands: ['ok.cmd', '<script>', 5, 'x'.repeat(99)],
      element: { elem: 99, etype: '<b>', eval: 'NaN' }, elementProfiles: Array.from({ length: 50 }, (_, i) => ({ elem: (i % 8) + 1, etype: '30ua', eval: 5 })),
      range: { cfg: 7, multiplier: 1e9, label: '<i>' }, maxPowerW: Infinity, brightness: 1e6, averagingS: '1',
      reading: { t: 'now' }, historyEpoch: -4, lastError: 'e'.repeat(5000), extra: 'field', __proto__: { polluted: true }, constructor: 'x',
    });
    const view = data.meter(HOST, hostile);
    assert.deepEqual(Object.keys(view).sort(), ['averagingS', 'brightness', 'commands', 'demo', 'element', 'elementProfiles', 'firmware', 'historyEpoch', 'host', 'hostKey', 'hostPort', 'key', 'lastError', 'maxPowerW', 'name', 'portPath', 'protocolVersion', 'range', 'reading', 'serialNumber', 'state', 'uid']);
    assert.equal(view.name.length, 64);
    assert.doesNotMatch(view.name, /[\r\n\u0000]/);
    assert.equal(view.state, 'available');
    assert.equal(view.uid, null);
    assert.equal(view.protocolVersion, null);
    assert.equal(view.firmware.raw.length, 48);
    assert.deepEqual(view.firmware.version, [2]);
    assert.deepEqual(view.commands, ['ok.cmd']);
    assert.deepEqual(view.element, { elem: null, etype: null, eval: null });
    assert.equal(view.elementProfiles.length, 8);
    assert.equal(view.range, null);
    assert.equal(view.maxPowerW, null);
    assert.equal(view.brightness, null);
    assert.equal(view.averagingS, null);
    assert.equal(view.reading, null);
    assert.equal(view.historyEpoch, 0);
    assert.equal(view.lastError.length, 300);
    assert.equal({}.polluted, undefined);
  });

  it('is dropped without a usable key', () => {
    for (const key of [undefined, '', 'has space', 'x'.repeat(161), 'new\nline', 'é', 5, ['a']]) assert.equal(data.meter(HOST, meter({ key })), null, String(key));
    for (const value of [null, 'text', 5, []]) assert.equal(data.meter(HOST, value), null);
  });

  it('is one of a bounded number, each once', () => {
    const many = Array.from({ length: 200 }, (_, i) => meter({ key: `port:${i}` }));
    assert.equal(data.meters(HOST, many).length, data.LIMITS.meters);
    assert.equal(data.meters(HOST, [meter(), meter(), null, 'x']).length, 1);
    assert.deepEqual(data.meters(HOST, 'not a list'), []);
  });
});

describe('readings from another Meter Host', () => {
  it('are numbers or they are not readings', () => {
    assert.deepEqual(data.reading(reading()), reading());
    assert.deepEqual(data.reading(reading(5, { pvolt: undefined, svolt: 'x', junk: 1 })), { ...reading(5), pvolt: null, svolt: null });
    for (const bad of [null, [], 'x', { t: 1 }, reading(NaN), reading(-1), reading(1, { avg: '2' }), reading(1, { peak: Infinity })]) assert.equal(data.reading(bad), null);
  });

  it('keep their order and a bounded history', () => {
    assert.deepEqual(data.history([reading(1), reading(3), reading(2), 'x', reading(4)]).map((r) => r.t), [1, 3, 4]);
    const long = Array.from({ length: data.LIMITS.history + 500 }, (_, i) => reading(i));
    const kept = data.history(long);
    assert.equal(kept.length, data.LIMITS.history);
    assert.equal(kept[kept.length - 1].t, long.length - 1);
    assert.deepEqual(data.history({ length: 5 }), []);
  });
});

describe('what else another Meter Host says', () => {
  it('a snapshot keeps history only for the Meters it lists', () => {
    const picture = data.snapshot(HOST, { success: true, enabled: true, rateMs: 100, demo: false, meters: [meter()], history: { 'usbmodem:ABC123': [reading(1), reading(2)], other: [reading(1)], __proto__: [reading(9)] } });
    assert.deepEqual(Object.keys(picture).sort(), ['enabled', 'history', 'meters', 'rateMs']);
    assert.deepEqual(Object.keys(picture.history), [`host:${HOST}|usbmodem:ABC123`]);
    assert.equal(picture.history[`host:${HOST}|usbmodem:ABC123`].length, 2);
    assert.deepEqual(data.snapshot(HOST, null), { enabled: true, rateMs: null, meters: [], history: {} });
    assert.equal(data.snapshot(HOST, { rateMs: 1e9 }).rateMs, null);
  });

  it('an event is one of the kinds this app knows, or nothing', () => {
    assert.deepEqual(data.event(HOST, { type: 'reading', key: 'k', reading: reading(7), extra: 1 }), { type: 'reading', key: `host:${HOST}|k`, reading: reading(7) });
    assert.equal(data.event(HOST, { type: 'meter', meter: meter() }).meter.key, `host:${HOST}|usbmodem:ABC123`);
    assert.equal(data.event(HOST, { type: 'meters', meters: [meter()] }).meters.length, 1);
    assert.deepEqual(data.event(HOST, { type: 'rate', rateMs: 50 }), { type: 'rate', rateMs: 50 });
    assert.deepEqual(data.event(HOST, { type: 'enabled', enabled: 'yes' }), { type: 'enabled', enabled: false });
    for (const bad of [null, 'x', { type: 'demo', demo: true }, { type: 'sites' }, { type: 'reading', key: 'k' }, { type: 'reading', key: 'a b', reading: reading() }, { type: 'meter' }, { type: 'rate', rateMs: 0 }, { type: '__proto__' }]) {
      assert.equal(data.event(HOST, bad), null, JSON.stringify(bad));
    }
  });

  it('switches are on only when it says so', () => {
    assert.deepEqual(data.permissions({ meterSettings: true, meterRestart: 'true', firmware: 1, admin: true }), { meterSettings: true, meterRestart: false, firmware: false, files: false, rawCommands: false, sites: false });
    assert.deepEqual(Object.values(data.permissions(null)), [false, false, false, false, false, false]);
  });

  it('the answer to a request is rebuilt too', () => {
    assert.deepEqual(data.result(HOST, { success: true, value: 2, extra: 'x' }), { success: true, value: 2 });
    const refused = data.result(HOST, { success: false, error: 'Not allowed\r\n<b>', code: 'NOT_ALLOWED', notAllowed: true });
    assert.deepEqual(refused, { success: false, error: 'Not allowed <b>', code: 'NOT_ALLOWED', notAllowed: true });
    assert.equal(data.result(HOST, { success: 'yes' }).success, false);
    assert.equal(data.result(HOST, null).error, 'The Meter Host could not do that.');
    assert.equal(data.result(HOST, { success: true, code: 'lower case' }).code, undefined);
    assert.equal(data.result(HOST, { success: true, meter: meter() }).meter.key, `host:${HOST}|usbmodem:ABC123`);
  });
});
