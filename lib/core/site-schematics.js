'use strict';
// The schematic of a Site (docs/adr/0007): one drawing that belongs to a Site and is
// kept by the Meter Hosts the Site names, so that every computer and phone the Site is
// shared with can show the same one. It is kept beside the Sites, not inside them: a
// Site stays small, and a device that knows nothing of schematics loses nothing.
//
// A Meter Host only keeps and serves it. Everything here arrives from another device
// and is drawn on other people's screens, so every part is checked and bounded before
// it is kept, and a part that does not fit refuses the whole drawing. A Meter is named
// the way a Site's item names one, by its Meter Host's key pin and its key there
// (`host:<key pin>|<key>`), never by the id a Meter reports. Pure Node.

const fs = require('node:fs');
const path = require('node:path');
const { cleanRemoval, isNewer } = require('./shared-sites');

const FILE_NAME = 'shared-site-schematics.json';
const LIMITS = Object.freeze({ kept: 32, nodes: 128, connections: 256, props: 24, label: 64, bytes: 128 * 1024, coordinate: 1e6, number: 1e12 });

const NODE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const TYPE_RE = /^[a-z0-9-]{1,24}$/;
const PROP_RE = /^[A-Za-z][A-Za-z0-9]{0,31}$/;
const WORD_RE = /^[A-Za-z0-9 ._-]{0,64}$/;
const METER_RE = /^host:[A-Za-z0-9_-]{43}\|[^|\x00-\x1f\x7f-\x9f]{1,128}$/;
const CONTROL_RE = /[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isNumber = (value, limit) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= limit;

// Text a person typed, shown as text: one line, not too long. undefined when it does not fit.
function cleanText(value) {
  if (value == null) return null;
  if (typeof value !== 'string' || value.length > LIMITS.label || CONTROL_RE.test(value)) return undefined;
  return value;
}

// One property of a node. Answers [value] or null when it does not fit.
//   …DeviceKey   a Meter, as `host:<key pin>|<its key there>`, or none
//   …DeviceUid   never kept: the id a Meter reports means nothing on another computer
//   …DeviceName  text
//   anything else: a number, yes or no, nothing, or a short plain word
// deviceKey and fwdDeviceKey alike: the name is compared without regard to case.
const propIs = (name, ending) => name.toLowerCase().endsWith(ending);

function cleanProp(name, value) {
  if (propIs(name, 'deviceuid')) return [null];
  if (propIs(name, 'devicekey')) return value == null ? [null] : (typeof value === 'string' && METER_RE.test(value) ? [value] : null);
  if (propIs(name, 'devicename')) {
    const text = cleanText(value);
    return text === undefined ? null : [text];
  }
  if (value === null || typeof value === 'boolean' || isNumber(value, LIMITS.number)) return [value];
  return typeof value === 'string' && WORD_RE.test(value) ? [value] : null;
}

function cleanNode(input) {
  if (!isObject(input)) return null;
  const { id, type, x, y } = input;
  if (typeof id !== 'string' || !NODE_ID_RE.test(id) || typeof type !== 'string' || !TYPE_RE.test(type)) return null;
  if (!isNumber(x, LIMITS.coordinate) || !isNumber(y, LIMITS.coordinate)) return null;
  const node = { id, type, x, y };
  const label = cleanText(input.label);
  if (label === undefined) return null;
  if (label !== null) node.label = label;
  if (input.flipped != null) {
    if (typeof input.flipped !== 'boolean') return null;
    node.flipped = input.flipped;
  }
  if (input.props != null && !isObject(input.props)) return null;
  const names = Object.keys(input.props || {});
  if (names.length > LIMITS.props) return null;
  node.props = {};
  for (const name of names) {
    if (!PROP_RE.test(name)) return null;
    const kept = cleanProp(name, input.props[name]);
    if (!kept) return null;
    node.props[name] = kept[0];
  }
  return node;
}

// A whole schematic as another device sends it, or null when any part does not fit:
// { site, rev, at, nodes, connections }.
function cleanSchematic(input) {
  const src = isObject(input) ? input : {};
  const head = cleanRemoval({ id: src.site, rev: src.rev, at: src.at });
  if (!head) return null;
  if (!Array.isArray(src.nodes) || src.nodes.length > LIMITS.nodes) return null;
  if (!Array.isArray(src.connections) || src.connections.length > LIMITS.connections) return null;
  const nodes = [];
  const ids = new Set();
  for (const entry of src.nodes) {
    const node = cleanNode(entry);
    if (!node || ids.has(node.id)) return null;
    ids.add(node.id);
    nodes.push(node);
  }
  const connections = [];
  const wires = new Set();
  for (const entry of src.connections) {
    if (!isObject(entry)) return null;
    const { id, fromNodeId, fromPortId, toNodeId, toPortId } = entry;
    if ([id, fromPortId, toPortId].some((value) => typeof value !== 'string' || !NODE_ID_RE.test(value))) return null;
    // A wire joins two nodes of this drawing.
    if (wires.has(id) || !ids.has(fromNodeId) || !ids.has(toNodeId)) return null;
    wires.add(id);
    connections.push({ id, fromNodeId, fromPortId, toNodeId, toPortId });
  }
  const schematic = { site: head.id, rev: head.rev, at: head.at, nodes, connections };
  return Buffer.byteLength(JSON.stringify(schematic)) <= LIMITS.bytes ? schematic : null;
}

const versionOf = (entry) => ({ site: entry.site, rev: entry.rev, at: entry.at });

// A list of versions as a Meter Host gives it: [{ site, rev, at }], each checked.
function cleanVersions(value) {
  const out = [];
  const seen = new Set();
  for (const entry of (Array.isArray(value) ? value : []).slice(0, LIMITS.kept * 2)) {
    const head = isObject(entry) ? cleanRemoval({ id: entry.site, rev: entry.rev, at: entry.at }) : null;
    if (!head || seen.has(head.id)) continue;
    seen.add(head.id);
    out.push({ site: head.id, rev: head.rev, at: head.at });
  }
  return out;
}

class SiteSchematics {
  // options: { userDataDir, log, fileName, local }. local is for the desktop app's own
  // copies (main.js), which also remember which versions this window made: only those
  // are handed to other Meter Hosts, as with Sites (lib/core/local-sites.js).
  constructor(options = {}) {
    if (!options.userDataDir) throw new Error('SiteSchematics needs userDataDir');
    this.file = path.join(options.userDataDir, path.basename(options.fileName || FILE_NAME));
    this.log = options.log || (() => {});
    this.local = Boolean(options.local);
    this.kept = null; // Map site id -> schematic
    this.made = new Map(); // site id -> 'rev:at', local only
  }

  _load() {
    if (this.kept) return this.kept;
    this.kept = new Map();
    this.made = new Map();
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') this.log(`Could not read the site schematics: ${error.message}`);
      return this.kept;
    }
    // The file is checked like a request: a damaged or hand-edited drawing is left out.
    for (const entry of Array.isArray(saved && saved.schematics) ? saved.schematics.slice(0, LIMITS.kept) : []) {
      const schematic = cleanSchematic(entry);
      if (schematic && !this.kept.has(schematic.site)) this.kept.set(schematic.site, schematic);
    }
    if (this.local && isObject(saved.made)) {
      for (const [site, version] of Object.entries(saved.made).slice(0, LIMITS.kept)) {
        const kept = this.kept.get(site);
        if (kept && version === `${kept.rev}:${kept.at}`) this.made.set(site, version);
      }
    }
    return this.kept;
  }

  _save() {
    const data = { version: 1, schematics: [...this.kept.values()] };
    if (this.local) data.made = Object.fromEntries(this.made);
    const temp = `${this.file}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } catch (error) {
      this.kept = null; // not written: what is in memory is not what the file says
      throw error;
    }
  }

  // Which Sites have a schematic here, and which version of it.
  list() {
    return [...this._load().values()].map(versionOf);
  }

  get(site) {
    const kept = this._load().get(typeof site === 'string' ? site.toUpperCase() : '');
    return kept ? JSON.parse(JSON.stringify(kept)) : null;
  }

  // Whether this version is as this window made it (local only).
  madeHere(site) {
    const kept = this._load().get(site);
    return Boolean(kept) && this.made.get(site) === `${kept.rev}:${kept.at}`;
  }

  // Keeps a schematic. known(site id) says whether that Site is kept here: a drawing
  // is kept only for a Site that is. The later change wins. Answers { success, changed,
  // schematic: { site, rev, at } } or { success: false, code }: BAD_REQUEST, NO_SITE,
  // STALE (with the version kept) or FULL.
  put(input, { known = () => false, made = false } = {}) {
    const schematic = cleanSchematic(input);
    if (!schematic) return { success: false, error: 'Not a schematic', code: 'BAD_REQUEST' };
    if (!known(schematic.site)) return { success: false, error: 'That site is not kept here', code: 'NO_SITE' };
    const all = this._load();
    const kept = all.get(schematic.site);
    if (kept && !isNewer(schematic, kept)) {
      if (kept.rev === schematic.rev && kept.at === schematic.at) return { success: true, changed: false, schematic: versionOf(kept) };
      return { success: false, error: 'A later change to this schematic is already kept', code: 'STALE', schematic: versionOf(kept) };
    }
    if (!kept && all.size >= LIMITS.kept) return { success: false, error: 'No more schematics are kept here', code: 'FULL' };
    all.set(schematic.site, schematic);
    if (this.local) {
      if (made) this.made.set(schematic.site, `${schematic.rev}:${schematic.at}`); else this.made.delete(schematic.site);
    }
    this._save();
    return { success: true, changed: true, schematic: versionOf(schematic) };
  }

  // A schematic goes with its Site: what belongs to none of these Sites is dropped.
  // Answers whether anything was.
  prune(siteIds) {
    const live = new Set(siteIds);
    const all = this._load();
    const gone = [...all.keys()].filter((site) => !live.has(site));
    if (!gone.length) return false;
    for (const site of gone) { all.delete(site); this.made.delete(site); }
    this._save();
    return true;
  }
}

module.exports = { SiteSchematics, cleanSchematic, cleanVersions, LIMITS, FILE_NAME };
