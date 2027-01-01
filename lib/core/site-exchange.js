'use strict';
// Keeps this computer's Sites (lib/core/local-sites.js) in step with the Meter Hosts
// they name (docs/adr/0005, docs/phone-api.md "Sites"): the Meter Hosts this computer
// is paired with, and this computer's own record for phones while it is a Meter Host.
//
// What another Meter Host says here is acted on, so it is held to rules tighter than
// the phones' contract asks (docs/adr/0006):
//   - It may change a Site only if the Site, as kept here, names it. It may bring a new
//     Site that names it, so many of them and no more.
//   - It may not take another Meter Host out of a Site it has no part in. That Meter
//     Host's own word, or this window, moves it.
//   - A Site is handed on only as this window made it. What one Meter Host said is
//     shown here and never passed to another.
//   - Once a Meter Host has been told it is no longer in a Site, it is told no more.
// Never a password. Pure Node.

const { EventEmitter } = require('node:events');
const { isNewer, LIMITS: SITE_LIMITS } = require('./shared-sites');

const DEFAULTS = {
  minGapMs: 1000,        // one list from a Meter Host is acted on at a time, this far apart
  maxSendsPerRun: 100,   // to one Meter Host
  maxNewRev: 1e6,        // a new Site's count of changes: far below the limit it is kept to
  maxRevStep: 1000,      // and how far ahead of the one kept a later version may be
  maxBroughtByOne: 8,    // Sites one Meter Host may bring, removed ones included
  keptForThisWindow: 8,  // of the Sites that can be kept, these are never filled from elsewhere
  maxPasses: 4,
};

const names = (site, hostId) => Boolean(site) && !site.removed
  && (site.hosts.some((host) => host.k === hostId) || site.others.some((host) => host.k === hostId));
const version = (entry) => ({ rev: entry.rev, at: entry.at });

class SiteExchange extends EventEmitter {
  // options:
  //   local   the Sites kept here (lib/core/local-sites.js)
  //   peers   () => [{ id, send(entry) -> Promise<{ success, site?, unreachable? }> }]: the Meter
  //           Hosts that can be written to now
  //   self    () => null, or this computer as a Meter Host: { id, list(), send(entry) }
  // Every Site a peer or self gives is already checked and bounded (lib/core/host-data.js sites()).
  constructor({ local, peers = () => [], self = () => null, ...options } = {}) {
    super();
    if (!local) throw new TypeError('SiteExchange needs the Sites kept here');
    this.local = local;
    this.peers = peers;
    this.self = self;
    this.options = { ...DEFAULTS, ...options };
    this.known = new Map();    // Meter Host id -> Map(Site id -> { rev, at }): what it keeps
    this.said = new Map();     // Meter Host id -> the list it last gave
    this.waiting = new Map();  // Meter Host id -> { list, timer }: said, not yet acted on
    this.heardAt = new Map();
    this.told = new Set();     // 'host|site': told that the Site no longer names it
    this.pushing = false;
    this.again = false;
    this.stopped = false;
  }

  stop() {
    this.stopped = true;
    for (const { timer } of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
  }

  // A Meter Host said which Sites it keeps (its whole list). One that says so again and
  // again is listened to once in a while, and its last word is the one that counts.
  hear(hostId, list) {
    if (this.stopped || typeof hostId !== 'string' || !Array.isArray(list)) return;
    const pending = this.waiting.get(hostId);
    if (pending) { pending.list = list; return; }
    const wait = this.options.minGapMs - (Date.now() - (this.heardAt.get(hostId) || 0));
    if (wait <= 0) { this._act(hostId, list); return; }
    const entry = { list, timer: null };
    entry.timer = setTimeout(() => {
      this.waiting.delete(hostId);
      this._act(hostId, entry.list);
    }, wait);
    if (entry.timer.unref) entry.timer.unref();
    this.waiting.set(hostId, entry);
  }

  _act(hostId, list) {
    if (this.stopped) return;
    this.heardAt.set(hostId, Date.now());
    this._heard(hostId, list);
    if (this._mergeAll(hostId)) this.emit('changed');
    this._push();
  }

  _heard(hostId, list) {
    this.known.set(hostId, new Map(list.map((entry) => [entry.id, version(entry)])));
    this.said.set(hostId, list);
  }

  // Takes what hostId said, then looks again at what the others said: a Site one of
  // them could not change a moment ago may be allowed now (a Meter Host first has to
  // leave one Site, by its own word, before another's Site can have it).
  _mergeAll(hostId) {
    let changed = this._merge(hostId, this.said.get(hostId) || []);
    for (let pass = 1; changed && pass < this.options.maxPasses; pass += 1) {
      let more = false;
      for (const [id, list] of this.said) if (this._merge(id, list)) more = true;
      if (!more) break;
    }
    return changed;
  }

  // Whether taking this Site would move a Meter Host out of a Site that hostId has no part in.
  _takesFromOthers(entry, hostId) {
    const taken = new Set(entry.hosts.map((host) => host.k).filter((k) => k !== hostId));
    if (!taken.size) return false;
    return this.local.list().some((site) => site.id !== entry.id && !names(site, hostId) && site.hosts.some((host) => taken.has(host.k)));
  }

  _allowed(hostId, entry, mine) {
    const { options } = this;
    if (mine && !isNewer(entry, mine)) return false;
    // Not so far ahead that it could not be changed here afterwards.
    if (entry.rev > Math.max(options.maxNewRev, mine ? mine.rev + options.maxRevStep : 0)) return false;
    const live = Boolean(mine) && !mine.removed;
    if (live) {
      if (!names(mine, hostId)) return false;                   // no part in it as it is kept
    } else {
      if (entry.removed || !names(entry, hostId)) return false; // nothing here for it to remove or change
      if (!mine) {
        if (this.local.list().length >= SITE_LIMITS.sites - options.keptForThisWindow) return false;
        if (this.local.broughtBy(hostId) >= options.maxBroughtByOne) return false;
      }
    }
    return entry.removed || !this._takesFromOthers(entry, hostId);
  }

  // Takes what is later and allowed, in one write. Answers whether anything kept here changed.
  _merge(hostId, list) {
    try {
      return this.local.batch(() => {
        let changed = false;
        for (const entry of list) {
          if (!this._allowed(hostId, entry, this.local.find(entry.id))) continue;
          if (this.local.take(entry, hostId).changed) changed = true;
        }
        return changed;
      });
    } catch (_) {
      return false; // the file could not be written: nothing was taken
    }
  }

  // A Meter Host is no longer connected, or no longer paired: what it keeps is unknown again.
  lost(hostId) {
    this.known.delete(hostId);
    this.said.delete(hostId);
    this.heardAt.delete(hostId);
    for (const key of [...this.told]) if (key.startsWith(`${hostId}|`)) this.told.delete(key);
    const pending = this.waiting.get(hostId);
    if (pending) { clearTimeout(pending.timer); this.waiting.delete(hostId); }
  }

  // The Meter Hosts still paired: what any other kept is forgotten.
  lostExcept(ids) {
    const self = this._self();
    for (const id of [...this.known.keys()]) if (!ids.includes(id) && !(self && self.id === id)) this.lost(id);
  }

  // Something changed here, or a Meter Host can now be written to: bring them in step.
  settle() {
    if (this.stopped) return Promise.resolve();
    const self = this._self();
    if (self) {
      let list = [];
      try { list = self.list(); } catch (_) { list = []; }
      this._heard(self.id, Array.isArray(list) ? list : []);
      if (this._mergeAll(self.id)) this.emit('changed');
    }
    return this._push();
  }

  _self() {
    try { return this.self() || null; } catch (_) { return null; }
  }

  // One run at a time. A call during a run asks for one more pass, and ends when the run does.
  _push() {
    if (this.pushing) { this.again = true; return this.run; }
    this.pushing = true;
    this.run = this._run();
    return this.run;
  }

  async _run() {
    try {
      let pass = 0;
      do {
        this.again = false;
        pass += 1;
        const self = this._self();
        let peers = [];
        try { peers = this.peers() || []; } catch (_) { peers = []; }
        // Each Meter Host on its own: one that is slow to answer holds up no other.
        await Promise.all((self ? [self, ...peers] : peers).map((peer) => this._pushTo(peer)));
      } while (this.again && !this.stopped && pass < this.options.maxPasses);
    } finally {
      this.pushing = false;
    }
  }

  async _pushTo(peer) {
    if (!this.known.has(peer.id)) return; // not heard from yet: what it keeps is not known
    let sends = 0;
    for (const entry of this.local.entries()) {
      if (this.stopped || sends >= this.options.maxSendsPerRun) return;
      const known = this.known.get(peer.id);
      if (!known) return;
      // Only what this window made is handed on.
      if (!this.local.madeHere(entry)) continue;
      const theirs = known.get(entry.id);
      if (theirs && !isNewer(entry, theirs)) continue;
      // To the Meter Hosts it names. One that keeps an older copy and is no longer named
      // is told so once, and nothing of the Site after that.
      const named = names(entry, peer.id);
      const toldKey = `${peer.id}|${entry.id}`;
      // That a Site is gone says nothing of what was in it: whoever keeps a copy learns so.
      if (!named && (!theirs || (this.told.has(toldKey) && !entry.removed))) continue;
      sends += 1;
      let answer;
      try { answer = await peer.send(entry); } catch (_) { answer = null; }
      if (!answer || answer.unreachable) continue; // not delivered: offered again next time
      if (named) this.told.delete(toldKey); else this.told.add(toldKey);
      const now = this.known.get(peer.id);
      if (!now) return;
      if (answer.success) {
        now.set(entry.id, version(entry));
      } else if (answer.site && answer.site.id === entry.id) {
        // It keeps a later one: that is what it has, and what is taken where allowed.
        now.set(entry.id, version(answer.site));
        if (this._merge(peer.id, [answer.site])) { this.emit('changed'); this.again = true; }
      } else {
        now.set(entry.id, version(entry)); // refused: not offered again until it speaks
      }
    }
  }
}

module.exports = { SiteExchange, DEFAULTS, names };
