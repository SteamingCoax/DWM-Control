'use strict';
// The Meter Host's own poller (docs/adr/0001-meter-host-is-the-only-poller.md).
//
// One MeterService finds the meters plugged into this computer, connects to each,
// reads its facts (name, element, range, ...), polls it for readings and keeps the
// recent ones. Viewers (the desktop window, browsers, later a phone) are handed what
// it knows and never talk to a meter themselves, so a meter sees the same traffic
// whoever is watching.
//
// It talks to meters through the serial hub as one more local client, using
// dwm-core's Device for the request engine (matching replies, one request at a time,
// pacing, the proto=1 fallback). Pure Node, no Electron.
//
// Events:
//   'meters'  (views[])           the set of meters changed
//   'meter'   (view)              one meter's facts or state changed
//   'reading' ({ key, reading })  a new reading for one meter
//   'rate'    (ms)                the update rate changed
//
// A meter's `state` is one of:
//   'available'       seen on USB, about to be connected
//   'connecting'      opening and probing
//   'connected'       answering; being polled
//   'not-configured'  on USB but does not answer the API (left alone until replugged)
//   'disconnected'    someone asked for it to be disconnected (until connect() or a replug)
//   'released'        handed to something else, e.g. a firmware update (until reclaim())

const { EventEmitter } = require('events');

const DEFAULTS = {
  clientId: 'meter-service',
  scanMs: 2000,                 // how often USB is looked at for meters coming and going
  rateMs: 100,                  // one reading per meter this often
  minRateMs: 10,
  maxRateMs: 2000,
  historyKeepMs: 10 * 60 * 1000, // recent readings kept per meter
  historyMaxSamples: 120000,
  failuresBeforeReconnect: 3,   // consecutive failed polls before the connection is rebuilt
  probeTimeoutMs: 2500,
  baudRate: 115200,
  pacingMs: undefined,          // undefined = dwm-core's default delay before each command
  timeoutMs: undefined,         // undefined = dwm-core's default reply timeout
};

const CONFIG_KEYS = ['elem', 'eval', 'etype', 'range', 'avgw', 'bright'];
const READING_FIELDS = ['inst', 'avg', 'peak', 'max', 'min', 'dev', 'pvolt', 'svolt'];

function serviceError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// The same key the desktop window has always used for a meter, so saved card
// preferences keep matching: `usbmodem:<uid>` from a macOS path, `usbserial:<sn>` from
// the tail of a Windows pnpId, otherwise the path.
function buildMeterKey(port) {
  const path = port && port.path ? String(port.path) : '';
  const modem = path.match(/usbmodem([A-Za-z0-9]+)/i);
  if (modem) return `usbmodem:${modem[1]}`;
  const serial = String((port && port.pnpId) || '').match(/\\([A-Za-z0-9]+)$/);
  if (serial && serial[1].length >= 4) return `usbserial:${serial[1]}`;
  return `port:${path || 'unknown'}`;
}

// What a Device needs from a connection, carried over the serial hub.
class HubConnection extends EventEmitter {
  constructor(hub, clientId, portPath, baudRate) {
    super();
    this.hub = hub;
    this.clientId = clientId;
    this.portPath = portPath;
    this.baudRate = baudRate;
    this.isOpen = false;
  }

  async open() {
    await this.hub.open(this.clientId, this.portPath, this.baudRate);
    this.isOpen = true;
  }

  async write(text) {
    if (!this.isOpen) throw new Error('Serial port not open');
    await this.hub.write(this.clientId, this.portPath, text);
  }

  async close() {
    if (!this.isOpen) return;
    this.isOpen = false;
    try { await this.hub.close(this.clientId, this.portPath); } catch (_) { /* already gone */ }
  }

  deliver(data) {
    if (this.isOpen) this.emit('data', data);
  }

  // The port closed underneath (unplugged, rebooted).
  lost() {
    if (!this.isOpen) return;
    this.isOpen = false;
    this.emit('close');
  }
}

class MeterService extends EventEmitter {
  // options: { hub, dwmCore, log, ...DEFAULTS overrides }
  constructor(options = {}) {
    super();
    if (!options.hub) throw new Error('MeterService needs the serial hub');
    if (!options.dwmCore) throw new Error('MeterService needs dwmCore');
    this.hub = options.hub;
    this.dwmCore = options.dwmCore;
    this.log = options.log || (() => {});
    this.opts = { ...DEFAULTS };
    for (const name of Object.keys(DEFAULTS)) {
      if (options[name] !== undefined) this.opts[name] = options[name];
    }
    this.rateMs = this._clampRate(this.opts.rateMs);
    this.running = false;
    this.meters = new Map();      // key -> record
    this._scanTimer = null;
    this._scanning = null;
    this._onClientCount = (event) => this._handleClientCount(event);
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  start() {
    if (this.running) return;
    this.running = true;
    this.hub.attachClient(this.opts.clientId, {
      isLocal: true,
      send: (channel, payload) => this._handleHubMessage(channel, payload),
    });
    this.hub.on('client-count', this._onClientCount);
    const tick = () => {
      if (!this.running) return;
      this.scan().catch((error) => this.log(`Meter scan failed: ${error && error.message}`)).finally(() => {
        if (this.running) this._scanTimer = setTimeout(tick, this.opts.scanMs);
      });
    };
    tick();
  }

  async stop() {
    if (!this.running) return;
    this.running = false;
    if (this._scanTimer) { clearTimeout(this._scanTimer); this._scanTimer = null; }
    if (this._scanning) { try { await this._scanning; } catch (_) { /* reported by the scan */ } }
    this.hub.off('client-count', this._onClientCount);
    const records = [...this.meters.values()];
    this.meters.clear();
    for (const record of records) await this._teardown(record);
    try { await this.hub.detachClient(this.opts.clientId); } catch (_) { /* shutting down */ }
    this.emit('meters', []);
  }

  // ─── What viewers are handed ───────────────────────────────────────────────

  list() {
    return [...this.meters.values()].map((record) => this._view(record));
  }

  get(key) {
    const record = this.meters.get(key);
    return record ? this._view(record) : null;
  }

  // Recent readings for one meter, oldest first. sinceMs limits them to that long ago.
  history(key, sinceMs) {
    const record = this.meters.get(key);
    if (!record) return [];
    if (!Number.isFinite(sinceMs) || sinceMs <= 0) return record.history.slice();
    const from = Date.now() - sinceMs;
    let start = record.history.length;
    while (start > 0 && record.history[start - 1].t >= from) start -= 1;
    return record.history.slice(start);
  }

  // Everything a viewer needs when it starts watching.
  snapshot(options = {}) {
    const history = {};
    for (const key of this.meters.keys()) history[key] = this.history(key, options.historyMs);
    return { running: this.running, rateMs: this.rateMs, meters: this.list(), history };
  }

  _view(record) {
    return {
      key: record.key,
      portPath: record.portPath,
      state: record.state,
      demo: record.demo === true,
      uid: record.uid,
      name: record.name,
      serialNumber: record.serialNumber,
      protocolVersion: record.protocolVersion,
      firmware: record.firmware ? { ...record.firmware } : null,
      commands: record.commands.slice(),
      element: { ...record.element },
      elementProfiles: record.elementProfiles.map((profile) => ({ ...profile })),
      range: record.range ? { ...record.range } : null,
      maxPowerW: record.maxPowerW,
      brightness: record.brightness,
      averagingS: record.averagingS,
      reading: record.reading ? { ...record.reading } : null,
      historyEpoch: record.historyEpoch,
      lastError: record.lastError,
    };
  }

  // ─── Update rate ───────────────────────────────────────────────────────────

  _clampRate(ms) {
    const value = Number(ms);
    if (!Number.isFinite(value)) return DEFAULTS.rateMs;
    return Math.min(this.opts.maxRateMs, Math.max(this.opts.minRateMs, Math.round(value)));
  }

  setRate(ms) {
    const next = this._clampRate(ms);
    if (next === this.rateMs) return next;
    this.rateMs = next;
    for (const record of this.meters.values()) {
      if (record.device && record.state === 'connected') {
        record.device.stopMonitoring();
        record.device.startMonitoring({ intervalMs: next });
      }
    }
    this.emit('rate', next);
    return next;
  }

  // ─── Finding meters ────────────────────────────────────────────────────────

  // Look at USB once: add meters that appeared, drop ones that left, connect the rest.
  scan() {
    if (this._scanning) return this._scanning;
    this._scanning = this._scan().finally(() => { this._scanning = null; });
    return this._scanning;
  }

  async _scan() {
    if (!this.running) return;
    const ports = (await this.hub.listPorts()).filter((port) => port && this.dwmCore.isDwmPort(port));
    if (!this.running) return;

    let changed = false;
    const seen = new Set();
    for (const port of ports) {
      const key = buildMeterKey(port);
      seen.add(key);
      let record = this.meters.get(key);
      if (!record) {
        record = this._createRecord(key, port);
        this.meters.set(key, record);
        changed = true;
      } else if (record.portPath !== port.path) {
        // Same meter, new path (it re-enumerated): the old connection is dead.
        await this._teardown(record);
        record.portPath = port.path;
        if (record.state !== 'released') record.state = 'available';
        changed = true;
      } else if (record.gone) {
        // Back after being unplugged: a fresh start, whatever it was before.
        record.gone = false;
        if (record.state !== 'released') record.state = 'available';
        changed = true;
      }
    }

    for (const record of [...this.meters.values()]) {
      if (seen.has(record.key) || record.demo) continue;
      if (record.state === 'released') { record.gone = true; continue; } // e.g. in DFU mode mid-update
      await this._teardown(record);
      this.meters.delete(record.key);
      changed = true;
    }

    if (changed) this.emit('meters', this.list());

    await Promise.all([...this.meters.values()]
      .filter((record) => record.state === 'available' && !record.gone)
      .map((record) => this._connect(record)));
  }

  _createRecord(key, port) {
    const pnpTail = String(port.pnpId || '').match(/\\([A-Za-z0-9]+)$/);
    return {
      key,
      portPath: port.path,
      state: 'available',
      demo: false,
      gone: false,
      uid: null,
      name: null,
      serialNumber: port.serialNumber || (pnpTail ? pnpTail[1] : null),
      protocolVersion: null,
      firmware: null,
      commands: [],
      element: { elem: null, etype: null, eval: null },
      elementProfiles: [],
      range: null,
      maxPowerW: null,
      brightness: null,
      averagingS: null,
      reading: null,
      history: [],
      historyEpoch: 0,
      lastError: null,
      failures: 0,
      device: null,
      connection: null,
    };
  }

  // ─── Connecting ────────────────────────────────────────────────────────────

  async _connect(record) {
    if (!this.running || record.device || record.state === 'connecting') return;
    record.state = 'connecting';
    record.lastError = null;
    record.failures = 0;
    this._changed(record);

    const deviceOptions = {
      baudRate: this.opts.baudRate,
      createConnection: (portPath, { baudRate }) => {
        record.connection = new HubConnection(this.hub, this.opts.clientId, portPath, baudRate);
        return record.connection;
      },
    };
    if (this.opts.pacingMs !== undefined) deviceOptions.pacingMs = this.opts.pacingMs;
    if (this.opts.timeoutMs !== undefined) deviceOptions.timeoutMs = this.opts.timeoutMs;
    const device = new this.dwmCore.Device({ path: record.portPath, key: record.key }, deviceOptions);
    device.on('error', (error) => this.log(`Meter ${record.key}: ${error && error.message}`));
    record.device = device;

    try {
      await device.open({ probeTimeoutMs: this.opts.probeTimeoutMs });
    } catch (error) {
      if (record.device !== device) return; // torn down meanwhile
      record.device = null;
      record.connection = null;
      // A meter that is on USB but does not answer the API is left alone, as the
      // desktop window always has; anything else (port busy, vanished) is tried again.
      const silent = /did not respond to the API probe/.test(String(error && error.message));
      record.state = silent ? 'not-configured' : 'available';
      record.lastError = error && error.message ? error.message : String(error);
      this._changed(record);
      return;
    }
    if (record.device !== device || !this.running) {
      try { await device.close(); } catch (_) { /* gone */ }
      return;
    }

    device.on('snapshot', (snapshot) => { if (record.device === device) this._handleSnapshot(record, snapshot); });
    device.on('monitorError', (error) => { if (record.device === device) this._handlePollError(record, error); });
    device.on('disconnect', () => { if (record.device === device) this._handleLost(record); });
    device.on('protocolChange', () => {
      if (record.device !== device) return;
      record.protocolVersion = String(device.protocolVersion);
      this._changed(record);
    });

    record.state = 'connected';
    record.protocolVersion = String(device.protocolVersion);
    this._changed(record);

    device.startMonitoring({ intervalMs: this.rateMs });
    await this._loadFacts(record, device);
  }

  // The reads the desktop window has always made on connecting. Each is allowed to
  // fail on its own (older firmware lacks some).
  async _loadFacts(record, device, { firmware = false } = {}) {
    const step = async (fn) => {
      if (record.device !== device) return;
      try { await fn(); } catch (error) { this.log(`Meter ${record.key}: ${error && error.message}`); }
    };
    await step(async () => {
      const identity = await device.getIdentity();
      if (identity.uid) record.uid = identity.uid;
      if (identity.dname) record.name = identity.dname;
    });
    await step(async () => { const name = await device.getName(); if (name) record.name = name; });
    await step(async () => { record.elementProfiles = await device.getElementProfiles(); });
    await step(async () => { this._applyElement(record, await device.getPowerInfo()); });
    await step(async () => { record.commands = await device.getSupportedCommands(); });
    await step(async () => { record.brightness = this._number(await device.getConfig('bright')); });
    await step(async () => { record.averagingS = this._number(await device.getConfig('avgw')); });
    if (firmware) await step(async () => { record.firmware = await this._readFirmware(device); });
    if (record.device === device) this._changed(record);
  }

  // { raw: the meter's own text, version: 'x.y.z' or null }
  async _readFirmware(device) {
    const { raw, version } = await device.getFirmwareVersion();
    return { raw, version };
  }

  _number(value) {
    const parsed = Number.parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  // Element, rating, type and range as a reply reports them. Returns true if any changed.
  _applyElement(record, info) {
    if (!info) return false;
    const before = record.element;
    const next = {
      elem: info.elem ?? before.elem,
      etype: info.etype ?? before.etype,
      eval: Number.isFinite(info.eval) ? info.eval : before.eval,
    };
    const elementChanged = next.elem !== before.elem || next.etype !== before.etype || next.eval !== before.eval;
    const range = info.range || record.range;
    const rangeChanged = Boolean(range) && (!record.range || range.cfg !== record.range.cfg);
    record.element = next;
    if (range) record.range = { cfg: range.cfg, multiplier: range.multiplier, label: range.label };
    if (Number.isFinite(next.eval) && record.range) record.maxPowerW = next.eval * record.range.multiplier;
    if (elementChanged && before.eval !== null) {
      // Readings taken with another element are not comparable: start the history again.
      record.history = [];
      record.historyEpoch += 1;
    }
    return elementChanged || rangeChanged;
  }

  // ─── Readings ──────────────────────────────────────────────────────────────

  _handleSnapshot(record, snapshot) {
    record.failures = 0;
    const factsChanged = this._applyElement(record, snapshot);
    const reading = { t: snapshot.timestamp };
    for (const field of READING_FIELDS) reading[field] = snapshot[field];
    record.reading = reading;

    const history = record.history;
    history.push(reading);
    const cutoff = reading.t - this.opts.historyKeepMs;
    let drop = 0;
    while (drop < history.length && history[drop].t < cutoff) drop += 1;
    if (history.length - drop > this.opts.historyMaxSamples) drop = history.length - this.opts.historyMaxSamples;
    if (drop > 0) history.splice(0, drop);

    if (factsChanged) this._changed(record);
    this.emit('reading', { key: record.key, reading: { ...reading } });
  }

  _handlePollError(record, error) {
    record.failures += 1;
    record.lastError = error && error.message ? error.message : String(error);
    if (record.failures < this.opts.failuresBeforeReconnect) return;
    // The connection looks dead: rebuild it on the next scan.
    this._teardown(record).then(() => {
      if (!this.meters.has(record.key) || record.state !== 'connected') return;
      record.state = 'available';
      this._changed(record);
    });
  }

  _handleLost(record) {
    record.device = null;
    record.connection = null;
    if (record.state === 'connected' || record.state === 'connecting') record.state = 'available';
    this._changed(record);
  }

  // ─── The hub ───────────────────────────────────────────────────────────────

  _handleHubMessage(channel, payload) {
    if (channel !== 'serial-data' || !payload) return;
    for (const record of this.meters.values()) {
      if (record.connection && record.connection.portPath === payload.portPath) record.connection.deliver(payload.data);
    }
  }

  _handleClientCount(event) {
    if (!event || event.count !== 0) return;
    for (const record of this.meters.values()) {
      if (record.connection && record.connection.portPath === event.portPath) record.connection.lost();
    }
  }

  async _teardown(record) {
    const device = record.device;
    record.device = null;
    record.connection = null;
    if (!device) return;
    try { await device.close(); } catch (_) { /* already gone */ }
  }

  _changed(record) {
    if (this.meters.get(record.key) === record) this.emit('meter', this._view(record));
  }

  // ─── What viewers may ask for ──────────────────────────────────────────────

  _require(key) {
    const record = this.meters.get(key);
    if (!record) throw serviceError('NO_METER', 'No such meter');
    return record;
  }

  _requireDevice(key) {
    const record = this._require(key);
    if (!record.device || record.state !== 'connected') throw serviceError('NOT_CONNECTED', 'The meter is not connected');
    return { record, device: record.device };
  }

  // name: one of elem, eval, etype, range, avgw, bright. element: the element number,
  // needed for eval and etype.
  async setConfig(key, name, value, options = {}) {
    const { record, device } = this._requireDevice(key);
    const configKey = String(name || '').toLowerCase();
    if (!CONFIG_KEYS.includes(configKey)) throw serviceError('BAD_SETTING', `Unknown setting: ${name}`);
    const element = options.element !== undefined ? options.element : record.element.elem;
    const result = await device.setConfig(configKey, value, { element });
    if (record.device !== device) return result.value;

    if (configKey === 'bright') record.brightness = this._number(result.value);
    else if (configKey === 'avgw') record.averagingS = this._number(result.value);
    else {
      try { this._applyElement(record, await device.getPowerInfo()); } catch (_) { /* the next reading carries it */ }
      if (configKey !== 'range' && record.device === device) {
        try { record.elementProfiles = await device.getElementProfiles(); } catch (_) { /* keep what we had */ }
      }
    }
    this._changed(record);
    return result.value;
  }

  async rename(key, name) {
    const { record, device } = this._requireDevice(key);
    record.name = await device.setName(name);
    this._changed(record);
    return record.name;
  }

  async save(key) {
    const { device } = this._requireDevice(key);
    await device.save();
  }

  // The meter reboots; the scan picks it up again when it is back.
  async restart(key) {
    const { device } = this._requireDevice(key);
    await device.reset();
  }

  async identify(key, options) {
    const { device } = this._requireDevice(key);
    await device.identify(options);
  }

  // Read the meter's facts again, firmware version included.
  async refresh(key) {
    const { record, device } = this._requireDevice(key);
    await this._loadFacts(record, device, { firmware: true });
    return this._view(record);
  }

  async readFirmware(key) {
    const { record, device } = this._requireDevice(key);
    record.firmware = await this._readFirmware(device);
    this._changed(record);
    return record.firmware;
  }

  async connect(key) {
    const record = this._require(key);
    if (record.device || record.state === 'connecting' || record.state === 'released') return this._view(record);
    record.state = 'available';
    await this._connect(record);
    return this._view(record);
  }

  async disconnect(key) {
    const record = this._require(key);
    await this._teardown(record);
    record.state = 'disconnected';
    record.reading = null;
    record.history = [];
    record.historyEpoch += 1;
    this._changed(record);
    return this._view(record);
  }

  // Step aside for something that needs the port to itself (a firmware update). The
  // meter stays listed, even while it is off USB, until reclaim().
  async release(key) {
    const record = this._require(key);
    await this._teardown(record);
    record.state = 'released';
    this._changed(record);
    return this._view(record);
  }

  async reclaim(key) {
    const record = this.meters.get(key);
    if (!record || record.state !== 'released') return record ? this._view(record) : null;
    record.state = 'available';
    this._changed(record);
    if (this.running) await this.scan();
    return this.get(key);
  }
}

module.exports = { MeterService, HubConnection, buildMeterKey, DEFAULTS, CONFIG_KEYS };
