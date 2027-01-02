'use strict';
// What another Meter Host sends is data from another computer. Before any of it reaches
// this computer's window it passes through here: every value is rebuilt from the fields
// this app knows, with the type it expects and a bound on its size. Anything else is
// dropped. Nothing is copied through as it came.
//
// A Meter of another Meter Host is named by both: "host:<key pin>|<the Meter's key there>".
// This computer's own Meters keep their plain keys, which never start with "host:".

const { isKeyPin } = require('../host-client/pairing-code');

const LIMITS = {
  // Together these bound what one Meter Host can make this computer hold in memory.
  meters: 32,               // per Meter Host
  history: 30000,           // readings kept per Meter: five minutes at the fastest rate
  historyKeepMs: 5 * 60 * 1000,
  keyLength: 160,
  text: 64,
  error: 300,
  commands: 128,
  profiles: 8,
  siteEntries: 96,          // the Sites a Meter Host keeps, and the removals it remembers
  siteAheadMs: 24 * 60 * 60 * 1000,
  port: 256,                // a port's name on its own computer
  raw: 4096,                // one piece of a Meter's answer to a raw command
  rawCommand: 512,          // one raw command typed here
  dfuDevices: 8,
  filePath: 1024,
  progress: 200,            // one line of an upload's progress
};

const STATES = ['available', 'connecting', 'connected', 'not-configured', 'disconnected', 'released'];
const POWER_FIELDS = ['inst', 'avg', 'peak', 'max', 'min', 'dev'];
const SWITCHES = ['meterSettings', 'meterRestart', 'firmware', 'files', 'rawCommands', 'sites'];
const KEY_RE = /^[\x21-\x7e]+$/; // printable ASCII, no spaces
const PREFIX = 'host:';

const { cleanSite, cleanRemoval } = require('./shared-sites');
const { cleanSchematic, cleanVersions } = require('./site-schematics');

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
const integer = (value, min, max) => (Number.isInteger(value) && value >= min && value <= max ? value : null);

// One line of text, or null.
function text(value, max = LIMITS.text) {
  if (typeof value !== 'string') return null;
  // Also what turns the direction of writing around, which can make a name read as something else.
  const cleaned = value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim();
  return cleaned ? cleaned.slice(0, max) : null;
}

// ─── Keys ────────────────────────────────────────────────────────────────────

function meterKey(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.keyLength && KEY_RE.test(value) ? value : null;
}

function qualify(hostId, key) {
  return `${PREFIX}${hostId}|${key}`;
}

// { hostId, key } for a key made by qualify(), or null for anything else.
function split(qualified) {
  if (typeof qualified !== 'string' || !qualified.startsWith(PREFIX)) return null;
  const bar = qualified.indexOf('|');
  if (bar === -1) return null;
  const hostId = qualified.slice(PREFIX.length, bar);
  const key = meterKey(qualified.slice(bar + 1));
  return isKeyPin(hostId) && key ? { hostId, key } : null;
}

// ─── Readings ────────────────────────────────────────────────────────────────

function reading(value) {
  if (!isObject(value)) return null;
  const t = finite(value.t);
  if (t === null || t < 0) return null;
  const out = { t };
  for (const field of POWER_FIELDS) {
    const watts = finite(value[field]);
    if (watts === null) return null;
    out[field] = watts;
  }
  out.pvolt = finite(value.pvolt);
  out.svolt = finite(value.svolt);
  return out;
}

// Oldest first, in order of time, and no more than this app keeps.
function history(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  let last = -Infinity;
  for (const entry of value.length > LIMITS.history ? value.slice(-LIMITS.history) : value) {
    const one = reading(entry);
    if (!one || one.t < last) continue;
    last = one.t;
    out.push(one);
  }
  return out;
}

// ─── A Meter ─────────────────────────────────────────────────────────────────

function element(value) {
  if (!isObject(value)) return null;
  const elem = integer(value.elem, 1, 8);
  if (elem === null) return null;
  const etype = typeof value.etype === 'string' && /^[A-Za-z0-9]{1,16}$/.test(value.etype) ? value.etype : null;
  return { elem, etype, eval: finite(value.eval) };
}

function range(value) {
  if (!isObject(value)) return null;
  const cfg = integer(value.cfg, 0, 2);
  if (cfg === null) return null;
  return { cfg, multiplier: [1, 2, 4][cfg], label: ['1x', '2x', '4x'][cfg] };
}

function firmware(value) {
  if (!isObject(value)) return null;
  const raw = text(value.raw, 48);
  if (!raw) return null;
  const version = Array.isArray(value.version) ? value.version.slice(0, 4).map((part) => integer(part, 0, 65535)).filter((part) => part !== null) : [];
  return { raw, version };
}

// A Meter as another Meter Host describes it, under this computer's name for it. Null
// when it has no usable key.
function meter(hostId, value) {
  if (!isObject(value)) return null;
  const key = meterKey(value.key);
  if (!key) return null;
  const profiles = Array.isArray(value.elementProfiles) ? value.elementProfiles.slice(0, LIMITS.profiles).map(element).filter(Boolean) : [];
  const commands = Array.isArray(value.commands)
    ? value.commands.slice(0, LIMITS.commands).filter((command) => typeof command === 'string' && /^[a-z0-9._]{1,32}$/.test(command))
    : [];
  return {
    key: qualify(hostId, key),
    host: hostId,
    hostKey: key,
    portPath: null, // a port on another computer means nothing here
    hostPort: port(value.portPath), // said back to that Meter Host only, for a raw command
    state: STATES.includes(value.state) ? value.state : 'available',
    demo: value.demo === true,
    uid: text(value.uid),
    name: text(value.name),
    serialNumber: text(value.serialNumber),
    protocolVersion: value.protocolVersion === '1' ? '1' : value.protocolVersion === '2' ? '2' : null,
    firmware: firmware(value.firmware),
    commands,
    element: element(value.element) || { elem: null, etype: null, eval: null },
    elementProfiles: profiles,
    range: range(value.range),
    maxPowerW: finite(value.maxPowerW),
    brightness: integer(value.brightness, 0, 100),
    averagingS: finite(value.averagingS),
    reading: reading(value.reading),
    historyEpoch: integer(value.historyEpoch, 0, Number.MAX_SAFE_INTEGER) || 0,
    lastError: text(value.lastError, LIMITS.error),
  };
}

function meters(hostId, value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const entry of value) {
    if (out.length >= LIMITS.meters) break;
    const one = meter(hostId, entry);
    if (!one || seen.has(one.key)) continue;
    seen.add(one.key);
    out.push(one);
  }
  return out;
}

// ─── Everything else the other Meter Host says ───────────────────────────────

// The Remote-control switches, as booleans. A switch it does not mention is off.
// The Sites a Meter Host says it keeps (docs/phone-api.md "Sites"), each checked by the
// code that checks what a phone sends. One dated far ahead of this computer's clock is
// left out: it could not be changed here afterwards. How far its count of changes may
// run ahead is judged against what is kept (lib/core/site-exchange.js).
function sites(value, now = Date.now()) {
  const out = [];
  const seen = new Set();
  for (const entry of (Array.isArray(value) ? value : []).slice(0, LIMITS.siteEntries)) {
    const kept = entry && entry.removed === true ? cleanRemoval(entry) : cleanSite(entry);
    if (!kept || seen.has(kept.id)) continue;
    if (kept.at > now + LIMITS.siteAheadMs) continue;
    seen.add(kept.id);
    out.push(kept);
  }
  return out;
}

// The schematic of a Site as a Meter Host gives it, and its list of which it keeps
// (lib/core/site-schematics.js): checked by the code that checks what is sent to one.
// One dated far ahead of this computer's clock is left out, like a Site.
function schematic(value, now = Date.now()) {
  const kept = cleanSchematic(value);
  return kept && kept.at <= now + LIMITS.siteAheadMs ? kept : null;
}

function schematicVersions(value, now = Date.now()) {
  return cleanVersions(value).filter((entry) => entry.at <= now + LIMITS.siteAheadMs);
}

function permissions(value) {
  const out = {};
  for (const name of SWITCHES) out[name] = isObject(value) && value[name] === true;
  return out;
}

function rate(value) {
  const ms = finite(value);
  return ms !== null && ms >= 1 && ms <= 60000 ? ms : null;
}

// The answer to meters-subscribe: { enabled, rateMs, meters, history }, history by this
// computer's keys and only for the Meters listed.
function snapshot(hostId, value) {
  const src = isObject(value) ? value : {};
  const list = meters(hostId, src.meters);
  const kept = {};
  for (const one of list) {
    const theirs = isObject(src.history) && Object.prototype.hasOwnProperty.call(src.history, one.hostKey) ? src.history[one.hostKey] : [];
    kept[one.key] = history(theirs);
  }
  return { enabled: src.enabled !== false, rateMs: rate(src.rateMs), meters: list, history: kept };
}

// One meters-event, or null for one this app does not know or cannot use.
function event(hostId, value) {
  if (!isObject(value)) return null;
  switch (value.type) {
    case 'meters': return { type: 'meters', meters: meters(hostId, value.meters) };
    case 'meter': {
      const one = meter(hostId, value.meter);
      return one ? { type: 'meter', meter: one } : null;
    }
    case 'reading': {
      const key = meterKey(value.key);
      const one = reading(value.reading);
      return key && one ? { type: 'reading', key: qualify(hostId, key), reading: one } : null;
    }
    case 'rate': {
      const rateMs = rate(value.rateMs);
      return rateMs === null ? null : { type: 'rate', rateMs };
    }
    case 'enabled': return { type: 'enabled', enabled: value.enabled === true };
    default: return null;
  }
}

// What an action on a Meter came to.
// The port a Meter is on at its own Meter Host. It is never opened here: it is only said
// back to the Meter Host that gave it.
function port(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.port && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
}

// What a Meter answered to a raw command, as its Meter Host passes it on: text with its
// line ends, and nothing else that is not printable.
function rawText(value) {
  if (typeof value !== 'string') return '';
  return value.slice(0, LIMITS.raw).replace(/[^\t\n\r\u0020-\u007e\u00a0-\ud7ff\ue000-\ufffd]/g, '').replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '');
}

// The Meters in update mode a Meter Host found. Only what is shown and what picks one.
function dfuDevices(value) {
  const src = isObject(value) ? value : {};
  const out = { success: src.success === true, devices: [] };
  if (!out.success) out.error = text(src.error, LIMITS.error) || 'The Meter Host found no meter in update mode.';
  if (src.notAllowed === true) out.notAllowed = true;
  if (out.success && Array.isArray(src.devices)) {
    out.devices = src.devices.slice(0, 64).filter(isObject).slice(0, LIMITS.dfuDevices).map((device) => ({
      serial: typeof device.serial === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(device.serial) ? device.serial : '',
      name: text(device.name || device.description),
    }));
  }
  return out;
}

// Where a Meter Host put the firmware it downloaded: a path on that computer, kept by the
// link and handed back to it for the upload. The window is told only that it is there.
function downloaded(value) {
  const src = isObject(value) ? value : {};
  const file = typeof src.filePath === 'string' && src.filePath.length >= 1 && src.filePath.length <= LIMITS.filePath && !/[\u0000-\u001f\u007f]/.test(src.filePath) ? src.filePath : null;
  return { file, version: text(src.version, 32) };
}

// How an upload ended there.
function uploaded(value) {
  const src = isObject(value) ? value : {};
  const out = { success: src.success === true };
  if (!out.success) out.error = text(src.error, LIMITS.error) || 'The Meter Host could not upload the firmware.';
  if (src.notAllowed === true) out.notAllowed = true;
  return out;
}

function result(hostId, value) {
  const src = isObject(value) ? value : {};
  const out = { success: src.success === true };
  if (!out.success) out.error = text(src.error, LIMITS.error) || 'The Meter Host could not do that.';
  if (typeof src.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(src.code)) out.code = src.code;
  if (src.notAllowed === true) out.notAllowed = true;
  if (typeof src.value === 'number' && Number.isFinite(src.value)) out.value = src.value;
  else if (typeof src.value === 'string') out.value = text(src.value, 32);
  if (typeof src.name === 'string') out.name = text(src.name);
  const one = meter(hostId, src.meter);
  if (one) out.meter = one;
  return out;
}

module.exports = { LIMITS, STATES, SWITCHES, text, meterKey, qualify, split, reading, history, meter, meters, permissions, rate, snapshot, event, result, sites, schematic, schematicVersions, port, rawText, dfuDevices, downloaded, uploaded };
