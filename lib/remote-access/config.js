// Remote access settings, stored by the host (never in a browser).
// The file holds the password only as a salted scrypt hash and is written owner-only.

const fs = require('fs');
const path = require('path');
const { isPasswordRecord } = require('./auth');

const CONFIG_FILE = 'network-access.json';
const DEFAULT_PORT = 8380;

function normalizeHostList(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v) => typeof v === 'string')
    .map((v) => v.trim().toLowerCase())
    .filter((v) => /^(\*\.)?[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/.test(v))
    .slice(0, 32);
}

// options: { dataDir, permissions (from createPermissionSet), defaultPort, fileName }
function createConfigStore(options = {}) {
  const permissions = options.permissions;
  if (!permissions || typeof permissions.normalize !== 'function') throw new Error('A permission set is required');
  const defaultPort = Number.isInteger(options.defaultPort) ? options.defaultPort : DEFAULT_PORT;
  const dataDir = options.dataDir;
  const file = dataDir ? path.join(dataDir, options.fileName || CONFIG_FILE) : null;

  function normalizePort(value) {
    const port = Number.parseInt(value, 10);
    return Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : defaultPort;
  }

  function normalize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      enabled: src.enabled === true,
      port: normalizePort(src.port),
      // Empty = every interface. An address here limits the server to that interface.
      bindAddress: typeof src.bindAddress === 'string' ? src.bindAddress.trim() : '',
      password: isPasswordRecord(src.password) ? {
        algo: 'scrypt', N: src.password.N, r: src.password.r, p: src.password.p,
        salt: src.password.salt, hash: src.password.hash,
      } : null,
      // What remote connections may change. Everything is off (view only) until the owner allows it.
      permissions: permissions.normalize(src.permissions),
      // Refuse connections from public internet addresses unless the owner opts in.
      allowPublicAddresses: src.allowPublicAddresses === true,
      allowedHosts: normalizeHostList(src.allowedHosts),
      // Encrypt connections (HTTPS). On unless the owner turns it off. Without the two paths
      // below, this computer's own certificate is used (see tls-cert.js).
      encrypt: src.encrypt !== false,
      tlsCertPath: typeof src.tlsCertPath === 'string' && src.tlsCertPath.trim() ? src.tlsCertPath.trim() : null,
      tlsKeyPath: typeof src.tlsKeyPath === 'string' && src.tlsKeyPath.trim() ? src.tlsKeyPath.trim() : null,
    };
  }

  function load() {
    try {
      return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (_) {
      return normalize(null);
    }
  }

  // Atomic, owner-only write.
  function save(config) {
    const normalized = normalize(config);
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); // a folder made here is the owner's alone
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(temp, 0o600); } catch (_) { /* not supported on this platform */ }
    fs.renameSync(temp, file);
    return normalized;
  }

  // What may be shown to the owner or a signed-in browser: never the password hash.
  function publicView(config) {
    const c = normalize(config);
    return {
      enabled: c.enabled,
      port: c.port,
      bindAddress: c.bindAddress,
      hasPassword: Boolean(c.password),
      permissions: c.permissions,
      allowPublicAddresses: c.allowPublicAddresses,
      allowedHosts: c.allowedHosts,
      encrypt: c.encrypt,
      ownCertificate: Boolean(c.tlsCertPath && c.tlsKeyPath),
    };
  }

  return { file, defaultPort, normalize, normalizePort, load, save, publicView };
}

module.exports = { CONFIG_FILE, DEFAULT_PORT, createConfigStore };
