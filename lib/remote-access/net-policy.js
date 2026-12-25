// Network rules for the built-in server: who may connect, and which requests are
// genuine. Pure (no I/O apart from reading the host's interface list).

const net = require('net');
const os = require('os');

// "::ffff:192.168.1.5" -> "192.168.1.5"; strips an IPv6 zone ("fe80::1%eth0").
function normalizeAddress(address) {
  let a = String(address || '').trim().toLowerCase();
  const zone = a.indexOf('%');
  if (zone !== -1) a = a.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(a);
  if (mapped) a = mapped[1];
  return a;
}

function ipv4ToInt(address) {
  const parts = address.split('.').map((p) => Number.parseInt(p, 10));
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function inV4Range(address, base, bits) {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ipv4ToInt(address) & mask) >>> 0 === (ipv4ToInt(base) & mask) >>> 0;
}

// Loopback, private (RFC 1918), link-local, carrier-grade NAT (also used by VPN
// overlays such as Tailscale) and the IPv6 equivalents.
function isPrivateAddress(address) {
  const a = normalizeAddress(address);
  if (net.isIPv4(a)) {
    return inV4Range(a, '127.0.0.0', 8)
      || inV4Range(a, '10.0.0.0', 8)
      || inV4Range(a, '172.16.0.0', 12)
      || inV4Range(a, '192.168.0.0', 16)
      || inV4Range(a, '169.254.0.0', 16)
      || inV4Range(a, '100.64.0.0', 10);
  }
  if (net.isIPv6(a)) {
    if (a === '::1') return true;
    const first = Number.parseInt(a.split(':')[0] || '0', 16);
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    return false;
  }
  return false;
}

// The eight 16-bit groups of an IPv6 address ("fe80::1", "64:ff9b::192.0.2.1").
function ipv6Groups(address) {
  let text = address;
  const dotted = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const value = ipv4ToInt(dotted[1]);
    text = `${text.slice(0, dotted.index)}${(value >>> 16).toString(16)}:${(value & 0xffff).toString(16)}`;
  }
  const halves = text.split('::');
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length > 1 && halves[1] ? halves[1].split(':') : [];
  const gap = halves.length > 1 ? new Array(Math.max(0, 8 - head.length - tail.length)).fill('0') : [];
  return [...head, ...gap, ...tail].map((group) => Number.parseInt(group, 16) || 0);
}

// What failed sign-ins are counted under. One device can give itself any number of IPv6
// addresses inside its network's /64, so a whole /64 is counted as one caller; otherwise
// a lock-out could be sidestepped by changing address. An IPv4 address counts as itself.
function throttleKey(address) {
  const a = normalizeAddress(address);
  if (!net.isIPv6(a)) return a;
  return `${ipv6Groups(a).slice(0, 4).map((group) => group.toString(16)).join(':')}::/64`;
}

// Splits a Host header into { host, port }; null when malformed.
function parseHostHeader(value) {
  const raw = String(value || '').trim().toLowerCase();
  if (!raw || raw.length > 255 || /[\s/\\@#?]/.test(raw)) return null;
  let host = raw;
  let port = '';
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return null;
    host = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (rest && !/^:\d{1,5}$/.test(rest)) return null;
    port = rest.slice(1);
    if (!net.isIPv6(host)) return null;
  } else {
    const colon = raw.lastIndexOf(':');
    if (colon !== -1) {
      port = raw.slice(colon + 1);
      host = raw.slice(0, colon);
      if (!/^\d{1,5}$/.test(port)) return null;
    }
    if (!host || !/^[a-z0-9.-]+$/.test(host)) return null;
  }
  return { host, port };
}

const LOCAL_SUFFIXES = ['.local', '.lan', '.home', '.internal', '.home.arpa', '.localdomain'];

// The Host header must name this machine the way a local network would: an IP
// address, a bare host name, a local-only suffix, or a name the owner listed. A page
// on the internet that points its own domain at this address (DNS rebinding) fails here.
function isAllowedHost(hostHeader, options = {}) {
  const parsed = parseHostHeader(hostHeader);
  if (!parsed) return false;
  const { host } = parsed;
  if (net.isIP(host)) return true;
  if (host === 'localhost') return true;
  if (!host.includes('.')) return true; // single-label name: never resolvable from the public DNS
  if (LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;

  const own = String(options.hostname || os.hostname() || '').toLowerCase();
  if (own && host === own) return true;

  const allowed = Array.isArray(options.allowedHosts) ? options.allowedHosts : [];
  return allowed.some((entry) => {
    const name = String(entry || '').trim().toLowerCase();
    if (!name) return false;
    if (name.startsWith('*.')) return host.endsWith(name.slice(1)) && host.length > name.length - 1;
    return host === name;
  });
}

// A state-changing request must come from this server's own pages.
// Browsers send Origin on every cross-origin request and on same-origin POSTs.
function isSameOriginRequest(headers, { secure = false } = {}) {
  const host = String(headers.host || '').trim().toLowerCase();
  const fetchSite = headers['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;

  const origin = headers.origin;
  if (origin === undefined) return true; // not a browser cross-origin request (the custom header check still applies)
  if (origin === 'null') return false;
  let url;
  try { url = new URL(origin); } catch (_) { return false; }
  if (url.host.toLowerCase() !== host) return false;
  if (secure && url.protocol !== 'https:') return false;
  return true;
}

// Addresses to show the owner, most useful first.
function listAccessAddresses({ port, secure = false, interfaces = os.networkInterfaces(), hostname = os.hostname() } = {}) {
  const scheme = secure ? 'https' : 'http';
  const out = [];
  const seen = new Set();
  const add = (host, kind) => {
    const url = `${scheme}://${host.includes(':') ? `[${host}]` : host}:${port}`;
    if (seen.has(url)) return;
    seen.add(url);
    out.push({ url, kind });
  };

  for (const list of Object.values(interfaces || {})) {
    for (const info of list || []) {
      if (!info || info.internal) continue;
      const family = info.family === 4 || info.family === 'IPv4' ? 4 : 6;
      if (family === 4) add(info.address, 'ipv4');
    }
  }
  const name = String(hostname || '').trim();
  if (name && /^[A-Za-z0-9.-]+$/.test(name)) {
    add(name.includes('.') ? name : `${name}.local`, 'name');
  }
  return out;
}

module.exports = {
  normalizeAddress,
  isPrivateAddress,
  throttleKey,
  parseHostHeader,
  isAllowedHost,
  isSameOriginRequest,
  listAccessAddresses,
};
