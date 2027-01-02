'use strict';
// Keeps the schematics of this computer's Sites (lib/core/site-schematics.js, the local
// copies) in step with the Meter Hosts those Sites name (docs/adr/0007): the paired
// ones, and this computer's own record while it is a Meter Host.
//
// What another Meter Host says here is drawn on this screen, so it is held to the rules
// a Site is held to (lib/core/site-exchange.js, docs/adr/0006):
//   - A Meter Host may give or change the schematic of a Site only if the Site, as kept
//     here, has it as one of its Meter Hosts.
//   - Only a version this window made is handed on. What one Meter Host gave is shown
//     here and never passed to another.
//   - A version far ahead of the one kept is not taken: it could not be changed here.
// Never a password. Pure Node.

const { EventEmitter } = require('node:events');
const { isNewer } = require('./shared-sites');

const DEFAULTS = {
  minGapMs: 1000,   // between one run and the next
  maxNewRev: 1e6,   // a new schematic's count of changes
  maxRevStep: 1000, // and how far ahead of the one kept a later version may be
};

class SchematicExchange extends EventEmitter {
  // options:
  //   local   the schematics kept here (SiteSchematics with local: true)
  //   sites   () => the Sites kept here, live ones only
  //   peers   () => [{ id, list() -> Promise<[{ site, rev, at }] | null>, get(site) -> Promise<schematic | null>,
  //           send(schematic) -> Promise<{ success, schematic? } | null> }]: null means it could not be asked
  constructor({ local, sites, peers = () => [], ...options } = {}) {
    super();
    if (!local || typeof sites !== 'function') throw new TypeError('SchematicExchange needs the schematics and Sites kept here');
    this.local = local;
    this.sites = sites;
    this.peers = peers;
    this.options = { ...DEFAULTS, ...options };
    this.running = null;
    this.again = false;
    this.timer = null;
    this.lastRun = 0;
    this.stopped = false;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // Something changed, here or on a Meter Host: bring them in step. Calls close together
  // make one run, and a Meter Host that says so again and again is asked once in a while.
  settle() {
    if (this.stopped) return Promise.resolve();
    if (this.running) { this.again = true; return this.running; }
    const wait = this.options.minGapMs - (Date.now() - this.lastRun);
    if (wait > 0) {
      if (!this.timer) {
        this.timer = setTimeout(() => { this.timer = null; this.settle().catch(() => {}); }, wait);
        if (this.timer.unref) this.timer.unref();
      }
      return Promise.resolve();
    }
    this.running = this._run().finally(() => {
      this.running = null;
      if (this.again && !this.stopped) { this.again = false; this.settle().catch(() => {}); }
    });
    return this.running;
  }

  _sites() {
    try { return new Map((this.sites() || []).map((site) => [site.id, site])); } catch (_) { return new Map(); }
  }

  async _run() {
    this.lastRun = Date.now();
    // A schematic goes with its Site.
    try { if (this.local.prune([...this._sites().keys()])) this.emit('changed', { site: null }); } catch (_) { /* kept until it can be written */ }
    let peers = [];
    try { peers = this.peers() || []; } catch (_) { peers = []; }
    // Each Meter Host on its own: one that is slow to answer holds up no other.
    await Promise.all(peers.map((peer) => this._with(peer).catch(() => {})));
  }

  _mayTake(theirs, mine) {
    if (mine && !isNewer(theirs, mine)) return false;
    return theirs.rev <= Math.max(this.options.maxNewRev, mine ? mine.rev + this.options.maxRevStep : 0);
  }

  async _with(peer) {
    const theirs = await peer.list();
    if (!theirs || this.stopped) return;
    const has = new Map(theirs.map((entry) => [entry.site, entry]));
    const member = (siteId) => {
      const site = this._sites().get(siteId);
      return Boolean(site) && site.hosts.some((host) => host.k === peer.id);
    };
    for (const entry of theirs) {
      if (!member(entry.site) || !this._mayTake(entry, this._version(entry.site))) continue;
      const schematic = await peer.get(entry.site);
      if (this.stopped) return;
      // What it gave is what it said it had, and still later than what is kept, for a Site it is still in.
      if (!schematic || schematic.site !== entry.site || schematic.rev !== entry.rev || schematic.at !== entry.at) continue;
      if (!member(entry.site) || !this._mayTake(schematic, this._version(entry.site))) continue;
      let result;
      try { result = this.local.put(schematic, { known: () => true, made: false }); } catch (_) { continue; }
      if (result.success && result.changed) this.emit('changed', { site: entry.site });
    }
    for (const mine of this.local.list()) {
      if (this.stopped) return;
      if (!this.local.madeHere(mine.site) || !member(mine.site)) continue;
      const known = has.get(mine.site);
      if (known && !isNewer(mine, known)) continue;
      const schematic = this.local.get(mine.site);
      if (schematic) await peer.send(schematic); // refused or not delivered: offered again next time
    }
  }

  _version(site) {
    return this.local.list().find((entry) => entry.site === site) || null;
  }
}

module.exports = { SchematicExchange, DEFAULTS };
