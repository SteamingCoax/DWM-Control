'use strict';
// This computer's connections to the Meter Hosts it is paired with (docs/adr/0006). For
// each one: sign in, follow its events, keep what it last said about its Meters, and
// carry this window's requests to it. The window is told through 'event' and asks through
// snapshot() and request(); it never talks to another computer itself.
//
// Everything a Meter Host says goes through lib/core/host-data.js before it is kept or
// passed on. What this window may ask of it is the short list in REQUESTS, each rebuilt
// from checked fields, and the raw command and firmware steps in ACTIONS; the
// Remote-control switches on that Meter Host still decide every one of them.
//
// Nothing here requires electron.

const { EventEmitter } = require('node:events');
const data = require('./host-data');

// What a link is doing. The window shows it.
//   connecting      signing in or waiting for the first picture
//   connected
//   needs-password  no password kept, or the one kept is wrong: the user must type it
//   wrong-key       the computer at its addresses is not the paired one; nothing was sent
//   too-old         its DWM Control is older than this app works with
//   unreachable     no answer; tried again by itself
//   waiting         it asked for a pause after too many attempts
const DEFAULTS = {
  historyMs: 5 * 60 * 1000,                      // asked of the Meter Host when connecting
  retryMs: [1000, 2000, 5000, 10000, 30000],     // after a lost link, then the last one for ever
  wrongKeyRetryMs: 60000,
  readyTimeoutMs: 10000,
  // A Meter Host reads a Meter at most 100 times a second. More readings than this for
  // one Meter in one second are dropped, so that no Meter Host can keep this computer
  // busy drawing.
  maxReadingsPerSecond: 250,
  maxChangesPerSecond: 100,   // changes to its Meters, its switches, its list
  maxEventsPerSecond: 4000,   // of any kind; past this the link is dropped and tried again later
  // New Meters a Meter Host may show: this many at once, then one more every so often.
  // Each new Meter is remembered by the window, so a stream of made-up ones is refused.
  newMeterBurst: 2 * data.LIMITS.meters,
  newMeterEveryMs: 10000,
  maxSnapshotBytes: 4 * 1024 * 1024, // its answer to meters-subscribe, recent readings included
  maxSitesBytes: 1024 * 1024, // its answer to sites-list
  maxSchematicBytes: 256 * 1024, // and to site-schematic-get: twice what a schematic may be
  maxRawPerSecond: 200,       // pieces of a Meter's answers to raw commands
  maxRawCharsPerSecond: 65536, // and their length together
  maxProgressPerSecond: 50,   // lines of an upload's progress
  maxRawOpen: 8,              // Meters this window has a raw command box open on, per Meter Host
  // Steps of a firmware update take longer there than any other request.
  slowMs: { 'download-latest-firmware': 120000, 'get-dfu-devices': 30000, 'upload-firmware': 300000 },
  steadyMs: 60000,            // a link up this long starts its back-off afresh when it drops
};

// The requests this window may send on, and what each may carry.
const CONFIG_NAMES = ['elem', 'eval', 'etype', 'range', 'avgw', 'bright'];
const keyOnly = (arg, key) => ({ key });
const REQUESTS = {
  'meter-refresh': keyOnly,
  'meter-save': keyOnly,
  'meter-identify': keyOnly,
  'meter-connect': keyOnly,
  'meter-disconnect': keyOnly,
  'meter-restart': keyOnly,
  'meter-enter-dfu': keyOnly,
  'meter-rename': (arg, key) => {
    const name = data.text(arg.name, 32);
    return name ? { key, name } : null;
  },
  'meter-set-config': (arg, key) => {
    const valueOk = (typeof arg.value === 'number' && Number.isFinite(arg.value))
      || (typeof arg.value === 'string' && /^[A-Za-z0-9._+-]{1,32}$/.test(arg.value));
    const elementOk = arg.element === undefined || arg.element === null || (Number.isInteger(arg.element) && arg.element >= 1 && arg.element <= 8);
    if (!CONFIG_NAMES.includes(arg.name) || !valueOk || !elementOk) return null;
    return arg.element == null ? { key, name: arg.name, value: arg.value } : { key, name: arg.name, value: arg.value, element: arg.element };
  },
};

// What else this window may ask about a Meter of another Meter Host. Each is a method of
// its link, which builds the request from what that Meter Host said and what was checked.
const ACTIONS = {
  'raw-write': (link, key, arg) => link.rawWrite(key, arg.data),
  'raw-close': (link, key) => link.rawClose(key),
  'fw-download': (link) => link.fwDownload(),
  'fw-devices': (link) => link.fwDevices(),
  'fw-upload': (link, key, arg) => link.fwUpload(arg.device),
};

const failure = (code, error) => ({ success: false, code, error });

class Link {
  constructor(owner, host) {
    this.owner = owner;
    this.id = host.keyPin;
    this.name = host.name;
    this.state = 'connecting';
    this.error = null;
    this.retryAfter = null;
    this.permissions = data.permissions(null);
    this.enabled = true;
    this.rateMs = null;
    this.meters = new Map();   // this computer's key -> checked view
    this.raw = new Map();      // this computer's key -> the port opened there for raw commands
    this.fwFile = null;        // where that Meter Host put the firmware it downloaded
    this.fwUploading = false;
    this.history = new Map();  // this computer's key -> readings, oldest first
    this.client = null;
    this.stream = null;
    this.epoch = null;
    this.timer = null;
    this.attempt = 0;
    this.run = 0;              // raised whenever the link starts over; older work stops
    this.known = new Set();    // Meters it has been allowed to show
    this.allowance = owner.options.newMeterBurst;
    this.allowedAt = Date.now();
    this.upSince = 0;
    this.subscribing = false;
    this.subscribeAgain = false;
    this.gone = false;
  }

  view() {
    return {
      id: this.id, name: this.name, state: this.state, error: this.error, retryAfter: this.retryAfter,
      permissions: { ...this.permissions }, enabled: this.enabled, rateMs: this.rateMs,
    };
  }

  _set(state, error = null, retryAfter = null) {
    this.state = state;
    this.error = error;
    this.retryAfter = retryAfter;
    this.owner._emit({ type: 'host', host: this.view() });
  }

  _drop() {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.stream) { try { this.stream.close(); } catch (_) { /* already closed */ } }
    if (this.client) this.client.close();
    this.stream = null;
    this.client = null;
    this.epoch = null;
    this.raw.clear(); // the Meter Host closes what a connection had open when it ends
    this.fwUploading = false;
  }

  stop() {
    this.gone = true;
    this.run += 1;
    this._drop();
  }

  _later(ms, state, error, retryAfter = null) {
    this.run += 1; // nothing still arriving from the old connection is listened to
    this._drop();
    if (this.gone) return;
    this._set(state, error, retryAfter);
    const run = this.run;
    this.timer = setTimeout(() => { if (run === this.run && !this.gone) this.connect(); }, ms);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  _retry(error) {
    const delays = this.owner.options.retryMs;
    // Only a link that stayed up starts over with short waits: one that is dropped again
    // and again, by a Meter Host that wants to keep this computer busy, waits longer each time.
    if (this.upSince && Date.now() - this.upSince >= this.owner.options.steadyMs) this.attempt = 0;
    this.upSince = 0;
    const ms = delays[Math.min(this.attempt, delays.length - 1)];
    this.attempt += 1;
    this._later(ms, 'unreachable', error || 'The Meter Host does not answer.');
  }

  // Starts over: signs in, opens the event stream, asks for the whole picture.
  async connect() {
    this.run += 1;
    const run = this.run;
    const current = () => run === this.run && !this.gone;
    this._drop();
    const host = this.owner.paired.get(this.id);
    if (!host) return;
    this.name = host.name;
    const password = this.owner.paired.passwordFor(this.id);
    if (!password) {
      this._set('needs-password', 'Type this Meter Host\'s password to connect.');
      return;
    }
    this._set('connecting');

    let client;
    try {
      client = await this.owner.hostClient.signInToHost(host, password, {
        maxBytesFor: { 'meters-subscribe': this.owner.options.maxSnapshotBytes, 'sites-list': this.owner.options.maxSitesBytes, 'site-schematic-get': this.owner.options.maxSchematicBytes },
        timeoutMsFor: this.owner.options.slowMs,
        ...this.owner.options.clientOptions,
      });
    } catch (error) {
      if (current()) this._failed(error);
      return;
    }
    if (!current()) { client.close(); return; }
    this.client = client;

    try {
      let ready = null;
      const whenReady = new Promise((resolve, reject) => {
        ready = resolve;
        const timer = setTimeout(() => reject(Object.assign(new Error('The Meter Host did not start its events.'), { code: 'UNREACHABLE' })), this.owner.options.readyTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      this.stream = await client.openEvents({
        onEvent: (event) => { if (current()) this._onEvent(event, ready); },
        onClose: (error) => { if (current()) this._failed(error); },
      });
      if (!current()) { this._drop(); return; }
      await whenReady;
      if (!current()) return;
      await this._subscribe(current);
    } catch (error) {
      if (current()) this._failed(error);
    }
  }

  // Asks for the whole picture. One question at a time: a second wish for it while one is
  // on its way is remembered and asked once, afterwards.
  async _subscribe(current) {
    if (this.subscribing) { this.subscribeAgain = true; return; }
    this.subscribing = true;
    try {
      do {
        this.subscribeAgain = false;
        let answer;
        try {
          answer = await this.client.call('meters-subscribe', { historyMs: this.owner.options.historyMs });
        } catch (error) {
          // More recent readings than this computer takes in one answer: go without them.
          if (!error || error.code !== 'TOO_LARGE' || !current()) throw error;
          answer = await this.client.call('meters-subscribe', { historyMs: 1 });
        }
        if (!current()) return;
        const picture = data.snapshot(this.id, answer);
        const meters = this._admit(picture.meters);
        this.enabled = picture.enabled;
        this.rateMs = picture.rateMs;
        this.meters = new Map(meters.map((meter) => [meter.key, meter]));
        this.history = new Map(meters.map((meter) => [meter.key, picture.history[meter.key] || []]));
        const history = Object.fromEntries(this.history);
        if (!this.upSince) this.upSince = Date.now();
        this._set('connected');
        this.owner._emit({ type: 'meters', host: this.id, meters, history });
        await this._askSites(current);
      } while (this.subscribeAgain && current());
    } finally {
      this.subscribing = false;
    }
  }

  // The Sites it keeps (docs/adr/0005). A Meter Host too old to keep any simply has none.
  async _askSites(current) {
    let answer;
    try { answer = await this.client.call('sites-list'); } catch (_) { return; }
    if (!current() || !answer || answer.success !== true) return;
    this.owner.emit('sites', { host: this.id, sites: data.sites(answer.sites) });
  }

  // Hands it a Site, or the removal of one. Only where its "Change sites" switch is on.
  async siteSend(entry) {
    if (this.state !== 'connected' || !this.client || !this.permissions.sites) return { success: false, unreachable: true };
    const client = this.client;
    try {
      const answer = entry.removed
        ? await client.call('site-remove', { id: entry.id, rev: entry.rev, at: entry.at })
        : await client.call('site-put', { site: entry });
      const said = answer && typeof answer === 'object' ? answer : {};
      const [site] = data.sites([said.site]);
      return said.success === true ? { success: true } : { success: false, ...(site ? { site } : {}) };
    } catch (error) {
      if (error && error.code === 'SIGNED_OUT' && client === this.client) this._failed({ code: 'UNREACHABLE' });
      return { success: false, unreachable: true }; // not delivered: it is offered again
    }
  }

  // The schematics of the Sites it keeps (lib/core/site-schematics.js): which it has,
  // one of them, and handing it one. Each answer is checked like anything else it says.
  // null means it could not be asked, or is too old to keep any.
  async _schematicCall(channel, arg) {
    if (this.state !== 'connected' || !this.client) return null;
    const client = this.client;
    try {
      const answer = await client.call(channel, arg);
      return answer && typeof answer === 'object' ? answer : null;
    } catch (error) {
      if (error && error.code === 'SIGNED_OUT' && client === this.client) this._failed({ code: 'UNREACHABLE' });
      return null;
    }
  }

  async schematicList() {
    const answer = await this._schematicCall('site-schematics-list');
    return answer && answer.success === true ? data.schematicVersions(answer.schematics) : null;
  }

  async schematicGet(site) {
    const answer = await this._schematicCall('site-schematic-get', { site });
    return answer && answer.success === true ? data.schematic(answer.schematic) : null;
  }

  // Only where its "Change sites" switch is on.
  async schematicSend(schematic) {
    if (!this.permissions.sites) return null;
    const answer = await this._schematicCall('site-schematic-put', { schematic });
    if (!answer) return null;
    const [kept] = data.schematicVersions([answer.schematic]);
    return answer.success === true ? { success: true } : { success: false, ...(kept ? { schematic: kept } : {}) };
  }

  // The Meters of a list that this Meter Host may show: those it has shown before, and
  // new ones as far as its allowance goes.
  _admit(meters) {
    const options = this.owner.options;
    const now = Date.now();
    const earned = Math.floor((now - this.allowedAt) / options.newMeterEveryMs);
    if (earned > 0) {
      this.allowance = Math.min(options.newMeterBurst, this.allowance + earned);
      this.allowedAt += earned * options.newMeterEveryMs;
    }
    const out = [];
    for (const meter of meters) {
      if (!this.known.has(meter.key)) {
        if (this.allowance < 1) continue;
        this.allowance -= 1;
        this.known.add(meter.key);
      }
      out.push(meter);
    }
    if (this.known.size > 8 * data.LIMITS.meters) {
      const kept = new Set(out.map((meter) => meter.key));
      for (const key of this.known) if (!kept.has(key) && !this.meters.has(key)) this.known.delete(key);
    }
    return out;
  }

  _failed(error) {
    const code = error && error.code;
    if (code === 'WRONG_PASSWORD') {
      this._drop();
      this.owner.paired.passwordRefused(this.id);
      this._set('needs-password', 'This Meter Host\'s password has changed. Type the new one.');
    } else if (code === 'WRONG_KEY') {
      this._later(this.owner.options.wrongKeyRetryMs, 'wrong-key', 'The computer at this Meter Host\'s address is a different one. Nothing was sent to it. If the Meter Host was reinstalled, forget it and pair again.');
    } else if (code === 'TOO_OLD') {
      this._later(this.owner.options.wrongKeyRetryMs, 'too-old', 'This Meter Host runs an older DWM Control than this app can work with.');
    } else if (code === 'TOO_MANY_ATTEMPTS') {
      const seconds = Number.isFinite(error.retryAfter) ? Math.min(3600, Math.max(1, error.retryAfter)) : 30;
      this._later((seconds + 1) * 1000, 'waiting', 'Too many sign-in attempts on this Meter Host. Trying again shortly.', seconds);
    } else {
      this._retry(null);
    }
  }

  _onEvent(event, ready) {
    if (!event || typeof event.event !== 'string') return;
    const limits = this.owner.options;
    if (this._tooFast(' every', limits.maxEventsPerSecond)) {
      this._failed({ code: 'UNREACHABLE' }); // more than any Meter Host sends: let go and wait
      return;
    }
    if (event.event === 'remote-ready') {
      const said = event.data && typeof event.data === 'object' ? event.data : {};
      const epoch = typeof said.epoch === 'string' ? said.epoch.slice(0, 64) : '';
      const next = data.permissions(said.permissions);
      const changed = JSON.stringify(next) !== JSON.stringify(this.permissions);
      const forgotten = this.epoch !== null && epoch !== this.epoch;
      // The same again is nothing new. Anything else is a change, and counted as one.
      if (this.epoch !== null && !forgotten && !changed) return;
      if (this.epoch !== null && this._tooFast(' changes', limits.maxChangesPerSecond)) return;
      this.permissions = next;
      this.epoch = epoch;
      if (ready) ready();
      if (forgotten && this.state === 'connected') {
        // The Meter Host no longer knows this viewer: ask for the whole picture again.
        const run = this.run;
        this._subscribe(() => run === this.run && !this.gone).catch((error) => { if (run === this.run && !this.gone) this._failed(error); });
      } else if (this.state === 'connected' && changed) {
        this.owner._emit({ type: 'host', host: this.view() });
      }
      return;
    }
    if (event.event === 'remote-permissions') {
      const next = data.permissions(event.data);
      if (JSON.stringify(next) === JSON.stringify(this.permissions)) return;
      if (this._tooFast(' changes', limits.maxChangesPerSecond)) return;
      this.permissions = next;
      this.owner._emit({ type: 'host', host: this.view() });
      return;
    }
    if (event.event === 'sites-event') {
      if (this.state !== 'connected' || this._tooFast(' changes', limits.maxChangesPerSecond)) return;
      const said = event.data && typeof event.data === 'object' ? event.data : {};
      if (said.type === 'sites') this.owner.emit('sites', { host: this.id, sites: data.sites(said.sites) });
      // Only that something changed: what did is asked for (lib/core/schematic-exchange.js).
      if (said.type === 'schematics') this.owner.emit('schematics', { host: this.id });
      return;
    }
    if (event.event === 'serial-data') {
      // A Meter's answer to a raw command typed here: only from a port opened for one.
      const said = event.data && typeof event.data === 'object' ? event.data : {};
      if (this.state !== 'connected' || this.raw.size === 0 || typeof said.portPath !== 'string') return;
      let key = null;
      for (const [k, port] of this.raw) if (port === said.portPath) { key = k; break; }
      const text = key ? data.rawText(said.data) : '';
      if (!text || this._tooFast(' raw', limits.maxRawPerSecond)) return;
      const length = (this.pace.get(' raw length') || 0) + text.length;
      if (length > limits.maxRawCharsPerSecond) return;
      this.pace.set(' raw length', length);
      this.owner._emit({ type: 'raw', host: this.id, key, data: text });
      return;
    }
    if (event.event === 'upload-progress') {
      if (this.state !== 'connected' || !this.fwUploading || this._tooFast(' progress', limits.maxProgressPerSecond)) return;
      const line = data.text(typeof event.data === 'string' ? event.data : event.data && event.data.message, data.LIMITS.progress);
      if (line) this.owner._emit({ type: 'fw-progress', host: this.id, line });
      return;
    }
    if (event.event !== 'meters-event' || this.state !== 'connected') return;
    const said = data.event(this.id, event.data);
    if (!said) return;
    // Changes to its list of Meters come a few at a time; a stream of them is not believed.
    if (said.type !== 'reading' && this._tooFast(' changes', limits.maxChangesPerSecond)) return;

    switch (said.type) {
      case 'meters': {
        const listed = this._admit(said.meters);
        const next = new Map(listed.map((meter) => [meter.key, meter]));
        for (const key of this.history.keys()) if (!next.has(key)) this.history.delete(key);
        for (const key of next.keys()) if (!this.history.has(key)) this.history.set(key, []);
        this.meters = next;
        this._rawSweep();
        this.owner._emit({ type: 'meters', host: this.id, meters: listed });
        break;
      }
      case 'meter': {
        const before = this.meters.get(said.meter.key);
        if (!before && (this.meters.size >= data.LIMITS.meters || this._admit([said.meter]).length === 0)) return;
        if (!before || before.historyEpoch !== said.meter.historyEpoch) this.history.set(said.meter.key, []);
        this.meters.set(said.meter.key, said.meter);
        this._rawSweep();
        this.owner._emit({ type: 'meter', host: this.id, meter: said.meter });
        break;
      }
      case 'reading': {
        const meter = this.meters.get(said.key);
        const kept = this.history.get(said.key);
        if (!meter || !kept || this._tooFast(said.key)) return;
        meter.reading = said.reading;
        if (kept.length && said.reading.t < kept[kept.length - 1].t) kept.length = 0;
        kept.push(said.reading);
        const cutoff = said.reading.t - data.LIMITS.historyKeepMs;
        let drop = 0;
        while (drop < kept.length && kept[drop].t < cutoff) drop += 1;
        if (kept.length - drop > data.LIMITS.history) drop = kept.length - data.LIMITS.history;
        if (drop > 0) kept.splice(0, drop);
        this.owner._emit({ type: 'reading', host: this.id, key: said.key, reading: said.reading });
        break;
      }
      case 'rate':
        this.rateMs = said.rateMs;
        this.owner._emit({ type: 'host', host: this.view() });
        break;
      case 'enabled':
        this.enabled = said.enabled;
        this.owner._emit({ type: 'host', host: this.view() });
        break;
      default:
    }
  }

  // Whether this Meter has already sent as many readings this second as are believed.
  _tooFast(key, limit = this.owner.options.maxReadingsPerSecond) {
    const second = Math.floor(Date.now() / 1000);
    if (this.paceSecond !== second) {
      this.paceSecond = second;
      this.pace = new Map();
    }
    const count = (this.pace.get(key) || 0) + 1;
    this.pace.set(key, count);
    return count > limit;
  }

  request(channel, args) {
    return this._ask(async (client) => data.result(this.id, await client.call(channel, args)));
  }

  // A raw command for one of its Meters. The port is the one that Meter Host gave for the
  // Meter, opened there on the first command; its rawCommands switch decides each frame.
  rawWrite(key, text) {
    if (typeof text !== 'string' || !text || text.length > data.LIMITS.rawCommand) return failure('BAD_REQUEST', 'Not a command.');
    return this._ask(async (client) => {
      const meter = this.meters.get(key);
      const port = meter && meter.hostPort;
      if (!port) return failure('NO_METER', 'That meter is not on its Meter Host now.');
      const fresh = this.raw.get(key) !== port;
      if (fresh) {
        if (!this.raw.has(key) && this.raw.size >= this.owner.options.maxRawOpen) return failure('BUSY', 'Too many meters have a raw command open.');
        const opened = data.result(this.id, await client.call('open-serial-port', { portPath: port, baudRate: 115200 }));
        if (client !== this.client) return failure('HOST_UNREACHABLE', 'The Meter Host did not answer.');
        if (!opened.success) return opened;
        this.raw.set(key, port);
        // The Meter may have gone, or moved, while its port was being opened: the command
        // is not sent to whatever is on that port now.
        const now = this.meters.get(key);
        if (!now || now.hostPort !== port) {
          await this.rawClose(key);
          return failure('NO_METER', 'That meter is not on its Meter Host now.');
        }
      }
      const sent = data.result(this.id, await client.call('write-serial', { portPath: port, data: text }));
      // Nothing stays open there for a command that was not sent: a port just opened, or
      // one that no longer takes what is written to it.
      if (!sent.success && client === this.client && (fresh || !sent.notAllowed)) await this.rawClose(key);
      return sent;
    });
  }

  async rawClose(key) {
    const port = this.raw.get(key);
    if (!port) return { success: true };
    this.raw.delete(key);
    const answer = await this._ask(async (client) => data.result(this.id, await client.call('close-serial-port', { portPath: port })));
    return answer.success ? answer : { success: true }; // it is closed there when the connection ends, at the latest
  }

  // A Meter that has gone, or is on another port now, has nothing open any more.
  _rawSweep() {
    for (const [key, port] of this.raw) {
      const meter = this.meters.get(key);
      if (!meter || meter.hostPort !== port) this.rawClose(key).catch(() => {});
    }
  }

  // The steps of a firmware update, each done by that Meter Host on its own computer: it
  // downloads the firmware, finds the Meter in update mode and uploads. Its firmware
  // switch decides. The file's place there is kept here and never given to the window.
  fwDownload() {
    return this._ask(async (client) => {
      const said = data.downloaded(await client.call('download-latest-firmware'));
      if (client !== this.client) return failure('HOST_UNREACHABLE', 'The Meter Host did not answer.');
      if (!said.file) return failure('HOST_FAILED', 'The Meter Host did not download the firmware.');
      this.fwFile = said.file;
      return said.version ? { success: true, version: said.version } : { success: true };
    });
  }

  fwDevices() {
    return this._ask(async (client) => data.dfuDevices(await client.call('get-dfu-devices')));
  }

  fwUpload(device) {
    if (!this.fwFile) return failure('BAD_REQUEST', 'The firmware has not been downloaded on that Meter Host.');
    if (this.fwUploading) return failure('BUSY', 'An upload is already running on that Meter Host.');
    const serial = device && typeof device === 'object' && typeof device.serial === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(device.serial) ? device.serial : '';
    return this._ask(async (client) => {
      this.fwUploading = true;
      try {
        return data.uploaded(await client.call('upload-firmware', { hexFilePath: this.fwFile, deviceInfo: serial ? { serial } : {} }));
      } finally {
        if (client === this.client) this.fwUploading = false;
      }
    });
  }

  async _ask(work) {
    if (this.state !== 'connected' || !this.client) return failure('HOST_UNREACHABLE', 'This Meter Host is not connected.');
    const client = this.client;
    try {
      return await work(client);
    } catch (error) {
      // Signed out there: sign in again, after a wait like any other lost link.
      if (error && error.code === 'SIGNED_OUT' && client === this.client) this._failed({ code: 'UNREACHABLE' });
      if (error && error.code === 'REFUSED') return failure('REFUSED', data.text(error.message, data.LIMITS.error) || 'The Meter Host refused.');
      return failure('HOST_UNREACHABLE', 'The Meter Host did not answer.');
    }
  }
}

class HostLinks extends EventEmitter {
  // options: paired (lib/core/paired-hosts.js), hostClient (lib/host-client or a stand-in),
  // and any of DEFAULTS.
  constructor({ paired, hostClient = require('../host-client'), ...options } = {}) {
    super();
    if (!paired) throw new TypeError('HostLinks needs the paired Meter Hosts');
    this.paired = paired;
    this.hostClient = hostClient;
    this.options = { ...DEFAULTS, clientOptions: {}, ...options };
    this.links = new Map();
    this.running = false;
  }

  _emit(payload) {
    this.emit('event', payload);
  }

  start() {
    this.running = true;
    this.sync();
  }

  stop() {
    this.running = false;
    for (const link of this.links.values()) link.stop();
    this.links.clear();
  }

  // The user asked for a Meter Host to be tried now and not after the wait. Not while
  // that Meter Host has said to wait (too many sign-in attempts there), and a link that
  // needs its password is tried only with a new one (setPassword, then sync).
  tryAgain(id) {
    const link = this.running ? this.links.get(id) : null;
    if (!link) return { success: false, code: 'NO_HOST', error: 'That Meter Host is not paired.' };
    if (link.state === 'waiting') return { success: false, code: 'TOO_MANY_ATTEMPTS', error: 'That Meter Host asked this computer to wait. It is tried again by itself.' };
    if (link.state === 'needs-password') return { success: false, code: 'WRONG_PASSWORD', error: 'Type this Meter Host\'s password first.' };
    if (link.state === 'unreachable' || link.state === 'wrong-key' || link.state === 'too-old') link.connect();
    return { success: true };
  }

  // Brings the links in step with the paired Meter Hosts: a new one is connected, a
  // forgotten one is dropped with its Meters, and one that was waiting for a password is
  // tried again. retry names a Meter Host to start over whatever its state.
  sync({ retry = null } = {}) {
    if (!this.running) return;
    const hosts = this.paired.list().hosts;
    const wanted = new Set(hosts.map((host) => host.id));
    let changed = false;
    for (const [id, link] of this.links) {
      if (wanted.has(id)) continue;
      link.stop();
      this.links.delete(id);
      changed = true;
    }
    for (const host of hosts) {
      let link = this.links.get(host.id);
      if (!link) {
        const record = this.paired.get(host.id);
        if (!record) continue;
        link = new Link(this, record);
        this.links.set(host.id, link);
        changed = true;
        link.connect();
      } else if (host.id === retry || link.state === 'needs-password') {
        link.attempt = 0;
        link.connect();
      } else if (link.name !== host.name) {
        link.name = host.name;
        this._emit({ type: 'host', host: link.view() });
      }
    }
    if (changed) this._emit({ type: 'hosts', hosts: [...this.links.values()].map((link) => link.view()) });
  }

  // Everything a window needs when it starts watching.
  snapshot({ historyMs } = {}) {
    const span = Number.isFinite(historyMs) && historyMs > 0 ? historyMs : this.options.historyMs;
    return {
      success: true,
      hosts: [...this.links.values()].map((link) => {
        const history = {};
        for (const [key, kept] of link.history) {
          const from = kept.length ? kept[kept.length - 1].t - span : 0;
          let start = kept.length;
          while (start > 0 && kept[start - 1].t >= from) start -= 1;
          history[key] = kept.slice(start);
        }
        return { ...link.view(), meters: [...link.meters.values()], history };
      }),
    };
  }

  // The Meter Hosts a Site can be handed to now (lib/core/site-exchange.js): connected,
  // with their "Change sites" switch on.
  schematicPeers() {
    return [...this.links.values()]
      .filter((link) => link.state === 'connected')
      .map((link) => ({ id: link.id, list: () => link.schematicList(), get: (site) => link.schematicGet(site), send: (schematic) => link.schematicSend(schematic) }));
  }

  sitePeers() {
    return [...this.links.values()]
      .filter((link) => link.state === 'connected' && link.permissions.sites)
      .map((link) => ({ id: link.id, send: (entry) => link.siteSend(entry) }));
  }

  // Whether a request names a Meter of another Meter Host.
  handles(channel, arg) {
    return Object.prototype.hasOwnProperty.call(REQUESTS, channel) && Boolean(arg) && data.split(arg.key) !== null;
  }

  // Carries one of this window's requests to the Meter Host that has the Meter.
  async request(channel, arg) {
    if (!Object.prototype.hasOwnProperty.call(REQUESTS, channel)) return failure('BAD_REQUEST', 'That cannot be done on another Meter Host yet.');
    const src = arg && typeof arg === 'object' ? arg : {};
    const where = data.split(src.key);
    if (!where) return failure('BAD_REQUEST', 'A meter is required');
    const link = this.links.get(where.hostId);
    if (!link) return failure('NO_HOST', 'That Meter Host is not paired.');
    const args = REQUESTS[channel](src, where.key);
    if (!args) return failure('BAD_REQUEST', 'Not a meter setting');
    return link.request(channel, args);
  }

  // A raw command or a firmware step for a Meter of another Meter Host (ACTIONS).
  async act(name, arg) {
    if (!Object.prototype.hasOwnProperty.call(ACTIONS, name)) return failure('BAD_REQUEST', 'That cannot be done on another Meter Host.');
    const src = arg && typeof arg === 'object' ? arg : {};
    const where = data.split(src.key);
    if (!where) return failure('BAD_REQUEST', 'A meter of another Meter Host is required.');
    const link = this.links.get(where.hostId);
    if (!link) return failure('NO_HOST', 'That Meter Host is not paired.');
    return ACTIONS[name](link, src.key, src);
  }
}

module.exports = { HostLinks, DEFAULTS, REQUESTS, ACTIONS };
