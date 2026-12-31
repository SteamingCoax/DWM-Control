'use strict';
// lib/core/shared-sites.js: the Sites a Meter Host keeps for paired phones, every part of
// them sent by a remote device; and the channels that reach them.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SharedSites, cleanSite, isNewer, LIMITS } = require('../lib/core/shared-sites');
const { startSimServer } = require('./helpers/sim-server');
const { TestBrowser, waitFor } = require('./helpers/web-client');

const uuid = (n) => `ABCDEF00-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ID_A = uuid(1);
const ID_B = uuid(2);

const host = (letter, name) => ({ k: letter.repeat(43), p: 8380, a: ['10.0.0.5', 'shack.local'], n: name });
const HA = host('a', 'Shack');
const HB = host('b', 'Tower');

const site = (over = {}) => ({ id: ID_A, name: 'Home', rev: 1, at: 1000, hosts: [HA], others: [], items: [], ...over });
const item = (over = {}) => ({ id: uuid(100), kind: 'swr', first: { k: HA.k, m: 'usbmodem:1' }, ...over });

describe('the shared sites store', () => {
  let dir;
  let store;
  const file = () => path.join(dir, 'shared-sites.json');
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-sites-'));
    store = new SharedSites({ userDataDir: dir });
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('keeps a site, lists it, and reads it back from disk', () => {
    const result = store.put(site({ items: [item()] }));
    assert.equal(result.success, true);
    assert.equal(result.changed, true);
    assert.deepEqual(store.list(), [site({ items: [item()] })]);
    assert.deepEqual(new SharedSites({ userDataDir: dir }).list(), [site({ items: [item()] })]);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file()).mode & 0o777, 0o600);
  });

  it('puts ids in upper case', () => {
    assert.equal(store.put(site({ id: ID_A.toLowerCase(), items: [item({ id: uuid(100).toLowerCase() })] })).success, true);
    assert.equal(store.list()[0].id, ID_A);
    assert.equal(store.list()[0].items[0].id, uuid(100));
  });

  const nine = Array.from({ length: 9 }, (_, i) => `10.0.0.${i + 1}`);
  const many = (letters) => [...letters].map((l) => host(l, l));
  const BAD = [
    ['no hosts and no others', { hosts: [], others: [] }],
    ['a short key pin', { hosts: [{ ...HA, k: 'a'.repeat(42) }] }],
    ['a long key pin', { hosts: [{ ...HA, k: 'a'.repeat(44) }] }],
    ['a key pin that is not base64url', { hosts: [{ ...HA, k: `${'a'.repeat(42)}+` }] }],
    ['port 0', { hosts: [{ ...HA, p: 0 }] }],
    ['port 70000', { hosts: [{ ...HA, p: 70000 }] }],
    ['an address with a space', { hosts: [{ ...HA, a: ['shack local'] }] }],
    ['an address with a slash', { hosts: [{ ...HA, a: ['10.0.0.5/x'] }] }],
    ['more than 8 addresses', { hosts: [{ ...HA, a: nine }] }],
    ['more than 8 hosts and others', { hosts: many('abcde'), others: many('fghi') }],
    ['the same key twice in hosts', { hosts: [HA, { ...HA }] }],
    ['the same key in hosts and others', { hosts: [HA], others: [HA] }],
    ['an empty name', { name: '' }],
    ['a name over 48 characters', { name: 'x'.repeat(49) }],
    ['a name with a newline', { name: 'two\nlines' }],
    ['rev 0', { rev: 0 }],
    ['a rev that is not an integer', { rev: 1.5 }],
    ['at 0', { at: 0 }],
    ['more than 16 items', { items: Array.from({ length: 17 }, (_, i) => item({ id: uuid(100 + i) })) }],
    ['an item of a host the site does not name', { items: [item({ first: { k: HB.k, m: 'usbmodem:1' } })] }],
    ['a meter key with |', { items: [item({ first: { k: HA.k, m: 'a|b' } })] }],
    ['an empty meter key', { items: [item({ first: { k: HA.k, m: '' } })] }],
    ['the kind SWR', { items: [item({ kind: 'SWR' })] }],
    ['the kind swr1', { items: [item({ kind: 'swr1' })] }],
    ['two items with one id', { items: [item(), item()] }],
    ['items that are not an array', { items: {} }],
  ];
  for (const [what, over] of BAD) {
    it(`refuses ${what}`, () => {
      const result = store.put(site(over));
      assert.equal(result.success, false);
      assert.equal(result.code, 'BAD_REQUEST');
      assert.equal(cleanSite(site(over)), null);
      assert.deepEqual(store.list(), []);
      assert.equal(fs.existsSync(file()), false, 'nothing was written');
    });
  }

  it('keeps a kind it does not know', () => {
    assert.equal(store.put(site({ items: [item({ kind: 'phase' })] })).success, true);
    assert.equal(store.list()[0].items[0].kind, 'phase');
  });

  it('lets the later change win', () => {
    assert.equal(isNewer({ rev: 2, at: 1 }, { rev: 1, at: 9 }), true);
    assert.equal(isNewer({ rev: 1, at: 2 }, { rev: 1, at: 1 }), true);
    assert.equal(isNewer({ rev: 1, at: 1 }, { rev: 1, at: 1 }), false);

    store.put(site({ name: 'one' }));
    assert.equal(store.put(site({ name: 'two', rev: 2 })).success, true);
    assert.equal(store.list()[0].name, 'two');

    const stale = store.put(site({ name: 'old', rev: 1, at: 5000 }));
    assert.equal(stale.success, false);
    assert.equal(stale.code, 'STALE');
    assert.deepEqual(stale.site, site({ name: 'two', rev: 2 }));

    assert.equal(store.put(site({ name: 'three', rev: 2, at: 2000 })).success, true);
    assert.equal(store.list()[0].name, 'three');

    const again = store.put(site({ name: 'three', rev: 2, at: 2000 }));
    assert.equal(again.success, true);
    assert.equal(again.changed, false);
  });

  it('takes a Meter Host from the site that had it, removing a site left with nothing', () => {
    store.put(site({ rev: 3 }));
    assert.equal(store.put(site({ id: ID_B, name: 'Field', at: 2000 })).success, true);
    const a = store.list().find((s) => s.id === ID_A);
    assert.deepEqual(a, { id: ID_A, rev: 4, at: a.at, removed: true });
    assert.ok(Number.isSafeInteger(a.at) && a.at > 1000);
    assert.deepEqual(store.list().find((s) => s.id === ID_B).hosts, [HA]);
  });

  it('keeps a taken Meter Host described where an item still compares its meters', () => {
    const compare = item({ second: { k: HB.k, m: 'usbmodem:2' } });
    store.put(site({ hosts: [HA, HB], items: [compare] }));
    store.put(site({ id: ID_B, name: 'Field', at: 2000 }));
    const a = store.list().find((s) => s.id === ID_A);
    assert.deepEqual(a.hosts, [HB]);
    assert.deepEqual(a.others, [HA]);
    assert.deepEqual(a.items, [compare]);
    assert.equal(a.rev, 2);
    assert.equal(a.removed, undefined);
  });

  it('does not take a Meter Host that a site only names in others', () => {
    store.put(site());
    store.put(site({ id: ID_B, name: 'Field', hosts: [HB], others: [HA] }));
    assert.deepEqual(store.list().find((s) => s.id === ID_A), site());
  });

  it('keeps a removal, refuses an older one, and lets a later put bring the site back', () => {
    store.put(site({ rev: 2 }));
    const older = store.remove({ id: ID_A, rev: 1, at: 5000 });
    assert.equal(older.success, false);
    assert.equal(older.code, 'STALE');
    assert.deepEqual(store.list(), [site({ rev: 2 })]);

    assert.equal(store.remove({ id: ID_A, rev: 3, at: 3000 }).success, true);
    assert.deepEqual(store.list(), [{ id: ID_A, rev: 3, at: 3000, removed: true }]);
    assert.deepEqual(new SharedSites({ userDataDir: dir }).list(), store.list());

    assert.equal(store.put(site({ rev: 4, at: 4000 })).success, true);
    assert.deepEqual(store.list(), [site({ rev: 4, at: 4000 })]);
  });

  it('keeps the removal of a site it never saw', () => {
    assert.equal(store.remove({ id: ID_B.toLowerCase(), rev: 1, at: 10 }).success, true);
    assert.deepEqual(store.list(), [{ id: ID_B, rev: 1, at: 10, removed: true }]);
  });

  it('keeps only so many sites, and still updates those it has', () => {
    const numbered = (i, over = {}) => site({ id: uuid(i), hosts: [{ ...HA, k: String(i).padStart(43, 'k') }], ...over });
    for (let i = 1; i <= LIMITS.sites; i += 1) assert.equal(store.put(numbered(i)).success, true, `site ${i}`);
    const full = store.put(numbered(LIMITS.sites + 1));
    assert.equal(full.success, false);
    assert.equal(full.code, 'FULL');
    assert.equal(store.put(numbered(1, { name: 'renamed', rev: 2 })).success, true);
    assert.equal(store.list().length, LIMITS.sites);
  });

  it('serves an empty list from a file that is not JSON', () => {
    fs.writeFileSync(file(), '{not json');
    assert.deepEqual(store.list(), []);
  });

  it('serves only the entries of a file that pass the checks', () => {
    fs.writeFileSync(file(), JSON.stringify({ version: 1, sites: [site(), site({ id: ID_B, name: '' })] }));
    assert.deepEqual(store.list(), [site()]);
  });
});

// The desktop window, as main.js presents it to the core.
function localViewer(core, clientId = 'local') {
  const events = [];
  const send = (channel, payload) => events.push({ channel, payload });
  core.attachClient(clientId, { isLocal: true, send });
  const ctx = { clientId, remote: false, getPermissions: () => null, send };
  return { events, ctx, call: (channel, ...args) => core.invoke(channel, ctx, ...args), of: (type) => events.filter((e) => e.payload.type === type) };
}

describe('the sites channels', () => {
  let s;
  let browsers = [];
  const start = async (options = {}) => {
    s = await startSimServer({
      serverOptions: { limits: { loginFailDelayMs: 0 } },
      meterOptions: { scanMs: 20, rateMs: 20, pacingMs: 0, timeoutMs: 200, probeTimeoutMs: 200 },
      hubOptions: { frameGapMs: 1, listCacheMs: 0 },
      ...options,
    });
    return s;
  };
  const signIn = async () => {
    const browser = await TestBrowser.signIn(s.origin, s.password);
    browsers.push(browser);
    return browser;
  };
  afterEach(async () => {
    for (const browser of browsers) browser.closeEvents();
    browsers = [];
    if (s) await s.stop();
    s = null;
  });

  it('with the default switches: a browser may list sites, not change them', async () => {
    await start();
    const browser = await signIn();
    assert.deepEqual(await browser.rpc('sites-list'), { success: true, sites: [] });
    const put = await browser.rpc('site-put', { site: site() });
    assert.equal(put.success, false);
    assert.equal(put.notAllowed, true);
    const removed = await browser.rpc('site-remove', { id: ID_A, rev: 1, at: 1000 });
    assert.equal(removed.success, false);
    assert.equal(removed.notAllowed, true);
    assert.deepEqual(await browser.rpc('sites-list'), { success: true, sites: [] });
    assert.equal(fs.existsSync(path.join(s.dataDir, 'shared-sites.json')), false);
  });

  it('with "change sites" on: put and remove, and other viewers are told', async () => {
    await start({ permissions: { sites: true } });
    const browser = await signIn();
    const watcher = await signIn();
    await watcher.openEvents();
    await watcher.rpc('meters-subscribe');

    const put = await browser.rpc('site-put', { site: site() });
    assert.equal(put.success, true);
    assert.equal('changed' in put, false);
    assert.deepEqual(await browser.rpc('sites-list'), { success: true, sites: [site()] });
    await waitFor(() => watcher.named('sites-event').length >= 1, 1500, 'the sites event');
    assert.deepEqual(watcher.named('sites-event')[0].data, { type: 'sites', sites: [site()] });

    const removed = await browser.rpc('site-remove', { id: ID_A, rev: 2, at: 2000 });
    assert.equal(removed.success, true);
    assert.equal('changed' in removed, false);
    await waitFor(() => watcher.named('sites-event').length >= 2, 1500, 'the removal');
    assert.deepEqual(watcher.named('sites-event')[1].data, { type: 'sites', sites: [{ id: ID_A, rev: 2, at: 2000, removed: true }] });
  });

  it('names the switch in the session', async () => {
    await start();
    const browser = await signIn();
    const session = await browser.get('/api/session');
    assert.equal(session.status, 200);
    assert.ok(Object.keys(session.json.permissions).includes('sites'));
  });

  it('lets the local window put a site with every switch off', async () => {
    await start();
    const viewer = localViewer(s.core);
    const put = await viewer.call('site-put', { site: site() });
    assert.equal(put.success, true);
    assert.equal('changed' in put, false);
    assert.deepEqual(await viewer.call('sites-list'), { success: true, sites: [site()] });
  });
});
