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
    local.take(site(ID1, 'Hilltop', [A], { rev: 1, at: 1000 }), A);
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

  it('stops telling a Meter Host about a Site once it has been told it is out of it', async () => {
    const a = peer(A); peer(B);
    exchange.hear(A, []); exchange.hear(B, []);
    local.place(host(A), { name: 'Hilltop' });
    const id = local.list()[0].id;
    local.place(host(B), { id });
    await exchange.settle();
    local.place(host(A), null);
    await exchange.settle();
    const toldOut = a.sent.length;
    assert.deepEqual(a.store.list().map((s) => s.hosts.map((h) => h.k)), [[B]]);
    // It keeps claiming the old copy; later changes are still not its business.
    exchange.hear(A, [site(id, 'Hilltop', [A, B], { rev: 2, at: 1000 })]);
    local.place(host(C, 'Secret'), { id });
    local.rename(id, 'Renamed');
    await exchange.settle();
    assert.equal(a.sent.length, toldOut, 'nothing more of the Site reaches it');
    assert.ok(!JSON.stringify(a.sent).includes('Secret'));
  });

  it('offers a change again when the Meter Host did not answer, and lets a slow one hold up no other', async () => {
    const a = peer(A); const b = peer(B);
    let release; let calls = 0;
    a.send = () => { calls += 1; return new Promise((resolve) => { release = () => resolve({ success: false, unreachable: true }); }); };
    exchange.hear(A, []); exchange.hear(B, []);
    local.place(host(A), { name: 'Hilltop' });
    local.place(host(B), { id: local.list()[0].id });
    const run = exchange.settle();
    await tick(); await tick();
    assert.equal(b.store.list().length, 1, 'B has it while A has still not answered');
    release(); await run;
    const second = exchange.settle();
    await tick(); await tick();
    assert.equal(calls, 2, 'and A is offered it again');
    release(); await second;
  });

  it('says nothing, and keeps nothing, when the Sites cannot be written', async () => {
    const a = peer(A); const b = peer(B);
    exchange.hear(A, []); exchange.hear(B, []);
    const write = fs.writeFileSync;
    fs.writeFileSync = () => { throw new Error('disk full'); };
    try {
      exchange.hear(A, [site(ID1, 'From A', [A, B])]);
      await exchange.settle();
    } finally { fs.writeFileSync = write; }
    assert.deepEqual(local.list(), [], 'what is kept is what the file says');
    assert.deepEqual(b.sent, []);
    assert.deepEqual(a.sent, []);
    assert.equal(changes, 0);
  });

  it('writes each file once for a whole list', () => {
    const write = fs.renameSync; let writes = 0;
    fs.renameSync = (...args) => { writes += 1; return write(...args); };
    try {
      exchange.hear(A, Array.from({ length: 8 }, (_, i) => site(`0000000${i}-1111-4111-8111-111111111111`, `S${i}`, [pin(String(i))], { others: [host(A)] })));
    } finally { fs.renameSync = write; }
    assert.equal(local.list().length, 8);
    assert.equal(writes, 2, 'the Sites, and what is known about them');
  });

  describe('a Meter Host that cannot be trusted', () => {
    it('cannot change or remove a Site it has no part in, even by writing itself into it', () => {
      local.take(site(ID1, 'Mine', [B, C]), B);
      exchange.hear(A, [site(ID1, 'Taken over', [C], { rev: 9, at: 9000 })]);
      exchange.hear(A, [site(ID1, 'Owned', [A], { rev: 9, at: 9000 })]);
      exchange.hear(A, [{ id: ID1, rev: 9, at: 9000, removed: true }]);
      exchange.hear(A, [site(ID1, 'Joined', [A, B, C], { rev: 9, at: 9000 })]);
      assert.deepEqual(local.list().map((s) => [s.name, s.hosts.map((h) => h.k)]), [['Mine', [B, C]]]);
      assert.equal(changes, 0);
      // A Meter Host that is in it can: that is how this computer learns A was added.
      exchange.hear(B, [site(ID1, 'Joined', [A, B, C], { rev: 2, at: 2000 })]);
      assert.equal(local.list()[0].name, 'Joined');
    });

    it('can take itself out of a Site, and no more than the Sites it is in', () => {
      local.take(site(ID1, 'Shared', [A, B]), B);
      local.take(site(ID2, 'Other', [C]), C);
      exchange.hear(A, [site(ID1, 'Shared', [B], { rev: 2, at: 2000 }), { id: ID2, rev: 9, at: 9000, removed: true }]);
      assert.deepEqual(local.list().map((s) => [s.name, s.hosts.map((h) => h.k)]), [['Shared', [B]], ['Other', [C]]]);
    });

    it('cannot pull a Meter Host out of a Site it has no part in; that Meter Host\'s own word moves it', () => {
      local.take(site(ID2, 'B\'s own', [B, C]), B);
      const grab = site(ID1, 'A took B', [A, B], { rev: 3, at: 3000 });
      exchange.hear(A, [grab]);
      assert.deepEqual(local.list().map((s) => s.name), ['B\'s own']);
      // B itself says it left: now A's Site can have it, without A saying so again.
      exchange.hear(B, [site(ID2, 'B\'s own', [C], { rev: 2, at: 2000 })]);
      assert.deepEqual(local.list().map((s) => [s.name, s.hosts.map((h) => h.k)]), [['B\'s own', [C]], ['A took B', [A, B]]]);
    });

    it('cannot reach another Meter Host through this computer', async () => {
      const a = peer(A); const b = peer(B);
      exchange.hear(B, []);
      exchange.hear(A, [site(ID1, 'From A', [A, B], { rev: 3, at: 3000 })]);
      await exchange.settle();
      assert.deepEqual(local.list().map((s) => s.name), ['From A'], 'this computer shows what A said');
      assert.deepEqual(b.sent, [], 'but B is told nothing of it');
      assert.deepEqual(a.sent, []);

      // It stays so after a restart, and when what is known about the Sites is lost or damaged.
      for (const damage of [() => {}, () => fs.writeFileSync(path.join(dir, 'sites-made-here.json'), '{not json'), () => fs.rmSync(path.join(dir, 'sites-made-here.json'))]) {
        exchange.stop();
        damage();
        local = new LocalSites({ userDataDir: dir });
        exchange = new SiteExchange({ local, peers: () => peers, minGapMs: 0 });
        exchange.hear(A, a.store.list()); exchange.hear(B, b.store.list());
        await exchange.settle();
        assert.deepEqual(b.sent, []);
      }

      // Once this window changes the Site, that change is this computer's own, and is handed on.
      local.rename(ID1, 'Renamed here');
      await exchange.settle();
      assert.deepEqual(b.store.list().map((s) => s.name), ['Renamed here']);
      if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, 'sites-made-here.json')).mode & 0o777, 0o600);
    });

    it('cannot fill this computer with Sites, or push out what this window removed', () => {
      const junk = (i, extra = {}) => site(`${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`, `Junk ${i}`, [pin(String.fromCharCode(97 + (i % 26)))], { others: [host(A)], ...extra });
      exchange.hear(A, Array.from({ length: 32 }, (_, i) => junk(i)));
      assert.equal(local.list().length, 8, 'one Meter Host brings only so many');
      // Removing them does not make room for more: the removals count as its own too.
      exchange.hear(A, Array.from({ length: 32 }, (_, i) => ({ id: junk(i).id, rev: 5, at: 5000, removed: true })));
      exchange.hear(A, Array.from({ length: 32 }, (_, i) => junk(i + 40)));
      assert.equal(local.list().length, 0);
      assert.ok(local.entries().length <= 8);
      // And this window can still make its own.
      assert.equal(local.place(host(B), { name: 'Mine' }).success, true);
    });

    it('cannot leave a Site that can never be changed again, nor stop later changes being taken', () => {
      const far = Date.now() + 365 * 24 * 60 * 60 * 1000;
      assert.deepEqual(data.sites([site(ID1, 'Stuck', [A], { at: far })]), []);
      exchange.hear(A, [site(ID1, 'Stuck', [A], { rev: 1e9 })]);
      exchange.hear(A, [{ ...site(ID1, 'Stuck', [A]), rev: 5e6 }]);
      assert.deepEqual(local.list(), []);
      exchange.hear(A, [site(ID1, 'At the limit', [A, B], { rev: 1e6 })]);
      assert.equal(local.rename(ID1, 'Still mine to change').success, true);
      // An honest Meter Host that is a little ahead of that is still heard.
      exchange.hear(B, [site(ID1, 'From B', [A, B], { rev: 1e6 + 5, at: 2000 })]);
      assert.equal(local.list()[0].name, 'From B');
      exchange.hear(B, [site(ID1, 'Far ahead', [A, B], { rev: 5e6, at: 3000 })]);
      assert.equal(local.list()[0].name, 'From B');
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
