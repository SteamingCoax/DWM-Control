'use strict';
// lib/core/command-policy.js: what a remote connection is asking a meter to do.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  PERMISSION_KEYS, COMMAND_CATEGORY, normalizePermissions, effectivePermissions, isAllowed,
  classifyLine, classifyWrite, firstRefused, refusalMessage,
} = require('../lib/core/command-policy');

const frame = (cmd, extra = '') => `proto=2 type=cmd cmd=${cmd} req=7${extra ? ' ' + extra : ''}`;

describe('classifyLine', () => {
  const table = [
    [frame('pwr.snap'), 'read'],
    [frame('pwr.get', 'met=avg'), 'read'],
    [frame('pwr.info'), 'read'],
    [frame('sys.id'), 'read'],
    [frame('sys.fw'), 'read'],
    [frame('sys.nget'), 'read'],
    [frame('sys.cmds'), 'read'],
    [frame('cfg.get', 'key=bright'), 'read'],
    [frame('cfg.elem', 'elem=3'), 'read'],
    [frame('cfg.elems'), 'read'],
    ['proto=1 type=cmd cmd=sys.id req=1', 'read'],
    ['proto=2 type=cmd cmd=pwr.snap', 'read'],
    [frame('cfg.set', 'key=range val=2'), 'meterSettings'],
    [frame('cfg.set', 'key=eval elem=3 val=250.000000'), 'meterSettings'],
    [frame('sys.nset', 'name=lab_supply_monitor'), 'meterSettings'],
    [frame('sys.save'), 'meterSettings'],
    [frame('sys.rst'), 'meterRestart'],
    [frame('sys.dfu'), 'firmware'],
    // Anything that is not one well-formed frame with a known command is a raw command.
    [frame('sys.unknown'), 'rawCommands'],
    ['', 'rawCommands'],
    ['hello', 'rawCommands'],
    ['proto=3 type=cmd cmd=pwr.snap', 'rawCommands'],
    ['proto=2 type=resp cmd=pwr.snap', 'rawCommands'],
    ['type=cmd proto=2 cmd=pwr.snap', 'rawCommands'],
    ['proto=2 type=cmd  cmd=pwr.snap', 'rawCommands'],          // double space
    ['proto=2 type=cmd cmd=pwr.snap cmd=sys.dfu', 'rawCommands'], // which cmd wins is up to the firmware
    ['proto=2 type=cmd cmd=pwr.snap proto=2', 'rawCommands'],
    ['proto=2 type=cmd cmd=pwr.snap\tcmd=sys.dfu', 'rawCommands'],
    ['proto=2 type=cmd cmd=pwr.snap req=1\u0000', 'rawCommands'],
    ['proto=2 type=cmd cmd=PWR.SNAP', 'rawCommands'],
    ['proto=2 type=cmd cmd=pwr.snap junk', 'rawCommands'],
    [' proto=2 type=cmd cmd=pwr.snap', 'rawCommands'],
    [`proto=2 type=cmd cmd=pwr.snap pad=${'x'.repeat(400)}`, 'rawCommands'], // longer than a frame can be
  ];
  for (const [line, expected] of table) {
    it(`${JSON.stringify(line.slice(0, 60))} -> ${expected}`, () => {
      assert.equal(classifyLine(line), expected);
    });
  }

  it('covers every command the app sends', () => {
    for (const cmd of ['cfg.elems', 'cfg.get', 'cfg.set', 'pwr.get', 'pwr.info', 'pwr.snap', 'sys.cmds',
      'sys.dfu', 'sys.fw', 'sys.id', 'sys.nget', 'sys.nset', 'sys.rst', 'sys.save']) {
      assert.ok(COMMAND_CATEGORY[cmd], cmd);
    }
  });
});

describe('classifyWrite', () => {
  it('collects the categories of every line', () => {
    const data = `${frame('pwr.snap')}\r\n${frame('cfg.set', 'key=bright val=3')}\r\n`;
    assert.deepEqual([...classifyWrite(data)].sort(), ['meterSettings', 'read']);
  });
  it('accepts bare LF terminators', () => {
    assert.deepEqual([...classifyWrite(`${frame('pwr.snap')}\n`)], ['read']);
  });
  it('treats a trailing partial line as a raw command', () => {
    assert.ok(classifyWrite(frame('pwr.snap')).has('rawCommands'));
    assert.ok(classifyWrite(`${frame('pwr.snap')}\r\nproto=2 type=cmd cmd=sys.dfu`).has('rawCommands'));
  });
  it('does not let a carriage return hide a second command', () => {
    assert.ok(classifyWrite(`${frame('pwr.snap')}\rproto=2 type=cmd cmd=sys.dfu\r\n`).has('rawCommands'));
  });
  it('needs nothing for empty or non-text data', () => {
    assert.equal(classifyWrite('').size, 0);
    assert.equal(classifyWrite(undefined).size, 0);
  });
});

describe('permissions', () => {
  it('normalizes to booleans, everything off by default', () => {
    const p = normalizePermissions({ meterSettings: 1, firmware: 'yes', files: true, extra: true });
    assert.deepEqual(p, { allowAll: false, meterSettings: false, meterRestart: false, firmware: false, files: true, sites: false, rawCommands: false });
    assert.deepEqual(normalizePermissions(null), normalizePermissions({}));
  });
  it('always allows reading', () => {
    assert.equal(isAllowed({}, 'read'), true);
    assert.equal(isAllowed(null, 'read'), true);
  });
  it('allows a category only when granted, or when everything is', () => {
    for (const key of PERMISSION_KEYS) {
      assert.equal(isAllowed({}, key), false, key);
      assert.equal(isAllowed({ [key]: true }, key), true, key);
      assert.equal(isAllowed({ allowAll: true }, key), true, key);
    }
    assert.equal(isAllowed({ allowAll: true }, 'made-up'), true);
    assert.equal(isAllowed({ meterSettings: true }, 'made-up'), false);
  });
  it('effectivePermissions folds allowAll into each category', () => {
    assert.deepEqual(effectivePermissions({ allowAll: true }), { meterSettings: true, meterRestart: true, firmware: true, files: true, sites: true, rawCommands: true });
    assert.deepEqual(effectivePermissions({ firmware: true }), { meterSettings: false, meterRestart: false, firmware: true, files: false, sites: false, rawCommands: false });
  });
  it('firstRefused names the first category that is off', () => {
    assert.equal(firstRefused({ meterSettings: true }, new Set(['read', 'meterSettings'])), null);
    assert.equal(firstRefused({}, new Set(['read', 'firmware'])), 'firmware');
  });
  it('refusal text never looks like a serial timeout to the renderer', () => {
    // sendApiCommand falls back to protocol 1 on /timed out|Failed to write/.
    for (const key of [...PERMISSION_KEYS, 'other']) {
      assert.doesNotMatch(refusalMessage(key), /timed out|Failed to write/i);
      assert.match(refusalMessage(key), /turned off on the host/);
    }
  });
});
