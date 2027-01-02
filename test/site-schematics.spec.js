'use strict';
// lib/core/site-schematics.js: the drawing a Meter Host keeps for a Site, every part of
// it sent by another device and drawn on other screens; and the channels that reach it.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { AppCore } = require('../lib/core/app-core');
const { SiteSchematics, cleanSchematic, cleanVersions, LIMITS, FILE_NAME } = require('../lib/core/site-schematics');
const { SimMeter, makeSimDwmCore } = require('./helpers/sim-meter');

const uuid = (n) => `ABCDEF00-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ID = uuid(1);
const METER = `host:${'a'.repeat(43)}|usbmodem:1A2B`;

const node = (id = 'n1', over = {}) => ({ id, type: 'dwm-meter', x: 10, y: 20, label: 'Meter', flipped: false, props: {}, ...over });
const wire = (id = 'c1', over = {}) => ({ id, fromNodeId: 'n1', fromPortId: 'out', toNodeId: 'n2', toPortId: 'in', ...over });
const drawing = (over = {}) => ({ site: ID, rev: 1, at: 1000, nodes: [node('n1'), node('n2', { type: 'antenna', x: 200 })], connections: [wire()], ...over });
const withProps = (props) => drawing({ nodes: [node('n1', { props }), node('n2')] });
const propsOf = (input) => { const out = cleanSchematic(input); return out && out.nodes[0].props; };

describe('what is accepted as a schematic', () => {
  it('keeps a well-formed drawing', () => {
    const input = drawing({ nodes: [node('n1', { props: { measureType: 'forward', gainDb: -3.5, on: true, freqMHz: null } }), node('n2')] });
    assert.deepEqual(cleanSchematic(input), input);
  });

  it('returns only the fields it knows', () => {
    const input = drawing({
      extra: 'x',
      nodes: [node('n1', { onclick: 'x' }), node('n2')],
      connections: [wire('c1', { style: 'x' })],
    });
    assert.deepEqual(cleanSchematic(input), drawing({ nodes: [node('n1'), node('n2')] }));
  });

  const many = (count) => Array.from({ length: count }, (_, i) => node(`n${i}`));
  const wires = (count) => Array.from({ length: count }, (_, i) => wire(`c${i}`, { fromNodeId: 'n1', toNodeId: 'n2' }));
  const props = (count) => Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, i]));
  const one = (over) => ({ nodes: [node('n1', over), node('n2')] });

  const BAD = [
    ['a site id that is not a UUID', { site: 'home' }],
    ['no site id', { site: undefined }],
    ['no rev', { rev: undefined }],
    ['rev 0', { rev: 0 }],
    ['a huge rev', { rev: 1e9 + 1 }],
    ['a rev that is not an integer', { rev: 1.5 }],
    ['no at', { at: undefined }],
    ['at 0', { at: 0 }],
    ['an at that is not a safe integer', { at: Number.MAX_SAFE_INTEGER + 2 }],
    ['nodes that are not an array', { nodes: {} }],
    ['connections that are not an array', { connections: null }],
    ['too many nodes', { nodes: [node('n1'), node('n2'), ...many(LIMITS.nodes - 1).map((n) => ({ ...n, id: `x${n.id}` }))] }],
    ['too many connections', { connections: wires(LIMITS.connections + 1) }],
    ['two nodes with one id', { nodes: [node('n1'), node('n2'), node('n1')] }],
    ['a node id with <', one({ id: '<b>' })],
    ['a node id with a space', one({ id: 'n 1' })],
    ['a node id with quotes', one({ id: 'n"1' })],
    ['a node type with <', one({ type: '<script' })],
    ['a node type with a space', one({ type: 'dwm meter' })],
    ['a node type with quotes', one({ type: "a'b" })],
    ['x that is not finite', one({ x: Infinity })],
    ['y that is NaN', one({ y: NaN })],
    ['a huge x', one({ x: LIMITS.coordinate + 1 })],
    ['a huge negative y', one({ y: -LIMITS.coordinate - 1 })],
    ['x that is a string', one({ x: '10' })],
    ['a label that is too long', one({ label: 'x'.repeat(LIMITS.label + 1) })],
    ['a label with a control character', one({ label: 'a\nb' })],
    ['a label with a bidi override', one({ label: 'a\u202eb' })],
    ['a label that is not a string', one({ label: 5 })],
    ['flipped that is not a boolean', one({ flipped: 'yes' })],
    ['props that is an array', one({ props: [] })],
    ['too many props', one({ props: props(LIMITS.props + 1) })],
    ['a prop named on-click', one({ props: { 'on-click': 1 } })],
    ['a prop named __proto__', one({ props: JSON.parse('{"__proto__": 1}') })],
    ['a prop that is an object', one({ props: { a: {} } })],
    ['a prop that is an array', one({ props: { a: [] } })],
    ['a prop string with <', one({ props: { a: '<img' } })],
    ['a prop string with "', one({ props: { a: 'x"y' } })],
    ['a prop number that is huge', one({ props: { a: LIMITS.number * 10 } })],
    ['a connection from a node that is not there', { connections: [wire('c1', { fromNodeId: 'zz' })] }],
    ['a connection to a node that is not there', { connections: [wire('c1', { toNodeId: 'zz' })] }],
    ['two connections with one id', { connections: [wire('c1'), wire('c1')] }],
    ['a connection port with <', { connections: [wire('c1', { fromPortId: '<' })] }],
    ['a connection that is not an object', { connections: ['c1'] }],
  ];
  for (const [what, over] of BAD) {
    it(`refuses ${what}`, () => assert.equal(cleanSchematic(drawing(over)), null));
  }

  it('refuses what is not an object', () => {
    for (const value of [null, undefined, 'x', 5, []]) assert.equal(cleanSchematic(value), null);
  });

  it('refuses a drawing that is too large, though every part of it fits', () => {
    const wide = Object.fromEntries(Array.from({ length: LIMITS.props }, (_, i) => [`property${i}`, 'w'.repeat(64)]));
    const nodes = Array.from({ length: LIMITS.nodes }, (_, i) => node(`n${i}`, { props: wide }));
    assert.ok(Buffer.byteLength(JSON.stringify(nodes)) > LIMITS.bytes);
    assert.notEqual(cleanSchematic(drawing({ nodes: nodes.slice(0, 2), connections: [] })), null);
    assert.equal(cleanSchematic(drawing({ nodes, connections: [] })), null);
  });
});

// The drawing editor names the props `deviceKey`, `deviceUid`, `deviceName`, and for a
// return-loss node `fwd…` and `rfl…` (renderer/modules/site-view-components.js).
describe('how a schematic names a Meter', () => {
  for (const name of ['deviceKey', 'fwdDeviceKey', 'rflDeviceKey']) {
    it(`keeps ${name} only as a Meter Host's key pin and its key there, or none`, () => {
      assert.deepEqual(propsOf(withProps({ [name]: METER })), { [name]: METER });
      assert.deepEqual(propsOf(withProps({ [name]: null })), { [name]: null });
      const bad = [
        'usbmodem:123',
        `host:${'a'.repeat(42)}|usbmodem:1`,
        `host:${'a'.repeat(43)}|a|b`,
        `host:${'a'.repeat(43)}|a\nb`,
        `host:${'a'.repeat(43)}|`,
        'forward', 5, true, {},
      ];
      for (const value of bad) assert.equal(cleanSchematic(withProps({ [name]: value })), null, JSON.stringify(value));
    });
  }

  for (const name of ['deviceUid', 'fwdDeviceUid', 'rflDeviceUid']) {
    it(`never keeps ${name}, whatever was sent`, () => {
      for (const value of ['1A2B3C4D5E6F', '<b>', 5, {}, null]) {
        assert.deepEqual(propsOf(withProps({ [name]: value })), { [name]: null }, JSON.stringify(value));
      }
    });
  }

  for (const name of ['deviceName', 'fwdDeviceName', 'rflDeviceName']) {
    it(`keeps ${name} as text`, () => {
      for (const value of ['<Forward> "A" & co.', 'Éole 1', null]) {
        assert.deepEqual(propsOf(withProps({ [name]: value })), { [name]: value }, JSON.stringify(value));
      }
      for (const value of ['x'.repeat(LIMITS.label + 1), 'a\tb', 'a\u202eb', 5, {}]) {
        assert.equal(cleanSchematic(withProps({ [name]: value })), null, JSON.stringify(value));
      }
    });
  }
});

describe('a list of versions', () => {
  it('keeps well-formed entries, once each', () => {
    const value = [
      { site: ID, rev: 2, at: 5, nodes: [] },
      { site: ID.toLowerCase(), rev: 3, at: 6 },
      { site: 'nope', rev: 1, at: 1 },
      { site: uuid(2), rev: 0, at: 1 },
      { site: uuid(3), rev: 1 },
      null, 'x', [],
      { site: uuid(4), rev: 1, at: 1 },
    ];
    assert.deepEqual(cleanVersions(value), [{ site: ID, rev: 2, at: 5 }, { site: uuid(4), rev: 1, at: 1 }]);
  });

  it('answers nothing for what is not a list', () => {
    for (const value of [null, undefined, {}, 'x', 5]) assert.deepEqual(cleanVersions(value), []);
  });
});

describe('the schematics store', () => {
  let dir;
  let store;
  const file = () => path.join(dir, FILE_NAME);
  const known = () => true;
  const open = (over = {}) => new SiteSchematics({ userDataDir: dir, ...over });
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-schematics-'));
    store = open();
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('keeps nothing for a Site that is not kept here', () => {
    const result = store.put(drawing(), { known: () => false });
    assert.equal(result.success, false);
    assert.equal(result.code, 'NO_SITE');
    assert.deepEqual(store.list(), []);
    assert.equal(store.put(drawing()).code, 'NO_SITE', 'and none is known unless said so');
    assert.equal(fs.existsSync(file()), false);
  });

  it('refuses what is not a schematic', () => {
    assert.equal(store.put({ site: ID }, { known }).code, 'BAD_REQUEST');
    assert.equal(fs.existsSync(file()), false);
  });

  it('keeps a drawing, lists its version and gives it back', () => {
    assert.deepEqual(store.put(drawing(), { known }), { success: true, changed: true, schematic: { site: ID, rev: 1, at: 1000 } });
    assert.deepEqual(store.list(), [{ site: ID, rev: 1, at: 1000 }]);
    assert.deepEqual(store.get(ID), drawing());
    assert.deepEqual(store.get(ID.toLowerCase()), drawing());
    assert.equal(store.get(uuid(2)), null);
    assert.equal(store.get(undefined), null);
    store.get(ID).nodes.length = 0;
    assert.equal(store.get(ID).nodes.length, 2, 'what is given out is a copy');
  });

  it('lets the later change win', () => {
    store.put(drawing({ rev: 2, at: 2000 }), { known });
    assert.deepEqual(store.put(drawing({ rev: 2, at: 2000 }), { known }), { success: true, changed: false, schematic: { site: ID, rev: 2, at: 2000 } });

    const older = store.put(drawing({ rev: 1, at: 9000, nodes: [], connections: [] }), { known });
    assert.equal(older.success, false);
    assert.equal(older.code, 'STALE');
    assert.deepEqual(older.schematic, { site: ID, rev: 2, at: 2000 });
    assert.equal(store.get(ID).nodes.length, 2);

    assert.equal(store.put(drawing({ rev: 3, at: 1, nodes: [], connections: [] }), { known }).changed, true);
    assert.deepEqual(store.get(ID).nodes, []);
  });

  it('keeps only so many, and still updates those it has', () => {
    for (let i = 1; i <= LIMITS.kept; i += 1) assert.equal(store.put(drawing({ site: uuid(i) }), { known }).success, true, `site ${i}`);
    const full = store.put(drawing({ site: uuid(LIMITS.kept + 1) }), { known });
    assert.equal(full.success, false);
    assert.equal(full.code, 'FULL');
    assert.equal(store.put(drawing({ site: uuid(1), rev: 2 }), { known }).success, true);
    assert.equal(store.list().length, LIMITS.kept);
  });

  it('writes an owner-only file that another instance reads', () => {
    store.put(drawing(), { known });
    assert.deepEqual(open().get(ID), drawing());
    assert.equal('made' in JSON.parse(fs.readFileSync(file(), 'utf8')), false);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
  });

  it('leaves out a damaged entry of the file', () => {
    const damaged = drawing({ site: uuid(2), nodes: [node('<x>')], connections: [] });
    fs.writeFileSync(file(), JSON.stringify({ version: 1, schematics: [damaged, drawing(), null] }));
    assert.deepEqual(store.list(), [{ site: ID, rev: 1, at: 1000 }]);
    assert.equal(store.get(uuid(2)), null);
  });

  it('serves nothing from a file that is not JSON', () => {
    fs.writeFileSync(file(), '{no');
    assert.deepEqual(store.list(), []);
  });

  it('drops the drawings of Sites that are gone', () => {
    store.put(drawing(), { known });
    store.put(drawing({ site: uuid(2) }), { known });
    assert.equal(store.prune([ID, uuid(2)]), false);
    assert.equal(store.prune([uuid(2), uuid(3)]), true);
    assert.deepEqual(store.list().map((s) => s.site), [uuid(2)]);
    assert.deepEqual(open().list().map((s) => s.site), [uuid(2)]);
  });

  it('with local: remembers which version was made here, also after a reload', () => {
    const local = open({ local: true });
    assert.equal(local.madeHere(ID), false);
    local.put(drawing(), { known, made: true });
    assert.equal(local.madeHere(ID), true);
    assert.equal(open({ local: true }).madeHere(ID), true);
    local.put(drawing({ rev: 2 }), { known, made: false });
    assert.equal(local.madeHere(ID), false);
    assert.equal(open({ local: true }).madeHere(ID), false);
  });

  it('with local: does not count a version the file only claims was made here', () => {
    fs.writeFileSync(file(), JSON.stringify({ version: 1, schematics: [drawing()], made: { [ID]: '9:9' } }));
    assert.equal(open({ local: true }).madeHere(ID), false);
  });
});

describe('the schematic channels', () => {
  let tmp;
  let core;
  const local = { clientId: 'local', remote: false, getPermissions: () => null, send: () => {} };
  const remote = (permissions) => ({ clientId: 'phone', remote: true, getPermissions: () => permissions, send: () => {} });
  const site = { id: ID, name: 'Hilltop', rev: 1, at: 1, hosts: [{ k: 'a'.repeat(43), p: 8380, a: ['10.0.0.5'], n: 'Tower' }], others: [], items: [] };

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-schematic-channels-'));
    const sim = makeSimDwmCore([new SimMeter()]);
    core = new AppCore({ dwmCore: sim.core, serialManager: sim.serialManager, userDataDir: path.join(tmp, 'data'), documentsDir: path.join(tmp, 'docs'), homeDir: path.join(tmp, 'home') });
  });
  afterEach(async () => {
    await core.dispose();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('keeps a drawing for a kept Site, from a client that may change Sites, and drops it with the Site', async () => {
    const may = remote({ sites: true });
    const viewer = remote({});
    const put = (ctx) => core.invoke('site-schematic-put', ctx, { schematic: drawing() });

    const refused = await put(viewer);
    assert.equal(refused.success, false);
    assert.equal(refused.notAllowed, true);
    assert.equal((await put(may)).code, 'NO_SITE');

    assert.equal((await core.invoke('site-put', local, { site })).success, true);
    assert.equal((await put(viewer)).notAllowed, true);
    assert.deepEqual(await put(may), { success: true, schematic: { site: ID, rev: 1, at: 1000 } });

    assert.deepEqual(await core.invoke('site-schematics-list', viewer), { success: true, schematics: [{ site: ID, rev: 1, at: 1000 }] });
    assert.deepEqual(await core.invoke('site-schematic-get', viewer, { site: ID }), { success: true, schematic: drawing() });

    assert.equal((await core.invoke('site-remove', local, { id: ID, rev: 2, at: 2 })).success, true);
    assert.deepEqual(await core.invoke('site-schematics-list', viewer), { success: true, schematics: [] });
    assert.deepEqual(await core.invoke('site-schematic-get', viewer, { site: ID }), { success: true, schematic: null });
  });
});
