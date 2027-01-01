// The Sites a Meter Host keeps for the phones paired with it (docs/adr/0005).
//
// A Site is a phone's grouping: Meter Hosts, and what compares their Meters. A phone
// that may change Sites hands each of its Sites to the Meter Hosts the Site names;
// every other phone paired with one of them is given the same Sites. The Meter Host
// only keeps and serves them: it does not connect to the other Meter Hosts a Site
// names, and it never holds their passwords.
//
// Everything here arrives from a Remote device, so every part is checked and bounded
// before it is kept: other phones will act on what this file says. Pure Node.

const fs = require('fs');
const path = require('path');

const FILE_NAME = 'shared-sites.json';
const LIMITS = Object.freeze({ sites: 32, removed: 64, hosts: 8, addresses: 8, items: 16, name: 48, meterKey: 128, rev: 1e9 });

const ID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/;
const KEY_PIN_RE = /^[A-Za-z0-9_-]{43}$/;
const ADDRESS_RE = /^[A-Za-z0-9.:-]{1,253}$/;
const KIND_RE = /^[a-z]{1,16}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function cleanId(value) {
  const id = typeof value === 'string' ? value.toUpperCase() : '';
  return ID_RE.test(id) ? id : null;
}

// A name as someone typed it: trimmed, one line, not too long. `fallback` null means it is required.
function cleanName(value, fallback) {
  if (typeof value !== 'string' || CONTROL_RE.test(value)) return fallback;
  const name = value.trim();
  if (!name) return fallback;
  return name.length <= LIMITS.name ? name : null;
}

function cleanVersion(input) {
  const { rev, at } = asObject(input);
  if (!Number.isInteger(rev) || rev < 1 || rev > LIMITS.rev) return null;
  if (!Number.isSafeInteger(at) || at < 1) return null;
  return { rev, at };
}

// A Meter Host as a pairing code describes it. Never a password.
function cleanHost(input) {
  const { k, p, a, n } = asObject(input);
  if (typeof k !== 'string' || !KEY_PIN_RE.test(k)) return null;
  if (!Number.isInteger(p) || p < 1 || p > 65535) return null;
  if (!Array.isArray(a) || a.length < 1 || a.length > LIMITS.addresses) return null;
  if (!a.every((address) => typeof address === 'string' && ADDRESS_RE.test(address))) return null;
  const name = cleanName(n, 'Meter Host');
  if (name === null) return null;
  return { k, p, a: [...a], n: name };
}

function cleanHosts(list, seen) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const entry of list) {
    const host = cleanHost(entry);
    if (!host || seen.has(host.k)) return null;
    seen.add(host.k);
    out.push(host);
  }
  return out;
}

function cleanRef(input, known) {
  const { k, m } = asObject(input);
  if (typeof k !== 'string' || !known.has(k)) return null;
  if (typeof m !== 'string' || !m || m.length > LIMITS.meterKey || CONTROL_RE.test(m) || m.includes('|')) return null;
  return { k, m };
}

// A whole Site as a phone sends it, or null when any part does not fit.
function cleanSite(input) {
  const src = asObject(input);
  const id = cleanId(src.id);
  const version = cleanVersion(src);
  const name = cleanName(src.name, null);
  if (!id || !version || !name) return null;

  const seen = new Set();
  const hosts = cleanHosts(src.hosts, seen);   // the Meter Hosts that belong to the Site
  const others = cleanHosts(src.others, seen); // Meter Hosts of other Sites whose Meters it compares
  if (!hosts || !others || hosts.length + others.length > LIMITS.hosts) return null;

  if (src.items !== undefined && !Array.isArray(src.items)) return null;
  const list = src.items || [];
  if (list.length > LIMITS.items) return null;
  const items = [];
  const itemIds = new Set();
  for (const entry of list) {
    const raw = asObject(entry);
    const itemId = cleanId(raw.id);
    const first = cleanRef(raw.first, seen);
    const second = raw.second == null ? null : cleanRef(raw.second, seen);
    if (!itemId || itemIds.has(itemId) || typeof raw.kind !== 'string' || !KIND_RE.test(raw.kind)) return null;
    if (!first || (raw.second != null && !second)) return null;
    const item = { id: itemId, kind: raw.kind, first };
    if (second) item.second = second;
    if (raw.name != null) {
      const itemName = cleanName(raw.name, '');
      if (itemName === null) return null;
      if (itemName) item.name = itemName;
    }
    itemIds.add(itemId);
    items.push(item);
  }
  if (hosts.length + others.length === 0) return null; // nothing to keep it for
  return { id, name, rev: version.rev, at: version.at, hosts, others, items };
}

// The later change wins: the higher count of changes, then the later clock.
function isNewer(a, b) {
  return a.rev > b.rev || (a.rev === b.rev && a.at > b.at);
}

class SharedSites {
  // options: { userDataDir, log, fileName }. fileName is for the desktop app's own Sites
  // (lib/core/local-sites.js), which are kept the same way in another file.
  constructor(options = {}) {
    if (!options.userDataDir) throw new Error('SharedSites needs userDataDir');
    this.file = path.join(options.userDataDir, path.basename(options.fileName || FILE_NAME));
    this.log = options.log || (() => {});
    this.sites = null; // Map id -> site, or { id, rev, at, removed: true }
  }

  _load() {
    if (this.sites) return this.sites;
    this.sites = new Map();
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') this.log(`Could not read the shared sites: ${error.message}`);
      return this.sites;
    }
    // The file is checked like a request: a hand-edited or damaged entry is left out, not served.
    for (const entry of Array.isArray(asObject(saved).sites) ? saved.sites : []) {
      const kept = asObject(entry).removed === true ? cleanRemoval(entry) : cleanSite(entry);
      if (kept && !this.sites.has(kept.id)) this.sites.set(kept.id, kept);
    }
    return this.sites;
  }

  // Several changes, one write: nothing is written until work() is done.
  hold(work) {
    if (this.holding) return work();
    this.holding = true;
    this.dirty = false;
    try {
      return work();
    } finally {
      this.holding = false;
      if (this.dirty) this._save();
    }
  }

  _save() {
    if (this.holding) { this.dirty = true; return; }
    const text = JSON.stringify({ version: 1, sites: [...this.sites.values()] }, null, 2);
    const temp = `${this.file}.tmp`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(temp, text, { mode: 0o600 });
    fs.renameSync(temp, this.file);
  }

  // Every Site kept here, and a line for each one that was removed, so a phone that still has it learns so.
  list() {
    return [...this._load().values()].map((site) => JSON.parse(JSON.stringify(site)));
  }

  // Keep a Site a phone sends. Answers { success, site } or { success: false, code, site? }:
  // BAD_REQUEST, STALE (what is kept is later; `site` is that one) or FULL.
  put(input) {
    const site = cleanSite(input);
    if (!site) return { success: false, error: 'Not a site', code: 'BAD_REQUEST' };
    const sites = this._load();
    const kept = sites.get(site.id);
    if (kept && !isNewer(site, kept)) {
      if (kept.rev === site.rev && kept.at === site.at) return { success: true, site: kept, changed: false };
      return { success: false, error: 'A later change to this site is already kept', code: 'STALE', site: kept };
    }
    const live = [...sites.values()].filter((entry) => !entry.removed).length;
    if ((!kept || kept.removed) && live >= LIMITS.sites) {
      return { success: false, error: 'This Meter Host keeps no more sites', code: 'FULL' };
    }
    // A Meter Host belongs to one Site: it leaves any other Site that had it.
    const taken = new Set(site.hosts.map((host) => host.k));
    for (const other of [...sites.values()]) {
      if (other.removed || other.id === site.id || !other.hosts.some((host) => taken.has(host.k))) continue;
      const moved = other.hosts.filter((host) => taken.has(host.k));
      const referenced = new Set(other.items.flatMap((item) => [item.first.k, item.second && item.second.k]));
      const next = {
        ...other,
        rev: Math.min(other.rev + 1, LIMITS.rev),
        at: Math.max(other.at + 1, site.at),
        hosts: other.hosts.filter((host) => !taken.has(host.k)),
        // What compares its Meters stays, so the Meter Host is still described.
        others: [...other.others, ...moved.filter((host) => referenced.has(host.k))],
      };
      sites.set(other.id, next.hosts.length + next.others.length === 0
        ? { id: next.id, rev: next.rev, at: next.at, removed: true }
        : next);
    }
    sites.set(site.id, site);
    this._trim();
    this._save();
    return { success: true, site, changed: true };
  }

  // Remove a Site for every phone. The removal is kept, so that a phone which still has the Site learns of it.
  remove(input) {
    const removal = cleanRemoval(input);
    if (!removal) return { success: false, error: 'Not a site', code: 'BAD_REQUEST' };
    const sites = this._load();
    const kept = sites.get(removal.id);
    if (kept && !isNewer(removal, kept)) {
      if (kept.removed) return { success: true, site: kept, changed: false };
      return { success: false, error: 'A later change to this site is already kept', code: 'STALE', site: kept };
    }
    sites.set(removal.id, removal);
    this._trim();
    this._save();
    return { success: true, site: removal, changed: true };
  }

  // Removals are kept only so far back.
  _trim() {
    const removed = [...this.sites.values()].filter((entry) => entry.removed).sort((a, b) => a.at - b.at);
    for (const entry of removed.slice(0, Math.max(0, removed.length - LIMITS.removed))) this.sites.delete(entry.id);
  }
}

function cleanRemoval(input) {
  const id = cleanId(asObject(input).id);
  const version = cleanVersion(input);
  return id && version ? { id, rev: version.rev, at: version.at, removed: true } : null;
}

module.exports = { SharedSites, cleanSite, cleanRemoval, isNewer, LIMITS, FILE_NAME };
