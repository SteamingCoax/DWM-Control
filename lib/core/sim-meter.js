'use strict';
// A simulated DWM V2 transport: stands in for dwm-core's SerialManager and listPorts,
// and answers USB API v2 frames the way the meter firmware does. Every frame that
// reaches a "meter" is recorded, so a test can prove what was (and was not) put on the
// wire. It lives under lib/ (not test/) so the packaged app can use it for demo mode.
//
// A SimMeter reads a constant `watts` unless it is given a `signal` ('steady' or
// 'voice'), in which case its readings come from createSignal() below, the same two
// signals as the desktop's demo mode (renderer/modules/demo.js).
const { EventEmitter } = require('node:events');

const COMMANDS = 'pwr.get,pwr.snap,pwr.info,sys.id,sys.fw,sys.nget,sys.nset,sys.cmds,cfg.get,cfg.elem,cfg.elems,cfg.set,sys.dfu,sys.save,sys.rst';

function parseFrame(line) {
  const frame = {};
  for (const token of line.split(' ')) {
    const sep = token.indexOf('=');
    if (sep > 0) frame[token.slice(0, sep)] = token.slice(sep + 1);
  }
  return frame;
}

const STEP_MS = 5;             // internal simulation step
const PEAK_WINDOW_MS = 250;    // PEP window
const DEFAULT_AVG_MS = 1000;   // avg / dev window (avgw = 1.0 s)
const MAX_AVG_MS = 10000;      // avgw upper bound accepted by cfg.set
const SIGNAL_PROFILES = ['steady', 'voice'];

// mulberry32: small, fast, deterministic PRNG returning [0, 1).
function createRng(seed) {
  let a = (Number(seed) >>> 0) || 0x9e3779b9;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A stateful power source. sample(tMs) advances the simulation to tMs (in 5 ms steps)
// and returns { inst, avg, peak, max, min, dev } in watts. 'steady' is a ~50 W carrier;
// 'voice' is an SSB-voice-like envelope of 20-100 W bursts. Time must not run
// backwards; an earlier tMs returns the reading at the last simulated time.
function createSignal(profile, seed) {
  const rng = createRng(seed);
  const isVoice = profile === 'voice';
  let avgWindowMs = DEFAULT_AVG_MS;
  let lastT = null;
  let hist = [];             // [{ t, v }] oldest first, covers max(avg, peak) window
  let runMax = -Infinity;
  let runMin = Infinity;

  // voice state
  let burstOn = false;
  let nextToggle = null;
  let amplitude = 0;
  let env = 0;

  const stepValue = (t) => {
    if (!isVoice) return Math.max(0, 50 + (rng() - 0.5));
    if (nextToggle === null || t - nextToggle > 1000) nextToggle = t; // start or after a long gap
    while (t >= nextToggle) {
      burstOn = !burstOn;
      if (burstOn) {
        amplitude = 20 + rng() * 80;
        nextToggle += 80 + rng() * 220;
      } else {
        nextToggle += 50 + rng() * 350;
      }
    }
    const target = burstOn ? amplitude * (0.85 + 0.15 * rng()) : 0;
    const tau = target > env ? 10 : 30; // ~10 ms attack, ~30 ms decay
    env += (target - env) * (1 - Math.exp(-STEP_MS / tau));
    return Math.max(0, env);
  };

  const keepMs = () => Math.max(avgWindowMs, PEAK_WINDOW_MS);

  const advanceTo = (tMs) => {
    if (lastT === null) lastT = tMs - STEP_MS;
    if (tMs <= lastT) return;
    // Do not simulate more than the retained window after a long gap.
    if (tMs - lastT > keepMs() + STEP_MS) lastT = tMs - keepMs() - STEP_MS;
    for (let t = lastT + STEP_MS; t <= tMs; t += STEP_MS) {
      const v = stepValue(t);
      hist.push({ t, v });
      if (v > runMax) runMax = v;
      if (v < runMin) runMin = v;
      lastT = t;
    }
    const cutoff = lastT - keepMs();
    let drop = 0;
    while (drop < hist.length && hist[drop].t <= cutoff) drop++;
    if (drop) hist = hist.slice(drop);
  };

  return {
    profile: isVoice ? 'voice' : 'steady',
    sample(tMs) {
      advanceTo(Number(tMs) || 0);
      if (!hist.length) return { inst: 0, avg: 0, peak: 0, max: 0, min: 0, dev: 0 };
      const inst = hist[hist.length - 1].v;
      const avgFrom = lastT - avgWindowMs;
      const peakFrom = lastT - PEAK_WINDOW_MS;
      let sum = 0, sumSq = 0, n = 0, peak = 0;
      for (const h of hist) {
        if (h.t > avgFrom) { sum += h.v; sumSq += h.v * h.v; n++; }
        if (h.t > peakFrom && h.v > peak) peak = h.v;
      }
      const avg = n ? sum / n : inst;
      const dev = n ? Math.sqrt(Math.max(0, sumSq / n - avg * avg)) : 0;
      return { inst, avg, peak, max: runMax, min: runMin, dev };
    },
    setAvgWindowMs(ms) {
      const v = Number(ms);
      if (Number.isFinite(v) && v > 0) avgWindowMs = Math.min(MAX_AVG_MS, v);
    },
    _historyLength() { return hist.length; },
  };
}

class SimMeter {
  constructor(options = {}) {
    this.path = options.path || '/dev/ttyACM0';
    this.uid = options.uid || '1A2B3C4D5E6F7A8B9C0D1E2F';
    this.name = options.name || 'bench_meter';
    this.fw = options.fw || 'FW:_2.6.8_-_Ranger';
    this.watts = options.watts ?? 12.5;
    // 'steady' or 'voice': readings come from a moving signal instead of `watts`.
    this.signal = options.signal ? createSignal(options.signal, options.seed) : null;
    this.now = options.now || Date.now;
    this.cfg = { bright: '7', elem: '1', range: '1', avgw: '1.000000' };
    this.replyDelayMs = options.replyDelayMs ?? 2;
    this.silent = false;      // true = swallow frames (a hung meter)
    this.present = true;      // false = unplugged
    this.frames = [];         // every frame received, parsed
    this.raw = [];            // every line received, as text
  }

  portInfo() {
    return {
      path: this.path, manufacturer: 'STMicroelectronics', serialNumber: this.uid.slice(0, 12),
      pnpId: `usb-STMicroelectronics_DWM_V2_ComPort_${this.uid.slice(0, 12)}-if00`,
      vendorId: '0483', productId: 'a59c',
    };
  }

  // Returns the reply line (without terminator), or null for no reply.
  handle(line) {
    this.raw.push(line);
    const f = parseFrame(line);
    this.frames.push(f);
    if (this.silent) return null;
    if (!line.startsWith('proto=')) return null;

    const req = f.req !== undefined ? ` req=${f.req}` : '';
    const ok = (payload = '') => `proto=2 type=resp status=ok cmd=${f.cmd}${req}${payload ? ' ' + payload : ''}`;
    const fail = (code, msg) => `proto=2 type=err status=error cmd=${f.cmd}${req} code=${code} msg=${msg}`;
    const tail = `elem=${this.cfg.elem} etype=30ua eval=100.000 range=${['1x', '2x', '4x'][Number(this.cfg.range)] || '2x'}`;
    const w = this.watts;
    // inst, avg, peak, max, min, dev in watts.
    const s = this.signal
      ? this.signal.sample(this.now())
      : { inst: w, avg: w * 0.98, peak: w * 1.2, max: w * 1.3, min: w * 0.5, dev: 0.04321 };
    const fx = (n) => (Number.isFinite(n) ? n : 0).toFixed(6);

    switch (f.cmd) {
      case 'pwr.snap':
        return ok(`d=${fx(s.inst)},${fx(s.avg)},${fx(s.peak)},${fx(s.max)},${fx(s.min)},${fx(s.dev)},3299.00,5.0 ${tail}`);
      case 'pwr.info': return ok(tail);
      case 'pwr.get': return ok(`met=${f.met} value=${fx(this.signal ? (s[f.met] ?? s.inst) : w)} ${tail}`);
      case 'sys.id': return ok(`uid=${this.uid} dname=${this.name}`);
      case 'sys.fw': return ok(`fver=${this.fw}`);
      case 'sys.nget': return ok(`dname=${this.name}`);
      case 'sys.nset':
        if (!f.name) return fail('ERR_MISSING_KEY', 'missing_name');
        this.name = f.name;
        return ok(`dname=${this.name}`);
      case 'sys.cmds': return ok(`cmds=${COMMANDS}`);
      case 'cfg.get':
        if (!(f.key in this.cfg)) return fail('ERR_BAD_ENUM', 'unknown_setting_key');
        return ok(`key=${f.key} val=${this.cfg[f.key]}`);
      case 'cfg.set':
        if (!(f.key in this.cfg)) return fail('ERR_BAD_ENUM', 'unknown_setting_key');
        this.cfg[f.key] = f.val;
        if (f.key === 'avgw' && this.signal) this.signal.setAvgWindowMs(Number(f.val) * 1000);
        return ok(`key=${f.key} val=${f.val}`);
      case 'cfg.elems':
        return ok([1, 2, 3, 4, 5, 6, 7, 8].map((n) => `e${n}v=100.000 e${n}t=30ua`).join(' '));
      case 'cfg.elem': return ok(`elem=${f.elem} eval=100.000000 etype=30ua`);
      case 'sys.save': return ok();
      case 'sys.rst': return ok();
      case 'sys.dfu': return ok();
      default: return fail('ERR_UNKNOWN_CMD', 'unknown_command');
    }
  }

  commands() {
    return this.frames.map((f) => f.cmd).filter(Boolean);
  }
}

// Stands in for dwm-core's SerialManager.
class SimSerialManager extends EventEmitter {
  constructor(meters = []) {
    super();
    this.meters = new Map(meters.map((m) => [m.path, m]));
    this.openPorts = new Set();
    this.openCount = new Map();   // path -> number of times opened
    this.closeCount = new Map();
    this.partial = new Map();
  }

  addMeter(meter) { this.meters.set(meter.path, meter); }

  listPorts() {
    return [...this.meters.values()].filter((m) => m.present).map((m) => m.portInfo());
  }

  async open(portPath) {
    await this.close(portPath);
    const meter = this.meters.get(portPath);
    if (!meter || !meter.present) throw new Error(`Failed to open ${portPath}: No such file or directory`);
    this.openPorts.add(portPath);
    this.openCount.set(portPath, (this.openCount.get(portPath) || 0) + 1);
    this.partial.set(portPath, '');
  }

  isOpen(portPath) { return this.openPorts.has(portPath); }
  list() { return [...this.openPorts]; }

  async write(portPath, data) {
    if (!this.openPorts.has(portPath)) throw new Error('Serial port not open');
    const meter = this.meters.get(portPath);
    let buffer = (this.partial.get(portPath) || '') + String(data);
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      const reply = meter.handle(line);
      if (reply !== null) {
        setTimeout(() => {
          if (this.openPorts.has(portPath)) this.emit('data', { portPath, data: `${reply}\r\n` });
        }, meter.replyDelayMs);
      }
    }
    this.partial.set(portPath, buffer);
  }

  async close(portPath) {
    const paths = portPath ? [portPath] : [...this.openPorts];
    for (const p of paths) {
      if (!this.openPorts.delete(p)) continue;
      this.closeCount.set(p, (this.closeCount.get(p) || 0) + 1);
      this.emit('close', { portPath: p });
    }
  }

  // The meter was unplugged or rebooted: the OS closes the port.
  unplug(portPath) {
    const meter = this.meters.get(portPath);
    if (meter) meter.present = false;
    if (this.openPorts.delete(portPath)) this.emit('close', { portPath });
  }

  replug(portPath) {
    const meter = this.meters.get(portPath);
    if (meter) meter.present = true;
  }

  // Unsolicited text from the meter.
  inject(portPath, text) {
    this.emit('data', { portPath, data: text });
  }
}

module.exports = { SimMeter, SimSerialManager, parseFrame, createSignal, createRng, SIGNAL_PROFILES };
