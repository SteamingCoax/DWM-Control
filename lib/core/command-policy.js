// Classifies what a remote connection is asking a meter to do, so the host can
// allow or refuse it by category. Pure (no Electron, no I/O).
//
// A meter is controlled by writing USB API frames to its serial port, so the only
// place a "view only" promise can be kept is here, on the bytes about to be written:
// every line is parsed as a frame and mapped to a category. Anything that is not a
// single well-formed frame with a known command is treated as a raw command.

const { createPermissionSet } = require('../remote-access/permissions');

// Categories a host can grant to remote connections. Reading is always allowed
// while network access is on.
const PERMISSION_KEYS = ['meterSettings', 'meterRestart', 'firmware', 'files', 'sites', 'rawCommands'];

const PERMISSION_LABELS = {
  meterSettings: 'changing meter settings',
  meterRestart: 'restarting a meter',
  firmware: 'updating firmware',
  files: 'saving workspaces and logs',
  sites: 'changing the sites kept for phones',
  rawCommands: 'sending raw commands',
};

const PERMISSIONS = createPermissionSet({ keys: PERMISSION_KEYS, labels: PERMISSION_LABELS });

// USB API commands (v1 and v2 share names; `pwr.all` / `pwr.reset` are the additive
// v3 commands the DWM-8 speaks).
const COMMAND_CATEGORY = {
  'pwr.get': 'read',
  'pwr.snap': 'read',
  'pwr.info': 'read',
  'pwr.all': 'read',
  'sys.id': 'read',
  'sys.fw': 'read',
  'sys.nget': 'read',
  'sys.cmds': 'read',
  'cfg.get': 'read',
  'cfg.elem': 'read',
  'cfg.elems': 'read',
  'cfg.set': 'meterSettings',
  'sys.nset': 'meterSettings',
  'sys.save': 'meterSettings',
  'pwr.reset': 'meterSettings',
  'sys.rst': 'meterRestart',
  'sys.dfu': 'firmware',
};

const MAX_FRAME_LENGTH = 384; // USB API limit, including the CRLF

// One frame: `key=value` tokens separated by single spaces, printable ASCII only.
const TOKEN_RE = /^[a-z][a-z0-9_]*=[\x21-\x7e]*$/;

const normalizePermissions = PERMISSIONS.normalize;
const effectivePermissions = PERMISSIONS.effective;
const isAllowed = PERMISSIONS.isAllowed;

// Category for one line (without its terminator).
function classifyLine(line) {
  if (typeof line !== 'string' || line.length === 0) return 'rawCommands';
  if (line.length + 2 > MAX_FRAME_LENGTH) return 'rawCommands';

  const tokens = line.split(' ');
  const seen = new Map();
  for (const token of tokens) {
    if (!TOKEN_RE.test(token)) return 'rawCommands';
    const sep = token.indexOf('=');
    const key = token.slice(0, sep);
    if (seen.has(key)) return 'rawCommands'; // duplicate keys: which one the meter honours is firmware-defined
    seen.set(key, token.slice(sep + 1));
  }

  // The envelope must lead, exactly as the app builds it.
  if (tokens.length < 3) return 'rawCommands';
  if (!/^proto=[12]$/.test(tokens[0])) return 'rawCommands';
  if (tokens[1] !== 'type=cmd') return 'rawCommands';
  if (!tokens[2].startsWith('cmd=')) return 'rawCommands';

  const category = COMMAND_CATEGORY[seen.get('cmd')];
  return category || 'rawCommands';
}

// Categories needed to write `data` to a meter. Data must be whole lines; a trailing
// partial line (or any stray control character) makes the write a raw command.
function classifyWrite(data) {
  const categories = new Set();
  if (typeof data !== 'string' || data.length === 0) return categories;

  const parts = data.split('\n');
  const tail = parts.pop();
  if (tail !== '') categories.add('rawCommands');

  for (const part of parts) {
    const line = part.endsWith('\r') ? part.slice(0, -1) : part;
    categories.add(classifyLine(line));
  }
  return categories;
}

const firstRefused = PERMISSIONS.firstRefused;
const refusalMessage = PERMISSIONS.refusalMessage;

module.exports = {
  PERMISSIONS,
  PERMISSION_KEYS,
  PERMISSION_LABELS,
  COMMAND_CATEGORY,
  MAX_FRAME_LENGTH,
  normalizePermissions,
  effectivePermissions,
  isAllowed,
  classifyLine,
  classifyWrite,
  firstRefused,
  refusalMessage,
};
