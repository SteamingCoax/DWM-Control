'use strict';
// The Sites this computer's own window shows (docs/adr/0006): a local file in the shape
// a phone's Site has (docs/phone-api.md "Sites"). Kept and checked by the same code that
// keeps a Meter Host's Sites for its phones (lib/core/shared-sites.js), in another file.
//
// A Site here is changed from this window (a Meter Host is placed in a Site, moved to
// another, or taken out; a Site is renamed or removed) and by lib/core/site-exchange.js,
// which keeps it in step with the Meter Hosts it names. A Meter Host belongs to one
// Site. Nothing here holds a password or connects to anything. Pure Node.
//
// Beside the Sites it remembers two things about them (sites-made-here.json): which
// versions this window made, because only those are handed to other Meter Hosts, and
// which Meter Host first gave each Site that came from elsewhere, because each may
// bring only so many. A version nothing is known about counts as not made here.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SharedSites } = require('./shared-sites');

const FILE_NAME = 'sites.json';
const NOTES_FILE_NAME = 'sites-made-here.json';
const ID_RE = /^[0-9A-F-]{36}$/;
const VERSION_RE = /^[0-9]{1,10}:[0-9]{1,16}$/;
const SOURCE_RE = /^[A-Za-z0-9_-]{43}$/;
const versionOf = (entry) => `${entry.rev}:${entry.at}`;

const failure = (code, error) => ({ success: false, code, error });

class LocalSites {
  // options: { userDataDir, now, log }
  constructor(options = {}) {
    this.store = new SharedSites({ userDataDir: options.userDataDir, log: options.log, fileName: FILE_NAME });
    this.now = options.now || Date.now;
    this.notesFile = path.join(options.userDataDir, NOTES_FILE_NAME);
    this.notes = null; // { made: Map id -> 'rev:at', from: Map id -> Meter Host id }
    this.batching = false;
    this.notesDirty = false;
  }

  // The Sites, each with the Meter Hosts that belong to it, in order.
  list() {
    return this.store.list().filter((site) => !site.removed);
  }

  // Everything kept, with a line for each Site that was removed (lib/core/site-exchange.js).
  entries() {
    return this.store.list();
  }

  // One of them as it is kept: to read, not to change.
  find(id) {
    return this.store._load().get(id) || null;
  }

  _versions() {
    return new Map([...this.store._load().values()].map((kept) => [kept.id, versionOf(kept)]));
  }

  _notes() {
    if (this.notes) return this.notes;
    this.notes = { made: new Map(), from: new Map() };
    try {
      const saved = JSON.parse(fs.readFileSync(this.notesFile, 'utf8'));
      const part = (value) => Object.entries(value && typeof value === 'object' && !Array.isArray(value) ? value : {}).slice(0, 256);
      for (const [id, version] of part(saved && saved.made)) if (ID_RE.test(id) && typeof version === 'string' && VERSION_RE.test(version)) this.notes.made.set(id, version);
      for (const [id, source] of part(saved && saved.from)) if (ID_RE.test(id) && typeof source === 'string' && SOURCE_RE.test(source)) this.notes.from.set(id, source);
    } catch (_) { /* none yet, or unreadable: then nothing is known to have been made here */ }
    return this.notes;
  }

  _saveNotes() {
    if (this.batching) { this.notesDirty = true; return; }
    const { made, from } = this._notes();
    const kept = this.store._load();
    for (const map of [made, from]) for (const id of [...map.keys()]) if (!kept.has(id)) map.delete(id);
    const temp = `${this.notesFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ made: Object.fromEntries(made), from: Object.fromEntries(from) }), { mode: 0o600 });
    fs.renameSync(temp, this.notesFile);
  }

  // What is kept no longer matches the file: read it again.
  _reload() {
    this.store.sites = null;
    this.notes = null;
  }

  // Whether this version of a Site is as this window made it. Only such a version is
  // handed to other Meter Hosts: what one of them said is shown, and goes no further.
  madeHere(entry) {
    return this._notes().made.get(entry.id) === versionOf(entry);
  }

  // How many of the Sites kept (removed ones too) a Meter Host was the first to give.
  broughtBy(hostId) {
    const kept = this.store._load();
    return [...this._notes().from].filter(([id, source]) => source === hostId && kept.has(id)).length;
  }

  // Several changes, one write of each file.
  batch(work) {
    if (this.batching) return work();
    this.batching = true;
    this.notesDirty = false;
    try {
      return this.store.hold(work);
    } catch (error) {
      this._reload();
      throw error;
    } finally {
      this.batching = false;
      if (this.notesDirty) {
        this.notesDirty = false;
        try { this._saveNotes(); } catch (_) { this.notes = null; }
      }
    }
  }

  // Keeps a Site, or the removal of one, as a Meter Host gave it. The later change wins.
  // No version this leaves behind counts as made here: not the Site itself, and not
  // another Site that lost a Meter Host to it.
  take(entry, sourceId) {
    const before = this._versions();
    let result;
    try {
      result = entry && entry.removed ? this.store.remove(entry) : this.store.put(entry);
    } catch (error) {
      this._reload(); // not written: what is kept in memory is not what the file says
      throw error;
    }
    if (!result.success || !result.changed) return { changed: false };
    const { made, from } = this._notes();
    for (const [id, kept] of this._versions()) if (before.get(id) !== kept) made.delete(id);
    if (!before.has(entry.id) && typeof sourceId === 'string' && SOURCE_RE.test(sourceId)) from.set(entry.id, sourceId);
    try { this._saveNotes(); } catch (_) { /* then less is known to be made here, never more */ }
    return { changed: true };
  }

  // A change from this window: every version it leaves behind is made here.
  _mine(work) {
    const before = this._versions();
    let result;
    try {
      result = work();
    } catch (error) {
      this._reload();
      return failure('NOT_SAVED', `The site could not be saved: ${error.message}`);
    }
    if (result && result.success) {
      const { made } = this._notes();
      for (const [id, kept] of this._versions()) if (before.get(id) !== kept) made.set(id, kept);
      try { this._saveNotes(); } catch (_) { /* the Site is saved; it is not handed on until it is changed again */ }
    }
    return result;
  }

  _next(site) {
    return { rev: site.rev + 1, at: Math.max(site.at + 1, this.now()) };
  }

  _answer(result) {
    if (!result.success) return failure(result.code || 'NOT_SAVED', result.error || 'The site was not saved.');
    return { success: true, sites: this.list() };
  }

  // Takes a Meter Host out of whatever Site has it. A Site left with none is removed.
  _takeOut(keyPin) {
    const site = this.list().find((entry) => entry.hosts.some((host) => host.k === keyPin));
    if (!site) return { success: true };
    const hosts = site.hosts.filter((host) => host.k !== keyPin);
    if (hosts.length === 0) return this.store.remove({ id: site.id, ...this._next(site) });
    // What compared its Meters goes with it.
    const items = site.items.filter((item) => item.first.k !== keyPin && !(item.second && item.second.k === keyPin));
    const used = new Set(items.flatMap((item) => [item.first.k, item.second && item.second.k]));
    return this.store.put({ ...site, ...this._next(site), hosts, others: site.others.filter((host) => used.has(host.k)), items });
  }

  // Places a Meter Host. host is what its pairing code says: { k, p, a, n }.
  // target: null (in no Site), { id } (an existing Site) or { name } (a new one).
  place(host, target) {
    if (!host || typeof host.k !== 'string') return failure('BAD_REQUEST', 'Not a Meter Host');
    return this._mine(() => {
      if (target == null) return this._answer(this._takeOut(host.k));
      if (typeof target !== 'object') return failure('BAD_REQUEST', 'Not a site');
      if (typeof target.id === 'string') {
        const site = this.list().find((entry) => entry.id === target.id.toUpperCase());
        if (!site) return failure('NO_SITE', 'That site is no longer there.');
        if (site.hosts.some((entry) => entry.k === host.k)) return { success: true, sites: this.list() };
        return this._answer(this.store.put({
          ...site, ...this._next(site),
          hosts: [...site.hosts, host],
          others: site.others.filter((entry) => entry.k !== host.k),
        }));
      }
      // A new Site. The store takes the Meter Host out of the Site that had it.
      return this._answer(this.store.put({
        id: crypto.randomUUID().toUpperCase(), name: target.name, rev: 1, at: this.now(), hosts: [host], others: [], items: [],
      }));
    });
  }

  rename(id, name) {
    const site = this.list().find((entry) => entry.id === String(id || '').toUpperCase());
    if (!site) return failure('NO_SITE', 'That site is no longer there.');
    return this._mine(() => this._answer(this.store.put({ ...site, ...this._next(site), name })));
  }

  // What compares two Meters, kept in a Site (docs/phone-api.md "Sites": an item).
  // input: { id?, kind, first: { k, m }, second: { k, m }, name? }. describe(k) gives a
  // Meter Host of another Site as a pairing code describes it, so the item can name it.
  // Every part is checked by the store, like the rest of the Site.
  putItem(siteId, input, describe = () => null) {
    const site = this.list().find((entry) => entry.id === String(siteId || '').toUpperCase());
    if (!site) return failure('NO_SITE', 'That site is no longer there.');
    const src = input && typeof input === 'object' ? input : {};
    const id = typeof src.id === 'string' && src.id ? src.id.toUpperCase() : crypto.randomUUID().toUpperCase();
    const item = { id, kind: src.kind, first: src.first, second: src.second };
    if (typeof src.name === 'string' && src.name.trim()) item.name = src.name;
    const items = [...site.items.filter((entry) => entry.id !== id), item];
    const others = [...site.others];
    const known = new Set([...site.hosts, ...others].map((host) => host.k));
    for (const ref of [src.first, src.second]) {
      const k = ref && typeof ref === 'object' ? ref.k : null;
      if (typeof k !== 'string' || known.has(k)) continue;
      const host = describe(k);
      if (!host) return failure('NO_HOST', 'That Meter Host is not known here.');
      known.add(k);
      others.push(host);
    }
    const answer = this._mine(() => this._answer(this.store.put({ ...site, ...this._next(site), others: this._used(others, items), items })));
    return answer.success ? { ...answer, item: id } : answer;
  }

  removeItem(siteId, itemId) {
    const site = this.list().find((entry) => entry.id === String(siteId || '').toUpperCase());
    if (!site) return failure('NO_SITE', 'That site is no longer there.');
    const items = site.items.filter((entry) => entry.id !== String(itemId || '').toUpperCase());
    if (items.length === site.items.length) return { success: true, sites: this.list() };
    return this._mine(() => this._answer(this.store.put({ ...site, ...this._next(site), others: this._used(site.others, items), items })));
  }

  // Meter Hosts of other Sites are named only while something compares their Meters.
  _used(others, items) {
    const used = new Set(items.flatMap((item) => [item.first && item.first.k, item.second && item.second.k]));
    return others.filter((host) => used.has(host.k));
  }

  // Removes a Site, for everyone it is shared with. Its Meter Hosts are then in no Site.
  remove(id) {
    const site = this.list().find((entry) => entry.id === String(id || '').toUpperCase());
    if (!site) return failure('NO_SITE', 'That site is no longer there.');
    return this._mine(() => this._answer(this.store.remove({ id: site.id, ...this._next(site) })));
  }
}

module.exports = { LocalSites, FILE_NAME, NOTES_FILE_NAME };
