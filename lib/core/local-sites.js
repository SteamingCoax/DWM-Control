'use strict';
// The Sites this computer's own window shows (docs/adr/0006, decision 6): a local file
// in the shape a phone's Site has (docs/phone-api.md "Sites"), so that it can later be
// exchanged with the Meter Hosts a Site names. Kept and checked by the same code that
// keeps a Meter Host's Sites for its phones (lib/core/shared-sites.js), in another file.
//
// A Site here is changed from this window (a Meter Host is placed in a Site, moved to
// another, or taken out) and by lib/core/site-exchange.js, which keeps it in step with
// the Meter Hosts it names. A Meter Host belongs to one Site. Nothing here holds a
// password or connects to anything. Pure Node.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { SharedSites } = require('./shared-sites');

const FILE_NAME = 'sites.json';
// Which of those versions came from another Meter Host, and not from this window.
const ORIGIN_FILE_NAME = 'sites-from-others.json';
const VERSION_RE = /^[0-9]{1,10}:[0-9]{1,16}$/;
const versionOf = (entry) => `${entry.rev}:${entry.at}`;

const failure = (code, error) => ({ success: false, code, error });

class LocalSites {
  // options: { userDataDir, now, log }
  constructor(options = {}) {
    this.store = new SharedSites({ userDataDir: options.userDataDir, log: options.log, fileName: FILE_NAME });
    this.now = options.now || Date.now;
    this.originFile = path.join(options.userDataDir, ORIGIN_FILE_NAME);
    this.origin = null; // Map Site id -> 'rev:at' of the version that came from elsewhere
  }

  _origin() {
    if (this.origin) return this.origin;
    this.origin = new Map();
    try {
      const saved = JSON.parse(fs.readFileSync(this.originFile, 'utf8'));
      for (const [id, version] of Object.entries(saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {}).slice(0, 256)) {
        if (typeof version === 'string' && VERSION_RE.test(version)) this.origin.set(id, version);
      }
    } catch (_) { /* none yet, or unreadable: then nothing is known to be from elsewhere */ }
    return this.origin;
  }

  // Whether this version of a Site is as another Meter Host gave it, untouched here.
  // Such a version is shown, but never passed on: only what this window made is handed
  // to other Meter Hosts, so one Meter Host cannot reach another through this computer.
  fromElsewhere(entry) {
    return this._origin().get(entry.id) === versionOf(entry);
  }

  // The Sites, each with the Meter Hosts that belong to it, in order.
  list() {
    return this.store.list().filter((site) => !site.removed);
  }

  // Everything kept, with a line for each Site that was removed (lib/core/site-exchange.js).
  entries() {
    return this.store.list();
  }

  find(id) {
    return this.store.list().find((entry) => entry.id === id) || null;
  }

  // Keeps a Site, or the removal of one, as a Meter Host gave it. The later change wins.
  // Every version this leaves behind is marked as from elsewhere: the Site itself, and
  // any other Site that lost a Meter Host to it.
  take(entry) {
    const before = new Map(this.store.list().map((kept) => [kept.id, versionOf(kept)]));
    const result = entry && entry.removed ? this.store.remove(entry) : this.store.put(entry);
    if (!result.success || !result.changed) return { changed: false };
    const origin = this._origin();
    const kept = this.store.list();
    for (const site of kept) if (before.get(site.id) !== versionOf(site)) origin.set(site.id, versionOf(site));
    const ids = new Set(kept.map((site) => site.id));
    for (const id of [...origin.keys()]) if (!ids.has(id)) origin.delete(id);
    const temp = `${this.originFile}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(Object.fromEntries(origin)), { mode: 0o600 });
    fs.renameSync(temp, this.originFile);
    return { changed: true };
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
    try {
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
    } catch (error) {
      return failure('NOT_SAVED', `The site could not be saved: ${error.message}`);
    }
  }

  rename(id, name) {
    const site = this.list().find((entry) => entry.id === String(id || '').toUpperCase());
    if (!site) return failure('NO_SITE', 'That site is no longer there.');
    try {
      return this._answer(this.store.put({ ...site, ...this._next(site), name }));
    } catch (error) {
      return failure('NOT_SAVED', `The site could not be saved: ${error.message}`);
    }
  }
}

module.exports = { LocalSites, FILE_NAME };
