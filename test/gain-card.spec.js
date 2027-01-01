'use strict';
// The Gain card on the Control tab: an input Meter against an output Meter. Keeping one in
// a Site is covered with the other comparisons in paired-hosts-window.spec.js.
const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadRenderer, makeControlStub, makeElement } = require('./helpers/renderer-harness');

const IN = 'usbmodem:IN';
const OUT = 'usbmodem:OUT';
const HOST = 'H'.repeat(43);

let P;
let ctl;
let els;

const meter = (key, watts, extra = {}) => ({
  key, friendlyName: key.split(':')[1], connectionState: 'connected', portPath: `/dev/${key}`,
  state: { lastSnapshotRaw: { avg: String(watts), inst: String(watts * 2), peak: String(watts * 4) } }, ...extra,
});
const card = (extra = {}) => ({ id: 'gain-1', inKey: IN, outKey: OUT, metric: 'avg', viewMode: 'readout', historyWindowMs: 30000, ...extra });
const text = (part) => els.get(`gain-gain-1-${part}`)?.textContent;
const history = () => ctl._getGainRegistry().get('gain-1').state.history;

before(() => {
  loadRenderer();
  P = globalThis.DWMControl.prototype;
});

beforeEach(() => {
  els = new Map();
  // Any element of the card exists, so what is written to it can be read back.
  document.getElementById = (id) => {
    if (!id.startsWith('gain-')) return null;
    if (!els.has(id)) els.set(id, makeElement());
    return els.get(id);
  };
  ctl = makeControlStub({ config: { gainCards: [card()], boardCardOrder: ['gain:gain-1'] }, saves: 0, saveConfig() { this.saves += 1; } });
  ctl.meterRegistry.set(IN, meter(IN, 5));
  ctl.meterRegistry.set(OUT, meter(OUT, 63));
});

afterEach(() => { document.getElementById = () => null; });

describe('gain in numbers', () => {
  it('is 10 log10 of output over input, negative for a loss', () => {
    assert.equal(ctl._computeGainMetrics(5, 50).gainDb, 10);
    assert.ok(Math.abs(ctl._computeGainMetrics(5, 63).gainDb - 11.0037) < 0.001);
    assert.equal(ctl._computeGainMetrics(5, 63).ratio, 12.6);
    assert.ok(Math.abs(ctl._computeGainMetrics(100, 50).gainDb + 3.0103) < 0.001);
    assert.equal(ctl._computeGainMetrics(7, 7).gainDb, 0);
  });

  it('is nothing, never Infinity or NaN, when a side has no power', () => {
    for (const [input, output] of [[0, 5], [-1, 5], [NaN, 5], [Infinity, 5], [undefined, 5], ['5', 5], [5, 0], [5, -1], [5, NaN], [5, Infinity], [5, null], [0, 0], [5e-324, 1e300], [1e300, 5e-324]]) {
      assert.equal(ctl._computeGainMetrics(input, output), null, `${input} → ${output}`);
    }
  });

  it('is written with its sign and one decimal, and the ratio to a useful length', () => {
    assert.deepEqual([11.004, -3.01, 0, 0.04, -0.04, 0.05, NaN, Infinity, undefined].map((v) => ctl._formatGainDb(v)),
      ['+11.0 dB', '-3.0 dB', '0.0 dB', '0.0 dB', '0.0 dB', '+0.1 dB', '—', '—', '—']);
    assert.deepEqual([12.6, 1, 0.5, 0.0123, 1584.9, 0, NaN, Infinity].map((v) => ctl._formatGainRatio(v)),
      ['×12.6', '×1.00', '×0.50', '×0.012', '×1585', '—', '—', '—']);
  });
});

describe('the Gain card follows its meters', () => {
  it('shows gain, ratio and both powers when either meter is read, and keeps the history', () => {
    ctl._updateGainCardsForMeter(OUT);
    assert.deepEqual(['val-gain', 'val-ratio', 'val-in', 'val-out', 'message'].map(text), ['+11.0 dB', '×12.6', '5.0 W', '63.0 W', '']);
    assert.match(text('status'), /^Updated /);
    ctl.meterRegistry.get(IN).state.lastSnapshotRaw.avg = '126';
    ctl._updateGainCardsForMeter(IN);
    assert.equal(text('val-gain'), '-3.0 dB');
    assert.deepEqual(history().map((p) => Number(p.gain.toFixed(1))), [11, -3]);
    ctl._updateGainCardsForMeter('usbmodem:OTHER');
    assert.equal(history().length, 2, 'another meter is none of its business');
  });

  it('is told by the same readings as the SWR card', async () => {
    const told = [];
    Object.assign(ctl, {
      _updateSwrCardsForMeter: (key) => told.push(['swr', key]), _updateGainCardsForMeter: (key) => told.push(['gain', key]),
      sendApiCommand: async () => ({ inst: '1', avg: '1', peak: '1', max: '1', min: '0', eval: '100', range: '1x', elem: '1', etype: '30ua' }),
      _a11yOnSnapshot() {}, _updateMeterGauges() {}, _pushMeterHistory() {}, _drawMeterHistory() {}, updateSnapshotMeterEl() {}, _updateGaugeScale() {},
    });
    ctl.meterRegistry.get(IN).state = ctl.createMeterState();
    await ctl.refreshPowerSnapshot(IN, { quiet: true });
    assert.deepEqual(told, [['swr', IN], ['gain', IN]]);
  });

  it('uses the kind of power that was chosen', () => {
    ctl.meterRegistry.get(OUT).state.lastSnapshotRaw.peak = '2000';
    ctl._handleGainCardChange('gain-1', 'metric', 'peak');
    assert.equal(text('val-gain'), '+20.0 dB');
    assert.equal(ctl.config.gainCards[0].metric, 'peak');
  });

  it('says what is missing, and then shows dashes', () => {
    const said = (change) => {
      ctl.config.gainCards = [card()];
      ctl.meterRegistry.set(IN, meter(IN, 5));
      ctl.meterRegistry.set(OUT, meter(OUT, 63));
      change(ctl.config.gainCards[0], ctl.meterRegistry);
      ctl._updateGainCard(ctl.config.gainCards[0], { fromReading: true });
      assert.equal(text('val-gain'), '—');
      assert.equal(text('val-ratio'), '—');
      assert.equal(text('status'), '');
      for (const el of els.values()) assert.doesNotMatch(el.textContent, /NaN|Infinity/);
      return text('message');
    };
    assert.equal(said((c) => { c.inKey = null; c.outKey = null; }), 'IN & OUT Not Set');
    assert.equal(said((c) => { c.inKey = null; }), 'IN Meter Not Set');
    assert.equal(said((c) => { c.outKey = null; }), 'OUT Meter Not Set');
    assert.equal(said((c, m) => { m.get(IN).connectionState = 'disconnected'; m.delete(OUT); }), 'IN & OUT Not Connected');
    assert.equal(said((c, m) => { m.get(IN).connectionState = 'disconnected'; }), 'IN Meter Not Connected');
    assert.equal(said((c, m) => { m.delete(OUT); }), 'OUT Meter Not Connected');
    assert.equal(said((c, m) => { m.get(IN).state.lastSnapshotRaw.avg = '0'; }), 'No IN Power');
    assert.equal(said((c, m) => { m.get(IN).state.lastSnapshotRaw = null; }), 'No IN Power');
    assert.equal(said((c, m) => { m.get(OUT).state.lastSnapshotRaw.avg = '0'; }), 'No OUT Power');
    assert.deepEqual(history(), []);
  });

  it('starts its history again when it compares something else, and keeps it otherwise', () => {
    ctl._updateGainCardsForMeter(IN);
    ctl._handleGainCardChange('gain-1', 'historyRange', '60000');
    assert.equal(ctl.config.gainCards[0].historyWindowMs, 60000);
    assert.equal(history().length, 1, 'redrawing is not a reading');
    ctl._handleGainCardChange('gain-1', 'inKey', OUT);
    assert.deepEqual(history(), []);
  });

  it('switches between readout and history, and ignores what it does not know', () => {
    ctl._handleGainCardChange('gain-1', 'view', 'history');
    assert.equal(els.get('gain-gain-1-readout-view').style.display, 'none');
    assert.equal(els.get('gain-gain-1-history-view').style.display, '');
    assert.equal(ctl.config.gainCards[0].viewMode, 'history');
    const before = JSON.stringify(ctl.config);
    const saves = ctl.saves;
    ctl._handleGainCardChange('gain-1', '__proto__', 'x');
    ctl._handleGainCardChange('gain-1', 'id', 'x');
    ctl._handleGainCardChange('gain-1', 'historyRange', 'soon');
    ctl._handleGainCardChange('gone', 'inKey', IN);
    assert.equal(JSON.stringify(ctl.config), before);
    assert.equal(ctl.saves, saves);
  });

  it('scales the graph to the data on round steps', () => {
    const axis = (...gains) => { const a = ctl._gainHistoryAxis(gains.map((gain) => ({ gain }))); return [a.min, a.max, a.step]; };
    assert.deepEqual(axis(11, 11.02), [10, 12.5, 0.5]);
    assert.deepEqual(axis(-3, 11), [-5, 15, 5]);
    assert.deepEqual(axis(), [0, 20, 5]);
    for (const a of [ctl._gainHistoryAxis([{ gain: 0 }]), ctl._gainHistoryAxis([{ gain: -3000 }, { gain: 3000 }])]) {
      assert.ok(a.max > a.min && a.ticks.length >= 2 && a.ticks.length <= 9, JSON.stringify(a));
    }
  });

  it('draws the line on the graph', () => {
    const drawn = [];
    const canvas = makeElement('canvas');
    canvas.getContext = () => new Proxy({}, { get: (t, k) => (...args) => drawn.push([k, ...args]), set: () => true });
    els.set('gain-gain-1-history-canvas', canvas);
    ctl._updateGainCardsForMeter(IN);
    assert.ok(drawn.some(([k, t]) => k === 'fillText' && t === 'Waiting for data…'));
    drawn.length = 0;
    ctl._updateGainCardsForMeter(OUT);
    assert.ok(!drawn.some(([k, t]) => k === 'fillText' && /Waiting|No data/.test(t)));
    assert.ok(drawn.some(([k]) => k === 'clip'), 'a data line, clipped to the plot');
    assert.ok(drawn.flat().every((v) => typeof v !== 'number' || Number.isFinite(v)));
  });
});

describe('adding and removing a Gain card', () => {
  it('puts it on the board and in the settings, and takes it out of both', () => {
    let board = 0;
    ctl.refreshMeterBoard = () => { board += 1; };
    ctl.config = {};
    ctl.addGainCard();
    const [added] = ctl.config.gainCards;
    assert.match(added.id, /^gain-\d+$/);
    assert.deepEqual(added, { id: added.id, inKey: null, outKey: null, metric: 'avg', viewMode: 'readout', historyWindowMs: 30000 });
    assert.deepEqual(ctl.config.boardCardOrder, [`gain:${added.id}`]);
    assert.equal(board, 1);
    ctl._updateGainCard(added);
    ctl.removeGainCard(added.id);
    assert.deepEqual([ctl.config.gainCards, ctl.config.boardCardOrder, ctl._getGainRegistry().size], [[], [], 0]);
  });

  it('is a card of its own on the board: drawn in order, known by its token, pruned when gone', () => {
    const board = makeElement();
    const placed = [];
    const stale = makeElement();
    stale.dataset.gainId = 'gain-old';
    stale.remove = () => placed.push('stale removed');
    board.querySelectorAll = (selector) => (selector === '.gain-card' ? [stale] : []);
    board.insertBefore = (el) => placed.push(el.html);
    const create = document.createElement;
    const byId = document.getElementById;
    document.createElement = () => ({ set innerHTML(html) { this.firstElementChild = { html: / id="([^"]+)"/.exec(html)[1] }; } });
    document.getElementById = (id) => (id === 'meter-board' ? board : (id.startsWith('gain-card-') ? null : byId(id)));
    const element = globalThis.Element;
    globalThis.Element ??= class {};
    try {
      ctl.config = { gainCards: [card(), card({ id: 'gain-2' })], boardCardOrder: ['gain:gain-2', 'gain:gain-gone'] };
      ctl.refreshMeterBoard();
    } finally {
      document.createElement = create;
      if (!element) delete globalThis.Element;
    }
    assert.deepEqual(placed, ['stale removed', 'gain-card-gain-2', 'gain-card-gain-1']);
    assert.deepEqual(ctl.config.boardCardOrder, ['gain:gain-2', 'gain:gain-1']);
    const el = makeElement();
    el.className = 'gain-card';
    el.dataset.gainId = 'gain-2';
    assert.equal(ctl._cardTokenFromElement(el), 'gain:gain-2');
  });
});

describe('the Gain card as markup', () => {
  it('is a labelled region whose every control has a name', () => {
    const html = ctl.renderGainCard(card());
    assert.match(html, /<div class="gain-card"[^>]*role="region" aria-label="Gain card"/);
    assert.match(html, /role="heading" aria-level="3">Gain</);
    assert.match(html, /id="gain-gain-1-readout-view" role="group" aria-label="Gain readout">/);
    for (const [tag, attrs] of html.matchAll(/<(?:select|canvas) ([^>]*)>/g)) {
      const id = /\bid="([^"]+)"/.exec(attrs)?.[1];
      assert.ok(/aria-label="/.test(attrs) || html.includes(`for="${id}"`), tag);
    }
    assert.match(html, /<option value="usbmodem:IN" selected>/);
  });

  it('comes back in the view it was left in', () => {
    const shown = (html, view) => !new RegExp(`id="gain-gain-1-${view}-view"[^>]*display:none`).test(html);
    const readout = ctl.renderGainCard(card());
    const graph = ctl.renderGainCard(card({ viewMode: 'history', historyWindowMs: 60000 }));
    assert.deepEqual([shown(readout, 'readout'), shown(readout, 'history')], [true, false]);
    assert.deepEqual([shown(graph, 'readout'), shown(graph, 'history')], [false, true]);
    assert.match(graph, /<option value="60000" selected>/);
  });

  it('shows what another computer named as text, and never as markup', () => {
    const hostile = `host:${HOST}|"><img src=x>`;
    ctl.meterRegistry.set(hostile, meter(hostile, 1, { friendlyName: '"><img src=x>', remoteHost: HOST }));
    ctl.pairedHosts = new Map([[HOST, { name: '<img src=x>' }]]);
    const cfg = card({ id: 'gain-1"><img src=x>', inKey: hostile, outKey: hostile });
    const html = ctl.renderGainCard(cfg);
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&quot;&gt;&lt;img src=x&gt;/);
    ctl._refreshGainMeterSelects(cfg);
    for (const el of els.values()) assert.doesNotMatch(el.innerHTML, /<img/);
    for (const id of els.keys()) assert.match(id, /^[A-Za-z0-9_-]+$/);
  });

  it('writes its meter choices again only when they changed', () => {
    const cfg = ctl.config.gainCards[0];
    ctl._refreshSwrMeterSelects();
    const select = els.get('gain-gain-1-in-key');
    assert.match(select.innerHTML, /usbmodem:IN" selected/);
    select.innerHTML = 'open';
    ctl._refreshGainMeterSelects(cfg);
    assert.equal(select.innerHTML, 'open');
    ctl.meterRegistry.get(IN).friendlyName = 'driver';
    ctl._refreshGainMeterSelects(cfg);
    assert.match(select.innerHTML, /driver/);
  });
});
