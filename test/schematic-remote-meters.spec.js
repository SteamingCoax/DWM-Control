'use strict';
// A drawing (the Schematic tab) bound to Meters: this computer's own by the id the Meter
// reports, another Meter Host's only by its registry key.
const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { loadRenderer, makeControlStub, makeElement } = require('./helpers/renderer-harness');
const { SiteViewStore } = require('../lib/core/site-view-store');

const HOST = 'H'.repeat(43);
const OTHER = 'J'.repeat(43);
const LOCAL = 'usbmodem:LOCAL1';
const REMOTE = `host:${HOST}|usbmodem:R1`;

let ctl;
let els;
let saved;

const snap = (watts) => ({ inst: watts, avg: watts, peak: watts * 2, max: watts, min: 0, dev: 0 });
function addMeter(key, watts, extra = {}) {
  const record = { key, apiUid: 'UID1', friendlyName: 'tower_fwd', connectionState: 'connected', state: { lastSnapshotRaw: snap(watts) }, ...extra };
  ctl.meterRegistry.set(key, record);
  return record;
}
function addNode(id, type, props) {
  const node = { id, type, x: 0, y: 0, label: id, props };
  ctl.sv.nodes.set(id, node);
  return node;
}
// An element that remembers its listeners, so a test can act as the person using it.
function control(id) {
  const el = makeElement('select');
  el.listeners = {};
  el.addEventListener = (type, fn) => { el.listeners[type] = fn; };
  els[id] = el;
  return el;
}

before(() => { loadRenderer(); });
beforeEach(() => {
  saved = { gid: document.getElementById, api: window.electronAPI, css: globalThis.CSS };
  els = { 'sv-props-content': makeElement('div') };
  document.getElementById = (id) => els[id] || null;
  window.electronAPI = {};
  globalThis.CSS = { escape: String };
  ctl = makeControlStub({
    pairedHosts: new Map([[HOST, { id: HOST, name: 'Tower' }]]),
    sv: {
      nodes: new Map(), connections: new Map(), selectedNodeId: null, selectedConnId: null, selectedNodeIds: new Set(),
      settings: {}, viewport: { x: 0, y: 0, scale: 1 }, undoStack: [], redoStack: [], logging: false, logColumns: [],
    },
    _svRender() {}, _svMarkDirty() {},
  });
});
afterEach(() => {
  document.getElementById = saved.gid;
  window.electronAPI = saved.api;
  globalThis.CSS = saved.css;
});

describe('which Meter a node is bound to', () => {
  it('never gives another computer\'s Meter for an id, whatever it reports or is keyed by', () => {
    addMeter(REMOTE, 5, { remoteHost: HOST });
    for (const uid of ['UID1', REMOTE]) {
      for (const match of [undefined, () => true]) assert.equal(ctl._svBoundMeter({ deviceUid: uid }, '', match), null);
      assert.equal(ctl._svBoundMeter({ fwdDeviceUid: uid }, 'fwd'), null);
    }
    addMeter(LOCAL, 1);
    assert.equal(ctl._svBoundMeter({ deviceUid: 'UID1' })[0], LOCAL);
  });

  it('gives a deviceKey only the Meter with that key, of the Meter Host the key names', () => {
    const record = addMeter(REMOTE, 5, { remoteHost: HOST });
    addMeter(`host:${OTHER}|usbmodem:R1`, 9, { remoteHost: OTHER });
    assert.equal(ctl._svBoundMeter({ deviceKey: REMOTE })[1], record);
    assert.equal(ctl._svBoundMeter({ rflDeviceKey: REMOTE }, 'rfl')[1], record);
    assert.equal(ctl._svBoundMeter({ deviceKey: `host:${HOST}|usbmodem:gone` }), null);
    record.remoteHost = OTHER;
    assert.equal(ctl._svBoundMeter({ deviceKey: REMOTE }), null);
    record.remoteHost = null;
    assert.equal(ctl._svBoundMeter({ deviceKey: REMOTE }), null);
  });

  it('does not give one of this computer\'s Meters for a deviceKey, nor fall back to the id', () => {
    addMeter(LOCAL, 1);
    assert.equal(ctl._svBoundMeter({ deviceKey: LOCAL }), null);
    assert.equal(ctl._svBoundMeter({ deviceKey: REMOTE, deviceUid: 'UID1' }), null);
    assert.equal(ctl._svBoundMeter({ deviceKey: '', deviceUid: 'UID1' })[0], LOCAL);
  });
});

describe('picking a Meter', () => {
  it('lists the Meters of other Meter Hosts marked as remote, with everything escaped', () => {
    const nasty = `host:${HOST}|"><img>`;
    addMeter(LOCAL, 1);
    addMeter(nasty, 5, { remoteHost: HOST, friendlyName: '<b>"fwd"' });
    ctl.pairedHosts.get(HOST).name = 'To<wer>"';
    for (const [type, slot] of [['dwm-meter', ''], ['return-loss', 'fwd']]) {
      const props = {};
      ctl._svBindMeter(props, slot, `key:${nasty}`);
      ctl.sv.selectedNodeId = addNode(type, type, props).id;
      ctl._svRenderProperties();
      const html = els['sv-props-content'].innerHTML;
      assert.ok(html.includes(`<option value="key:host:${HOST}|&quot;&gt;&lt;img&gt;" selected>&lt;b&gt;&quot;fwd&quot;  ·  remote, on To&lt;wer&gt;&quot;</option>`), html);
      assert.ok(html.includes('<option value="uid:UID1">tower_fwd</option>'));
      assert.doesNotMatch(html, /<img>|<b>|<wer>/);
    }
    ctl.pairedHosts.clear();
    assert.match(ctl._svMeterOptions({}, '', 'None'), /remote, on another Meter Host/);
  });

  it('does not confuse an id that looks like a key with the key', () => {
    addMeter(LOCAL, 1, { apiUid: REMOTE });
    addMeter(REMOTE, 5, { remoteHost: HOST });
    const values = ctl._svMeterChoices().map((c) => c.value);
    assert.equal(new Set(values).size, 2);
    assert.equal(ctl._svMeterOptions({ deviceKey: REMOTE }, '', '').match(/ selected/g).length, 1);
  });

  it('keeps exactly one of deviceKey and deviceUid, and identifies the Meter by its key', () => {
    addMeter(LOCAL, 1);
    addMeter(REMOTE, 5, { remoteHost: HOST, friendlyName: 'far' });
    const node = addNode('n', 'dwm-meter', { deviceUid: 'UID1' });
    ctl.sv.selectedNodeId = 'n';
    const select = control('sv-prop-device');
    const identify = control('sv-prop-identify-btn');
    const identified = [];
    ctl.identifyMeter = (key) => identified.push(key);
    ctl._svRenderProperties();
    const pick = (value) => { select.value = value; select.listeners.change(); identify.listeners.click(); };
    pick(`key:${REMOTE}`);
    assert.deepEqual(node.props, { deviceUid: null, deviceKey: REMOTE, deviceName: 'far' });
    assert.equal(node.label, 'far');
    pick('uid:UID1');
    assert.deepEqual(node.props, { deviceUid: 'UID1', deviceKey: null, deviceName: 'tower_fwd' });
    pick('');
    assert.deepEqual(node.props, { deviceUid: null, deviceKey: null, deviceName: null });
    assert.deepEqual(identified, [REMOTE, LOCAL]);
  });

  it('binds either side of a return-loss node', () => {
    addMeter(REMOTE, 5, { remoteHost: HOST });
    const node = addNode('rl', 'return-loss', {});
    ctl.sv.selectedNodeId = 'rl';
    const fwd = control('sv-prop-rl-fwd');
    const rfl = control('sv-prop-rl-rfl');
    ctl._svRenderProperties();
    for (const el of [fwd, rfl]) { el.value = `key:${REMOTE}`; el.listeners.change(); }
    assert.equal(node.props.fwdDeviceKey, REMOTE);
    assert.equal(node.props.rflDeviceKey, REMOTE);
    assert.equal(node.props.fwdDeviceUid, null);
  });
});

describe('readings of a remote Meter in a drawing', () => {
  it('reach the meter, return-loss and gain nodes and the log, and stop when it is gone', () => {
    const REV = `host:${HOST}|usbmodem:R2`;
    addMeter(REMOTE, 100, { remoteHost: HOST });
    addMeter(REV, 1, { remoteHost: HOST });
    const meter = addNode('m', 'dwm-meter', { deviceKey: REMOTE, powerType: 'avg' });
    const low = addNode('low', 'dwm-meter', { deviceKey: REV, powerType: 'avg' });
    addNode('rl', 'return-loss', { fwdDeviceKey: REMOTE, rflDeviceKey: REV });
    addNode('amp', 'amplifier', {});
    ctl._svFindFlankingMeters = () => ({ input: { forward: low }, output: { forward: meter } });
    const texts = {};
    const part = (id) => (texts[id] ||= makeElement());
    const layer = makeElement();
    layer.querySelector = (selector) => {
      const id = selector.match(/(?:data-node-id="|sv-node-)([a-z]+)/)[1];
      return { querySelector: (cls) => part(`${id}${cls}`) };
    };
    els['sv-nodes-layer'] = layer;
    const rows = [];
    window.electronAPI.svLogRow = async ({ row }) => { rows.push(row.split(',').slice(2)); };
    ctl.sv.logging = true;
    ctl.sv.logColumns = ['m', 'rl'];

    ctl._svUpdatePowerReadouts();
    assert.match(texts['m.sv-meter-fwd'].textContent, /^100\.00 W$/);
    assert.equal(texts['rl.sv-rl-value'].textContent, '20.0 dB');
    assert.equal(texts['amp.sv-comp-gain-fwd'].textContent, '+20.0 dB FWD');

    ctl.meterRegistry.clear();
    ctl._svUpdatePowerReadouts();
    assert.equal(texts['m.sv-meter-fwd'].textContent, '-- --');
    assert.equal(texts['rl.sv-rl-value'].textContent, '-- --');
    assert.deepEqual(rows, [['100.000000', '20.000000'], ['', '']]);
  });
});

describe('a saved drawing', () => {
  it('keeps a good deviceKey through a workspace file, and opens where the key is unknown', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-schematic-'));
    try {
      const store = new SiteViewStore({ userDataDir: dir, documentsDir: dir });
      addNode('m', 'dwm-meter', { deviceKey: REMOTE });
      addNode('rl', 'return-loss', { fwdDeviceKey: REMOTE, rflDeviceKey: 'x'.repeat(257) });
      const { id } = store.saveWorkspace({ name: 'w', schematic: { version: 1, nodes: [...ctl.sv.nodes.values()], connections: [] } });
      window.electronAPI.svWsLoad = async (args) => store.loadWorkspace(args);
      ctl.sv.nodes.clear();
      ctl._svUpdateWsNameDisplay = ctl._svSetSaveStatus = ctl._svCloseWorkspaceBrowser = () => {};
      ctl._svWsOpen(id);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(ctl.sv.nodes.get('m').props.deviceKey, REMOTE);
      assert.deepEqual(ctl.sv.nodes.get('rl').props, { fwdDeviceKey: REMOTE });
      assert.equal(ctl._svBoundMeter(ctl.sv.nodes.get('m').props), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('drops a deviceKey that could not be one', () => {
    for (const bad of ['', 'a\nb', 'a\u0000', 'a\u0085', 'x'.repeat(257), 7, {}, [REMOTE], true]) {
      ctl._svAddSavedNodes([{ id: 'n', type: 'dwm-meter', props: { deviceKey: bad, deviceUid: 'UID1' } }]);
      assert.deepEqual(ctl.sv.nodes.get('n').props, { deviceUid: 'UID1' });
    }
    ctl._svAddSavedNodes([null, {}, { id: 'bare', type: 'tx-line' }, { id: 'long', type: 'dwm-meter', props: { deviceKey: 'x'.repeat(256) } }]);
    assert.equal(ctl.sv.nodes.get('long').props.deviceKey.length, 256);
    assert.ok(ctl.sv.nodes.has('bare'));
  });
});
