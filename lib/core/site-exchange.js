'use strict';
// Keeps this computer's Sites (lib/core/local-sites.js) in step with the Meter Hosts
// they name (docs/adr/0005, docs/phone-api.md "Sites"): the Meter Hosts this computer
// is paired with, and this computer itself while it is one. It does what a phone does:
// takes each Site that is later than its own, and hands each of its own that is later
// to the Meter Hosts the Site names, where their "Change sites" switch allows.
//
// What another Meter Host says here is acted on, so it is held to a rule: a Meter Host
// may only change a Site that names it, or take itself out of one. It can move other
// Meter Hosts into its own Site, as the phones' contract lets it, but it cannot touch a
// Site it has no part in. Never a password, and nothing is sent to a Meter Host a Site
// does not name, and a Site is handed on only as this computer's own window made it:
// what one Meter Host said is never passed to another. Pure Node.

const { EventEmitter } = require('node:events');
const { isNewer } = require('./shared-sites');

const DEFAULTS = {
  minGapMs: 1000,     // one list from a Meter Host is acted on at a time, this far apart
  maxSendsPerRun: 200,
};

const names = (site, hostId) => Boolean(site) && !site.removed
  && (site.hosts.some((host) => host.k === hostId) || site.others.some((host) => host.k === hostId));

class SiteExchange extends EventEmitter {
  // options:
  //   local   the Sites kept here: find(id), entries(), take(entry) -> { changed }
  //   peers   () => [{ id, send(entry) -> Promise<{ success, site? }> }]: the Meter Hosts that can be
  //           written to now. An answer's site is already checked (lib/core/host-data.js).
  //   self    () => null, or this computer as a Meter Host: { id, list(), send(entry) }
  constructor({ local, peers = () => [], self = () => null, ...options } = {}) {
    super();
    if (!local) throw new TypeError('SiteExchange needs the Sites kept here');
    this.local = local;
    this.peers = peers;
    this.self = self;
    this.options = { ...DEFAULTS, ...options };
    this.known = new Map();    // Meter Host id -> Map(Site id -> { rev, at }): what it keeps
    this.waiting = new Map();  // Meter Host id -> { list, timer }: said, not yet acted on
    this.heardAt = new Map();
    this.pushing = false;
    this.again = false;
    this.stopped = false;
  }

  stop() {
    this.stopped = true;
    for (const { timer } of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
  }

  // A Meter Host said which Sites it keeps (its whole list, already checked and bounded).
  // A Meter Host that says so again and again is listened to once in a while.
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
    this.known.set(hostId, new Map(list.map((entry) => [entry.id, { rev: entry.rev, at: entry.at }])));
    if (this._merge(hostId, list)) this.emit('changed');
    this._push();
  }

  // Takes what is later and allowed. Answers whether anything kept here changed.
  _merge(hostId, list) {
    let changed = false;
    for (const entry of list) {
      const mine = this.local.find(entry.id);
      if (mine && !isNewer(entry, mine)) continue;
      // Only a Site it has a part in: one that names it, or one kept here that does.
      if (!names(entry, hostId) && !names(mine, hostId)) continue;
      try {
        if (this.local.take(entry).changed) changed = true;
      } catch (_) { /* not kept: the file could not be written */ }
    }
    return changed;
  }

  // A Meter Host is no longer connected, or no longer paired: what it keeps is unknown again.
  lost(hostId) {
    this.known.delete(hostId);
    this.heardAt.delete(hostId);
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
      this.known.set(self.id, new Map(list.map((entry) => [entry.id, { rev: entry.rev, at: entry.at }])));
      if (this._merge(self.id, list)) this.emit('changed');
    }
    return this._push();
  }

  _self() {
    try { return this.self() || null; } catch (_) { return null; }
  }

  async _push() {
    if (this.pushing) { this.again = true; return; }
    this.pushing = true;
    try {
      let sends = 0;
      do {
        this.again = false;
        const self = this._self();
        let peers = [];
        try { peers = this.peers() || []; } catch (_) { peers = []; }
        for (const peer of self ? [self, ...peers] : peers) {
          const known = this.known.get(peer.id);
          if (!known) continue; // not heard from yet: what it keeps is not known
          for (const entry of this.local.entries()) {
            if (this.stopped || sends >= this.options.maxSendsPerRun) return;
            const theirs = known.get(entry.id);
            if (theirs && !isNewer(entry, theirs)) continue;
            // Only what was made on this computer is handed on. A version another Meter
            // Host gave is shown here and goes no further, so that one Meter Host cannot
            // change what another keeps by way of this computer.
            if (this.local.fromElsewhere(entry)) continue;
            // To the Meter Hosts it names, and to one that still keeps an older copy.
            if (!theirs && !names(entry, peer.id)) continue;
            sends += 1;
            let answer;
            try { answer = await peer.send(entry); } catch (_) { answer = null; }
            if (!answer) continue;
            if (answer.success) {
              known.set(entry.id, { rev: entry.rev, at: entry.at });
            } else if (answer.site && answer.site.id === entry.id) {
              // It keeps a later one: that is what it has, and what is taken.
              known.set(entry.id, { rev: answer.site.rev, at: answer.site.at });
              if (this._merge(peer.id, [answer.site])) { this.emit('changed'); this.again = true; }
            } else {
              known.set(entry.id, { rev: entry.rev, at: entry.at }); // refused: not offered again until it speaks
            }
          }
        }
      } while (this.again && !this.stopped);
    } finally {
      this.pushing = false;
    }
  }
}

module.exports = { SiteExchange, DEFAULTS, names };
