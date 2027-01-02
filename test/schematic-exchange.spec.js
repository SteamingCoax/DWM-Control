'use strict';
// Keeping the schematics of this computer's Sites in step with the Meter Hosts those
// Sites name (lib/core/schematic-exchange.js), and what another Meter Host may and may
// not change here.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SchematicExchange, DEFAULTS } = require('../lib/core/schematic-exchange');
const { SiteSchematics } = require('../lib/core/site-schematics');

const pin = (letter) => letter.repeat(43);
const A = pin('A');
const B = pin('B');
const C = pin('C');
const host = (k) => ({ k, p: 8380, a: ['10.0.0.5'], n: 'Tower' });
const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const site = (id, hosts, others = []) => ({ id, name: 'Hilltop', rev: 1, at: 1, hosts: hosts.map(host), others: others.map(host), items: [] });
const drawing = (siteId, rev = 1, at = 1000) => ({ site: siteId, rev, at, nodes: [{ id: `n${rev}`, type: 'antenna', x: 0, y: 0, props: {} }], connections: [] });
const version = ({ site: s, rev, at }) => ({ site: s, rev, at });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A stand-in Meter Host: what it holds, and what it was asked and sent.
function peer(id, held = []) {
  const it = {
    id, held, lists: 0, gets: [], sent: [],
    list: async () => { it.lists += 1; return it.held.map(version); },
    get: async (siteId) => { it.gets.push(siteId); return it.held.find((s) => s.site === siteId) || null; },
    send: async (schematic) => { it.sent.push(schematic); return { success: true, schematic: version(schematic) }; },
  };
  return it;
}

describe('schematics shared with the Meter Hosts of their Site', () => {
  let dir; let local; let sites; let peers; let changes; let exchange;

  const make = (options = {}) => {
    const made = new SchematicExchange({ local, sites: () => sites, peers: () => peers, minGapMs: 0, ...options });
    made.on('changed', (change) => changes.push(change));
    return made;
  };
  const keep = (schematic, made = false) => assert.equal(local.put(schematic, { known: () => true, made }).success, true);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-schematic-exchange-'));
    local = new SiteSchematics({ userDataDir: dir, local: true, fileName: 'site-schematics.json' });
    sites = [site(ID1, [A, B])];
    peers = [];
    changes = [];
    exchange = make();
  });
  afterEach(() => { exchange.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('takes a later schematic from a Meter Host of the Site, which does not make it ours', async () => {
    keep(drawing(ID1, 1), true);
    peers = [peer(A, [drawing(ID1, 2)])];
    await exchange.settle();
    assert.deepEqual(local.get(ID1), drawing(ID1, 2));
    assert.equal(local.madeHere(ID1), false);
    assert.deepEqual(changes, [{ site: ID1 }]);
    await exchange.settle();
    assert.equal(changes.length, 1, 'the same again changes nothing');
  });

  it('takes nothing from a Meter Host the Site does not have', async () => {
    sites = [site(ID1, [A], [B])];
    const stranger = peer(C, [drawing(ID1, 5)]);
    const compared = peer(B, [drawing(ID1, 5)]); // only in `others`
    peers = [stranger, compared];
    await exchange.settle();
    assert.deepEqual(local.list(), []);
    assert.deepEqual([...stranger.gets, ...compared.gets], []);
    assert.deepEqual(changes, []);
  });

  it('takes nothing for a Site that is not kept here', async () => {
    const a = peer(A, [drawing(ID2, 5)]);
    peers = [a];
    await exchange.settle();
    assert.deepEqual(local.list(), []);
    assert.deepEqual(a.gets, []);
  });

  for (const [what, over] of [['site', { site: ID2 }], ['rev', { rev: 3 }], ['at', { at: 1001 }]]) {
    it(`takes nothing when what is given differs in ${what} from what was listed`, async () => {
      sites = [site(ID1, [A]), site(ID2, [A])];
      const a = peer(A, [drawing(ID1, 2)]);
      a.get = async () => ({ ...drawing(ID1, 2), ...over });
      peers = [a];
      await exchange.settle();
      assert.deepEqual(local.list(), []);
      assert.deepEqual(changes, []);
    });
  }

  it('takes nothing that is not later than what is kept', async () => {
    keep(drawing(ID1, 3, 3000));
    const a = peer(A, [drawing(ID1, 2, 9000)]);
    const b = peer(B, [drawing(ID1, 3, 3000)]);
    peers = [a, b];
    await exchange.settle();
    assert.deepEqual(local.list(), [{ site: ID1, rev: 3, at: 3000 }]);
    assert.deepEqual([...a.gets, ...b.gets], []);
    assert.deepEqual(changes, []);
  });

  it('takes no new schematic whose count of changes is far beyond use', async () => {
    const a = peer(A, [drawing(ID1, DEFAULTS.maxNewRev + 1)]);
    peers = [a];
    await exchange.settle();
    assert.deepEqual(local.list(), []);
    a.held = [drawing(ID1, DEFAULTS.maxNewRev)];
    await exchange.settle();
    assert.deepEqual(local.list(), [{ site: ID1, rev: DEFAULTS.maxNewRev, at: 1000 }]);
  });

  // As with Sites: the step counts from the kept version once that is near the limit.
  it('takes a version only so far ahead of a kept one that is past the limit', async () => {
    const kept = DEFAULTS.maxNewRev + 5;
    keep(drawing(ID1, kept));
    const a = peer(A, [drawing(ID1, kept + DEFAULTS.maxRevStep + 1)]);
    peers = [a];
    await exchange.settle();
    assert.deepEqual(local.list(), [{ site: ID1, rev: kept, at: 1000 }]);
    a.held = [drawing(ID1, kept + DEFAULTS.maxRevStep)];
    await exchange.settle();
    assert.deepEqual(local.list(), [{ site: ID1, rev: kept + DEFAULTS.maxRevStep, at: 1000 }]);
  });

  it('hands a schematic made here to the Meter Hosts of the Site that lack it or have an older one', async () => {
    keep(drawing(ID1, 3, 3000), true);
    const none = peer(A);
    const older = peer(B, [drawing(ID1, 2)]);
    const stranger = peer(C);
    peers = [none, older, stranger];
    await exchange.settle();
    assert.deepEqual(none.sent, [drawing(ID1, 3, 3000)]);
    assert.deepEqual(older.sent, [drawing(ID1, 3, 3000)]);
    assert.deepEqual(stranger.sent, []);
    assert.equal(local.madeHere(ID1), true);
  });

  it('sends nothing to a Meter Host that has the same or a later one, or is only in others', async () => {
    sites = [site(ID1, [A], [B])];
    keep(drawing(ID1, 3, 3000), true);
    const same = peer(A, [drawing(ID1, 3, 3000)]);
    const compared = peer(B);
    peers = [same, compared];
    await exchange.settle();
    assert.deepEqual([...same.sent, ...compared.sent], []);
  });

  it('does not hand on what another Meter Host gave', async () => {
    const a = peer(A, [drawing(ID1, 2)]);
    const b = peer(B);
    peers = [a, b];
    await exchange.settle();
    await exchange.settle();
    assert.deepEqual(local.list(), [{ site: ID1, rev: 2, at: 1000 }]);
    assert.deepEqual([...a.sent, ...b.sent], []);
  });

  it('asks nothing more of, and sends nothing to, a Meter Host that cannot be asked', async () => {
    keep(drawing(ID1, 3), true);
    const a = peer(A, [drawing(ID1, 9)]);
    a.list = async () => null;
    peers = [a];
    await exchange.settle();
    assert.deepEqual(a.gets, []);
    assert.deepEqual(a.sent, []);
  });

  it('is not held up by a Meter Host that fails', async () => {
    sites = [site(ID1, [A, B, C]), site(ID2, [A, B, C])];
    keep(drawing(ID2, 1), true);
    const noList = peer(A);
    noList.list = async () => { throw new Error('gone'); };
    const noGet = peer(B, [drawing(ID1, 7)]);
    noGet.get = async () => { throw new Error('gone'); };
    const well = peer(C, [drawing(ID1, 2)]);
    peers = [noList, noGet, well];
    await exchange.settle();
    assert.deepEqual(local.get(ID1), drawing(ID1, 2));
    assert.deepEqual(well.sent, [drawing(ID2, 1)]);
  });

  it('drops the schematics of Sites that are gone, and says so', async () => {
    keep(drawing(ID1));
    keep(drawing(ID2));
    await exchange.settle();
    assert.deepEqual(local.list().map((s) => s.site), [ID1]);
    assert.deepEqual(changes, [{ site: null }]);
  });

  it('does nothing once stopped', async () => {
    keep(drawing(ID2));
    const a = peer(A, [drawing(ID1, 2)]);
    peers = [a];
    exchange.stop();
    await exchange.settle();
    assert.equal(a.lists, 0);
    assert.deepEqual(local.list().map((s) => s.site), [ID2]);
    assert.deepEqual(changes, []);
  });

  it('by default makes one run now and one later of calls close together', async () => {
    assert.equal(DEFAULTS.minGapMs, 1000);
    exchange.stop();
    exchange = make({ minGapMs: 30 });
    const a = peer(A);
    peers = [a];
    await exchange.settle();
    await exchange.settle();
    await exchange.settle();
    assert.equal(a.lists, 1);
    await sleep(80);
    assert.equal(a.lists, 2);
  });

  it('runs once more after a call made while it was running', async () => {
    const a = peer(A);
    peers = [a];
    const first = exchange.settle();
    exchange.settle();
    exchange.settle();
    await first;
    await sleep(20);
    assert.equal(a.lists, 2);
  });
});
