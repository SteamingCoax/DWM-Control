'use strict';
// lib/core/local-sites.js: the Sites this computer's own window groups Meter Hosts into.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { LocalSites, FILE_NAME } = require('../lib/core/local-sites');
const { cleanSite } = require('../lib/core/shared-sites');

const root = path.join(__dirname, '..');
const host = (letter, name = `Host-${letter}`) => ({ k: letter.repeat(43), p: 8380, a: ['10.0.0.5'], n: name });
const A = host('A');
const B = host('B');

describe('the desktop app\'s own Sites', () => {
  let dir;
  let sites;
  let clock;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-sites-'));
    clock = 1000;
    sites = new LocalSites({ userDataDir: dir, now: () => clock });
  });
  const names = () => sites.list().map((site) => [site.name, site.hosts.map((h) => h.n)]);

  it('a Meter Host is placed in a new Site, in an existing one, or in none', () => {
    const made = sites.place(A, { name: '  Home station ' });
    assert.equal(made.success, true);
    assert.deepEqual(names(), [['Home station', ['Host-A']]]);
    const id = made.sites[0].id;
    assert.match(id, /^[0-9A-F-]{36}$/);

    assert.equal(sites.place(B, { id: id.toLowerCase() }).success, true);
    assert.deepEqual(names(), [['Home station', ['Host-A', 'Host-B']]]);
    assert.equal(sites.place(B, { id }).success, true, 'placing it where it is changes nothing');
    assert.equal(sites.list()[0].rev, 2);

    assert.equal(sites.place(A, null).success, true);
    assert.deepEqual(names(), [['Home station', ['Host-B']]]);
    assert.equal(sites.place(B, null).success, true);
    assert.deepEqual(names(), [], 'a Site with no Meter Host left is gone');
    assert.equal(sites.place(B, null).success, true);
  });

  it('a Meter Host belongs to one Site', () => {
    sites.place(A, { name: 'One' });
    sites.place(B, { name: 'Two' });
    const two = sites.list().find((site) => site.name === 'Two').id;
    sites.place(A, { id: two });
    assert.deepEqual(names(), [['Two', ['Host-B', 'Host-A']]]);
    sites.place(A, { name: 'Three' });
    assert.deepEqual(names().sort(), [['Three', ['Host-A']], ['Two', ['Host-B']]]);
  });

  it('refuses what is not a Site or a Meter Host, and says so', () => {
    assert.equal(sites.place(A, { name: '' }).code, 'BAD_REQUEST');
    assert.equal(sites.place(A, { name: 'x'.repeat(49) }).code, 'BAD_REQUEST');
    assert.equal(sites.place(A, { name: 'two\nlines' }).code, 'BAD_REQUEST');
    assert.equal(sites.place(A, { id: '6F1E2B7A-1111-4222-8333-444455556666' }).code, 'NO_SITE');
    assert.equal(sites.place(A, 'text').code, 'BAD_REQUEST');
    assert.equal(sites.place(null, { name: 'x' }).code, 'BAD_REQUEST');
    assert.equal(sites.place({ k: 'short', p: 1, a: ['x'], n: 'n' }, { name: 'x' }).code, 'BAD_REQUEST');
    assert.equal(sites.place({ ...A, a: ['not an address!'] }, { name: 'x' }).code, 'BAD_REQUEST');
    assert.deepEqual(sites.list(), []);
  });

  it('a Site is renamed', () => {
    const id = sites.place(A, { name: 'Old' }).sites[0].id;
    assert.equal(sites.rename(id, 'New').success, true);
    assert.deepEqual(names(), [['New', ['Host-A']]]);
    assert.equal(sites.rename(id, '').code, 'BAD_REQUEST');
    assert.equal(sites.rename('nope', 'x').code, 'NO_SITE');
  });

  it('is a file of its own, in the shape a phone\'s Site has, with no password', () => {
    sites.place({ ...A, password: 'secret-thing', extra: 1 }, { name: 'Home' });
    const file = path.join(dir, FILE_NAME);
    assert.equal(FILE_NAME, 'sites.json');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const text = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /secret-thing|password|extra/);
    const [kept] = JSON.parse(text).sites;
    assert.deepEqual(cleanSite(kept), kept, 'what is kept is a Site as the phone API describes it');
    assert.equal(fs.existsSync(path.join(dir, 'shared-sites.json')), false, 'not the Sites this Meter Host keeps for phones');
    // ...and survives a restart.
    assert.deepEqual(new LocalSites({ userDataDir: dir }).list(), sites.list());
  });

  it('stays with this window: not in the core, a browser or a phone', () => {
    const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
    for (const file of ['lib/core/app-core.js', 'lib/web/remote-app.js', 'lib/web/headless.js', 'lib/web/client/bridge.js']) {
      assert.doesNotMatch(read(file), /local-sites|paired-hosts-sites|set-site/, file);
    }
    assert.doesNotMatch(read('lib/core/local-sites.js'), /require\('electron'\)/);
  });
});

describe('what compares two Meters, kept in a Site', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { LocalSites: Sites } = require('../lib/core/local-sites');
  const pin = (letter) => letter.repeat(43);
  const host = (k, n = 'Host') => ({ k, p: 8380, a: ['10.0.0.5'], n });
  const A = pin('A'); const B = pin('B'); const C = pin('C');
  let dir; let sites; let id;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-items-'));
    sites = new Sites({ userDataDir: dir });
    sites.place(host(A), { name: 'Hilltop' });
    id = sites.list()[0].id;
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const swr = (first, second, extra = {}) => ({ kind: 'swr', first, second, ...extra });

  it('is kept with an id of its own, counts as made here, and can be changed and removed', () => {
    const made = sites.putItem(id, swr({ k: A, m: 'usbmodem:1' }, { k: A, m: 'usbmodem:2' }));
    assert.equal(made.success, true);
    assert.match(made.item, /^[0-9A-F-]{36}$/);
    assert.deepEqual(sites.list()[0].items, [{ id: made.item, kind: 'swr', first: { k: A, m: 'usbmodem:1' }, second: { k: A, m: 'usbmodem:2' } }]);
    assert.equal(sites.madeHere(sites.find(id)), true);
    sites.putItem(id, swr({ k: A, m: 'usbmodem:1' }, { k: A, m: 'usbmodem:3' }, { id: made.item, name: ' Antenna ' }));
    assert.deepEqual(sites.list()[0].items.map((i) => [i.second.m, i.name]), [['usbmodem:3', 'Antenna']]);
    assert.equal(sites.removeItem(id, made.item).success, true);
    assert.deepEqual(sites.list()[0].items, []);
  });

  it('names a Meter Host of another Site only while something compares its Meters', () => {
    const describe = (k) => (k === B ? host(B, 'Barn') : null);
    const made = sites.putItem(id, swr({ k: A, m: 'a' }, { k: B, m: 'b' }), describe);
    assert.deepEqual(sites.list()[0].others.map((h) => h.n), ['Barn']);
    assert.deepEqual(sites.list()[0].hosts.map((h) => h.k), [A], 'it does not join the Site');
    sites.removeItem(id, made.item);
    assert.deepEqual(sites.list()[0].others, []);
    assert.equal(sites.putItem(id, swr({ k: A, m: 'a' }, { k: C, m: 'c' }), describe).code, 'NO_HOST');
  });

  it('is refused when any part does not fit, and nothing is kept', () => {
    const before = JSON.stringify(sites.list());
    for (const bad of [
      swr({ k: A, m: '' }, { k: A, m: 'b' }), swr({ k: A, m: 'a|b' }, { k: A, m: 'b' }), swr({ k: A, m: 'x'.repeat(200) }, { k: A, m: 'b' }),
      { kind: 'SWR!', first: { k: A, m: 'a' }, second: { k: A, m: 'b' } }, swr(null, { k: A, m: 'b' }), swr({ k: A, m: 'a' }, { k: A, m: 'b' }, { id: 'not-an-id' }),
    ]) assert.equal(sites.putItem(id, bad).success, false);
    assert.equal(sites.putItem('nope', swr({ k: A, m: 'a' }, { k: A, m: 'b' })).code, 'NO_SITE');
    assert.equal(JSON.stringify(sites.list()), before);
    for (let i = 0; i < 16; i += 1) assert.equal(sites.putItem(id, swr({ k: A, m: `a${i}` }, { k: A, m: 'b' })).success, true);
    assert.equal(sites.putItem(id, swr({ k: A, m: 'one more' }, { k: A, m: 'b' })).success, false, 'a Site holds only so many');
  });
});
