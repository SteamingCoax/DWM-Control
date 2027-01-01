'use strict';
// Keeping this computer's Sites in step with the Meter Hosts they name
// (lib/core/site-exchange.js), and what another Meter Host may and may not change here.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SiteExchange } = require('../lib/core/site-exchange');
const { LocalSites } = require('../lib/core/local-sites');
const { SharedSites } = require('../lib/core/shared-sites');
const data = require('../lib/core/host-data');

const pin = (letter) => letter.repeat(43);
const A = pin('A');
const B = pin('B');
const C = pin('C');
const host = (k, n = 'Host') => ({ k, p: 8380, a: ['10.0.0.5'], n });
const ID1 = '11111111-1111-4111-8111-111111111111';
const ID2 = '22222222-2222-4222-8222-222222222222';
const site = (id, name, hosts, extra = {}) => ({ id, name, rev: 1, at: 1000, hosts: hosts.map((k) => host(k)), others: [], items: [], ...extra });
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('Sites shared with the Meter Hosts they name', () => {
  let dir; let local; let exchange; let peers; let changes;

  // A stand-in Meter Host that keeps Sites the way a real one does.
  function peer(id, { writable = true } = {}) {
    const store = new SharedSites({ userDataDir: fs.mkdtempSync(path.join(dir, 'peer-')) });
    const sent = [];
    const it = { id, store, sent, writable, send: async (entry) => {
      sent.push(entry);
      const answer = entry.removed ? store.remove(entry) : store.put(entry);
      const [kept] = data.sites([answer.site]);
      return answer.success ? { success: true } : { success: false, ...(kept ? { site: kept } : {}) };
    } };
    peers.push(it);
    return it;
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-exchange-'));
    local = new LocalSites({ userDataDir: dir });
    peers = [];
    changes = 0;
    exchange = new SiteExchange({ local, peers: () => peers.filter((p) => p.writable), minGapMs: 0 });
    exchange.on('changed', () => { changes += 1; });
  });
  afterEach(() => { exchange.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  it('takes a Site a Meter Host keeps, and says so once', async () => {
    exchange.hear(A, [site(ID1, 'Hilltop', [A, B])]);
    assert.deepEqual(local.list().map((s) => [s.name, s.hosts.map((h) => h.k)]), [['Hilltop', [A, B]]]);
    assert.equal(changes, 1);
    exchange.hear(A, [site(ID1, 'Hilltop', [A, B])]);
    assert.equal(changes, 1, 'the same again changes nothing');
  });

  it('hands its own later Site to the Meter Hosts it names, and to no other', async () => {
    const a = peer(A); const b = peer(B); const c = peer(C);
    for (const p of peers) exchange.hear(p.id, []);
    local.place(host(A), { name: 'Hilltop' });
    local.place(host(B), { id: local.list()[0].id });
    await exchange.settle();
    assert.deepEqual(a.store.list().map((s) => s.hosts.map((h) => h.k)), [[A, B]]);
    assert.deepEqual(b.store.list().map((s) => s.hosts.map((h) => h.k)), [[A, B]]);
    assert.deepEqual(c.sent, [], 'a Meter Host the Site does not name is told nothing');
    const before = a.sent.length;
    await exchange.settle();
    assert.equal(a.sent.length, before, 'and nothing is sent twice');
  });

  it('sends nothing to a Meter Host whose switch is off, or that it has not heard from', async () => {
    const off = peer(A, { writable: false }); const unheard = peer(B);
    exchange.hear(A, []);
    local.place(host(A), { name: 'Hilltop' });
    local.place(host(B), { id: local.list()[0].id });
    await exchange.settle();
    assert.deepEqual(off.sent, []);
    assert.deepEqual(unheard.sent, []);
  });

  it('tells a Meter Host that it was taken out of a Site, and that a Site is gone', async () => {
    const a = peer(A); const b = peer(B);
    exchange.hear(A, []); exchange.hear(B, []);
    local.place(host(A), { name: 'Hilltop' });
    local.place(host(B), { id: local.list()[0].id });
    await exchange.settle();
    local.place(host(B), null);
    await exchange.settle();
    assert.deepEqual(b.store.list().map((s) => s.hosts.map((h) => h.k)), [[A]], 'the one taken out learns so');
    local.place(host(A), null);
    await exchange.settle();
    assert.deepEqual(a.store.list().map((s) => s.removed), [true]);
    assert.deepEqual(b.store.list().map((s) => s.removed), [true]);
  });

  it('takes the later one when a Meter Host already keeps a later change', async () => {
    const a = peer(A);
    a.store.put(site(ID1, 'Renamed on a phone', [A], { rev: 5, at: 5000 }));
    local.take(site(ID1, 'Hilltop', [A], { rev: 1, at: 1000 }));
    local.rename(ID1, 'Renamed here'); // this window's own change, rev 2
    exchange.hear(A, [site(ID1, 'Hilltop', [A], { rev: 1, at: 1000 })]); // what it said long ago
    await tick(); await tick();
    assert.equal(local.list()[0].name, 'Renamed on a phone');
    assert.equal(local.list()[0].rev, 5);
  });

  it('this computer\'s own record for phones is one more Meter Host, written without a switch', async () => {
    const own = new SharedSites({ userDataDir: fs.mkdtempSync(path.join(dir, 'own-')) });
    exchange.stop();
    exchange = new SiteExchange({ local, minGapMs: 0, self: () => ({ id: C, list: () => own.list(), send: async (entry) => (entry.removed ? own.remove(entry) : own.put(entry)) }) });
    own.put(site(ID1, 'Made on a phone', [C]));
    await exchange.settle();
    assert.deepEqual(local.list().map((s) => s.name), ['Made on a phone']);
    local.rename(ID1, 'Renamed here');
    await exchange.settle();
    assert.equal(own.list()[0].name, 'Renamed here');
  });

  describe('a Meter Host that cannot be trusted', () => {
    it('cannot change or remove a Site it has no part in', () => {
      local.take(site(ID1, 'Mine', [B]));
      exchange.hear(A, [site(ID1, 'Taken over', [C], { rev: 9, at: 9000 })]);
      assert.equal(local.list()[0].name, 'Mine');
      exchange.hear(A, [{ id: ID1, rev: 9, at: 9000, removed: true }]);
      assert.equal(local.list().length, 1);
      assert.equal(changes, 0);
    });

    it('can take itself out of a Site, and no more than the Sites it is in', () => {
      local.take(site(ID1, 'Shared', [A, B]));
      local.take(site(ID2, 'Other', [C]));
      exchange.hear(A, [site(ID1, 'Shared', [B], { rev: 2, at: 2000 }), { id: ID2, rev: 9, at: 9000, removed: true }]);
      assert.deepEqual(local.list().map((s) => [s.name, s.hosts.map((h) => h.k)]), [['Shared', [B]], ['Other', [C]]]);
    });

    it('cannot reach another Meter Host through this computer', async () => {
      const a = peer(A); const b = peer(B);
      b.store.put(site(ID2, 'B\'s own', [B]));
      local.take(site(ID2, 'B\'s own', [B]));
      exchange.hear(B, b.store.list());
      // A says it has a Site that takes B.
      exchange.hear(A, [site(ID1, 'A took B', [A, B], { rev: 3, at: 3000 })]);
      await exchange.settle();
      assert.deepEqual(local.list().map((s) => s.name), ['A took B'], 'this computer shows what A said');
      assert.deepEqual(b.sent, [], 'but B is told nothing of it');
      assert.deepEqual(b.store.list().map((s) => s.name), ['B\'s own']);
      assert.deepEqual(a.sent, []);

      // It stays so after a restart.
      exchange.stop();
      local = new LocalSites({ userDataDir: dir });
      exchange = new SiteExchange({ local, peers: () => peers, minGapMs: 0 });
      exchange.hear(A, a.store.list()); exchange.hear(B, b.store.list());
      await exchange.settle();
      assert.deepEqual(b.sent, []);
      assert.equal(fs.statSync(path.join(dir, 'sites-from-others.json')).mode & 0o777, 0o600);

      // Once this window changes the Site, that change is this computer's own, and is handed on.
      local.rename(ID1, 'Renamed here');
      await exchange.settle();
      assert.deepEqual(b.store.list().filter((s) => !s.removed).map((s) => s.name), ['Renamed here']);
    });

    it('cannot leave a Site that can never be changed again', () => {
      const far = Date.now() + 365 * 24 * 60 * 60 * 1000;
      assert.deepEqual(data.sites([site(ID1, 'Stuck', [A], { rev: 1e9 })]), []);
      assert.deepEqual(data.sites([site(ID1, 'Stuck', [A], { at: far })]), []);
      assert.deepEqual(data.sites([{ id: ID1, rev: 1e9, at: 1, removed: true }]), []);
      assert.equal(data.sites([site(ID1, 'Fine', [A], { rev: 1e6 })]).length, 1);
    });

    it('is held to the number and shape of Sites a Meter Host keeps', () => {
      const many = Array.from({ length: 500 }, (_, i) => site(`${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`, 'S', [A]));
      assert.equal(data.sites(many).length, data.LIMITS.siteEntries);
      assert.deepEqual(data.sites([{ ...site(ID1, 'x', [A]), password: 'secret', hosts: [{ ...host(A), password: 'secret' }] }])
        .map((s) => JSON.stringify(s).includes('secret')), [false]);
      assert.deepEqual(data.sites([site(ID1, '<script>', [A]), site(ID1, 'twice', [A]), { id: 'no' }, null, 'x']).map((s) => s.name), ['<script>']);
      assert.deepEqual(data.sites('nonsense'), []);
    });

    it('is listened to once in a while, however often it speaks, and the last word counts', async () => {
      exchange.stop();
      exchange = new SiteExchange({ local, minGapMs: 40 });
      let acted = 0;
      const act = exchange._act.bind(exchange);
      exchange._act = (...args) => { acted += 1; act(...args); };
      for (let i = 1; i <= 200; i += 1) exchange.hear(A, [site(ID1, `Name ${i}`, [A], { rev: i, at: 1000 + i })]);
      assert.equal(acted, 1);
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.equal(acted, 2);
      assert.equal(local.list()[0].name, 'Name 200');
    });

    it('is forgotten when it is no longer connected', async () => {
      const a = peer(A);
      exchange.hear(A, []);
      exchange.lost(A);
      local.place(host(A), { name: 'Hilltop' });
      await exchange.settle();
      assert.deepEqual(a.sent, [], 'what it keeps is unknown until it says so again');
    });
  });
});
