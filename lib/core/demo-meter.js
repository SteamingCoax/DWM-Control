'use strict';
// A pretend DWM V2 for demo mode on the Meter Host: answers the v2 command set the way
// a meter does, with readings from one of the demo signals. The host's poller
// (meter-service.js) talks to it through DemoConnection exactly as it talks to a real
// meter through the serial hub, so every viewer sees the same demo meters.
//
// The desktop window's own demo mode (renderer/modules/demo.js) is the older copy of
// this model; test/demo-meter.spec.js holds the two to the same answers.

const { EventEmitter } = require('events');
const { createSignal, parseFrame } = require('./sim-meter');

const DEMO_FW = '2.6.0-demo';
const DEMO_LATENCY_MS = 5;
const ELEMENT_TYPES = ['30ua', '100ua'];
const POWER_METRICS = ['inst', 'avg', 'peak', 'max', 'min', 'dev'];
const ALL_METRICS = [...POWER_METRICS, 'pvolt', 'svolt'];
const DEMO_COMMANDS = [
  'pwr.get', 'pwr.snap', 'pwr.info', 'sys.id', 'sys.fw', 'sys.nget', 'sys.nset', 'sys.cmds',
  'cfg.get', 'cfg.elem', 'cfg.elems', 'cfg.set', 'sys.dfu', 'sys.save', 'sys.rst',
];
const RANGE_MULTIPLIERS = [1, 2, 4];

// The two demo meters. Keys and uids match the desktop window's demo mode, so a
// card's saved layout carries over.
const DEMO_METERS = [
  { key: 'demo:steady', profile: 'steady', portPath: 'demo://steady', name: 'Demo_Steady', uid: 'DEMO00000000000000STEADY', salt: 0x51ead1 },
  { key: 'demo:voice', profile: 'voice', portPath: 'demo://voice', name: 'Demo_Voice', uid: 'DEMO000000000000000VOICE', salt: 0x701ce2 },
];

class ApiError extends Error {
  constructor(code, msg) {
    super(`${code} ${msg}`);
    this.code = code;
    this.msg = msg;
  }
}

const fmtW = (n) => (Number.isFinite(n) ? n : 0).toFixed(6);

function parseIntStrict(value) {
  const s = String(value ?? '').trim();
  return /^-?\d+$/.test(s) ? Number.parseInt(s, 10) : NaN;
}

function requireElem(fields, required) {
  if (fields.elem === undefined || fields.elem === null || fields.elem === '') {
    if (required) throw new ApiError('ERR_MISSING_KEY', 'elem');
    return null;
  }
  const elem = parseIntStrict(fields.elem);
  if (!Number.isFinite(elem)) throw new ApiError('ERR_BAD_VALUE', 'elem');
  if (elem < 1 || elem > 8) throw new ApiError('ERR_VALUE_RANGE', 'elem');
  return elem;
}

class DemoMeter {
  // options: { profile: 'steady' | 'voice', uid, name, seed, now }
  constructor(options = {}) {
    this.profile = options.profile === 'voice' ? 'voice' : 'steady';
    this.uid = options.uid || 'DEMO0000000000000000DEMO';
    this.name = options.name || 'Demo';
    this.fw = DEMO_FW;
    this.now = options.now || Date.now;
    this.cfg = {
      elem: 1,
      range: 0,
      bright: 7,
      avgw: 1,
      elems: Array.from({ length: 8 }, () => ({ eval: 100, etype: '30ua' })),
    };
    this.signal = createSignal(this.profile, options.seed);
  }

  // The reply's fields for one command. Throws ApiError for bad input.
  respond(cmd, f = {}) {
    const cfg = this.cfg;
    const active = () => cfg.elems[cfg.elem - 1];
    const multiplier = () => RANGE_MULTIPLIERS[cfg.range] || 1;
    const info = () => ({
      elem: String(cfg.elem),
      etype: active().etype,
      eval: active().eval.toFixed(3),
      range: `${multiplier()}x`,
    });
    const readings = () => {
      const s = this.signal.sample(this.now());
      const full = active().eval * multiplier();
      const pvolt = full > 0 ? Math.sqrt(Math.min(1, s.inst / full)) * 3300 : 0;
      return { ...s, pvolt, svolt: 5.0 };
    };

    switch (cmd) {
      case 'pwr.snap': {
        const r = readings();
        const d = [...POWER_METRICS.map((m) => fmtW(r[m])), r.pvolt.toFixed(2), r.svolt.toFixed(1)].join(',');
        return { d, ...info() };
      }
      case 'pwr.get': {
        if (!f.met) throw new ApiError('ERR_MISSING_KEY', 'met');
        const met = String(f.met).toLowerCase();
        if (!ALL_METRICS.includes(met)) throw new ApiError('ERR_UNKNOWN_METRIC', met);
        const r = readings();
        const value = met === 'pvolt' ? r.pvolt.toFixed(2) : met === 'svolt' ? r.svolt.toFixed(1) : fmtW(r[met]);
        return { met, value, ...info() };
      }
      case 'pwr.info': return info();
      case 'cfg.elems': {
        const payload = {};
        cfg.elems.forEach((e, i) => {
          payload[`e${i + 1}v`] = e.eval.toFixed(3);
          payload[`e${i + 1}t`] = e.etype;
        });
        return payload;
      }
      case 'cfg.elem': {
        const elem = requireElem(f, false) || cfg.elem;
        const e = cfg.elems[elem - 1];
        return { elem: String(elem), eval: e.eval.toFixed(6), etype: e.etype };
      }
      case 'cfg.get': {
        if (!f.key) throw new ApiError('ERR_MISSING_KEY', 'key');
        const key = String(f.key);
        switch (key) {
          case 'bright': return { key, val: String(cfg.bright) };
          case 'elem': return { key, val: String(cfg.elem) };
          case 'range': return { key, val: String(cfg.range) };
          case 'avgw': return { key, val: cfg.avgw.toFixed(3) };
          case 'eval':
          case 'etype': {
            const elem = requireElem(f, false);
            const e = cfg.elems[(elem || cfg.elem) - 1];
            const val = key === 'eval' ? e.eval.toFixed(6) : e.etype;
            return elem ? { key, elem: String(elem), val } : { key, val };
          }
          default: throw new ApiError('ERR_BAD_ENUM', 'unknown_setting_key');
        }
      }
      case 'cfg.set': {
        if (!f.key) throw new ApiError('ERR_MISSING_KEY', 'key');
        if (f.val === undefined || f.val === null || f.val === '') throw new ApiError('ERR_MISSING_KEY', 'val');
        const key = String(f.key);
        const raw = String(f.val).trim();
        switch (key) {
          case 'bright': {
            const v = parseIntStrict(raw);
            if (!Number.isFinite(v)) throw new ApiError('ERR_BAD_VALUE', key);
            if (v < 0 || v > 10) throw new ApiError('ERR_VALUE_RANGE', key);
            cfg.bright = v;
            return { key, val: String(v) };
          }
          case 'elem': {
            const v = parseIntStrict(raw);
            if (!Number.isFinite(v)) throw new ApiError('ERR_BAD_VALUE', key);
            if (v < 1 || v > 8) throw new ApiError('ERR_VALUE_RANGE', key);
            cfg.elem = v;
            return { key, val: String(v) };
          }
          case 'range': {
            const v = parseIntStrict(raw);
            if (!Number.isFinite(v)) throw new ApiError('ERR_BAD_VALUE', key);
            if (v < 0 || v > 2) throw new ApiError('ERR_VALUE_RANGE', key);
            cfg.range = v;
            return { key, val: String(v) };
          }
          case 'avgw': {
            const v = Number.parseFloat(raw);
            if (!Number.isFinite(v)) throw new ApiError('ERR_BAD_VALUE', key);
            if (v < 0.5 || v > 10) throw new ApiError('ERR_VALUE_RANGE', key);
            cfg.avgw = v;
            this.signal.setAvgWindowMs(v * 1000);
            return { key, val: v.toFixed(3) };
          }
          case 'eval': {
            const elem = requireElem(f, true);
            const v = Number.parseFloat(raw);
            if (!Number.isFinite(v)) throw new ApiError('ERR_BAD_VALUE', key);
            if (v <= 0) throw new ApiError('ERR_VALUE_RANGE', key);
            cfg.elems[elem - 1].eval = v;
            return { key, elem: String(elem), val: v.toFixed(6) };
          }
          case 'etype': {
            const elem = requireElem(f, true);
            const v = raw.toLowerCase();
            if (!ELEMENT_TYPES.includes(v)) throw new ApiError('ERR_BAD_ENUM', key);
            cfg.elems[elem - 1].etype = v;
            return { key, elem: String(elem), val: v };
          }
          default: throw new ApiError('ERR_BAD_ENUM', 'unknown_setting_key');
        }
      }
      case 'sys.id': return { uid: this.uid, dname: this.name };
      case 'sys.fw': return { fver: `FW:_${this.fw}_-_COMMS` };
      case 'sys.nget': return { dname: this.name };
      case 'sys.nset': {
        if (f.name === undefined || f.name === null || f.name === '') throw new ApiError('ERR_MISSING_KEY', 'name');
        const name = String(f.name);
        if (!/^[A-Za-z0-9_]{1,20}$/.test(name)) throw new ApiError('ERR_SETTING_REJECTED', 'invalid_name');
        this.name = name;
        return { dname: name };
      }
      case 'sys.cmds': return { cmds: DEMO_COMMANDS.join(',') };
      case 'sys.save':
      case 'sys.rst':
      case 'sys.dfu':
        return {};
      default:
        throw new ApiError('ERR_UNKNOWN_CMD', 'unknown_command');
    }
  }

  // One frame in, one reply line out (no terminator); null for text that is not a frame.
  handle(line) {
    if (typeof line !== 'string' || !line.startsWith('proto=')) return null;
    const f = parseFrame(line);
    if (!f.cmd) return null;
    const req = f.req !== undefined ? ` req=${f.req}` : '';
    try {
      const payload = this.respond(f.cmd, f);
      const tokens = Object.entries(payload).map(([k, v]) => `${k}=${String(v).replace(/ /g, '_')}`);
      return `proto=2 type=resp status=ok cmd=${f.cmd}${req}${tokens.length ? ' ' + tokens.join(' ') : ''}`;
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      return `proto=2 type=err status=error cmd=${f.cmd}${req} code=${error.code} msg=${error.msg}`;
    }
  }
}

// What dwm-core's Device needs from a connection, answered by a DemoMeter.
class DemoConnection extends EventEmitter {
  constructor(meter, portPath, latencyMs = DEMO_LATENCY_MS) {
    super();
    this.meter = meter;
    this.portPath = portPath;
    this.latencyMs = latencyMs;
    this.isOpen = false;
    this.closed = false;
    this.wasLost = false;
    this._partial = '';
  }

  async open() {
    if (this.closed) throw new Error('Serial port closed');
    this.isOpen = true;
  }

  async write(text) {
    if (!this.isOpen) throw new Error('Serial port not open');
    let buffer = this._partial + String(text);
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      const reply = this.meter.handle(line);
      if (reply !== null) {
        setTimeout(() => { if (this.isOpen) this.emit('data', `${reply}\r\n`); }, this.latencyMs);
      }
    }
    this._partial = buffer;
  }

  async close() {
    this.closed = true;
    this.isOpen = false;
  }
}

module.exports = { DemoMeter, DemoConnection, DEMO_METERS, DEMO_COMMANDS };
