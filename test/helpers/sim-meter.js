'use strict';
// A simulated DWM V2 transport for tests: stands in for dwm-core's SerialManager and
// listPorts, and answers USB API v2 frames the way the meter firmware does. Every
// frame that reaches a "meter" is recorded, so a test can prove what was (and was
// not) put on the wire.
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

class SimMeter {
  constructor(options = {}) {
    this.path = options.path || '/dev/ttyACM0';
    this.uid = options.uid || '1A2B3C4D5E6F7A8B9C0D1E2F';
    this.name = options.name || 'bench_meter';
    this.fw = options.fw || 'FW:_2.6.8_-_Ranger';
    this.watts = options.watts ?? 12.5;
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

    switch (f.cmd) {
      case 'pwr.snap':
        return ok(`d=${w.toFixed(6)},${(w * 0.98).toFixed(6)},${(w * 1.2).toFixed(6)},${(w * 1.3).toFixed(6)},${(w * 0.5).toFixed(6)},0.043210,3299.00,5.0 ${tail}`);
      case 'pwr.info': return ok(tail);
      case 'pwr.get': return ok(`met=${f.met} value=${w.toFixed(6)} ${tail}`);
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

// A dwm-core-shaped object backed by simulated meters, enough for AppCore.
function makeSimDwmCore(meters, real = require('dwm-core')) {
  const serialManager = new SimSerialManager(meters);
  const dfu = { devices: [], uploads: [] };
  class SimFirmwareUpdater {
    async upload(hexPath, options = {}) {
      dfu.uploads.push({ hexPath, serial: options.serial });
      for (const pct of [10, 55, 100]) if (options.log) options.log(`Download\t[=====] ${pct}%`);
      return { success: true, output: 'File downloaded successfully', size: 1024 };
    }
  }
  return {
    serialManager,
    dfu,
    core: {
      ...real,
      SerialManager: function SimManagerFactory() { return serialManager; },
      listPorts: async () => serialManager.listPorts(),
      listDfuDevices: async () => ({ success: true, devices: dfu.devices, output: '' }),
      FirmwareUpdater: SimFirmwareUpdater,
      checkWinUsbDriver: async () => ({ installed: true }),
    },
  };
}

module.exports = { SimMeter, SimSerialManager, makeSimDwmCore, parseFrame };
