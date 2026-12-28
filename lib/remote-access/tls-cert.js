// The certificate remote access encrypts with.
//
// Nothing here is built in or shared between installations: the first time network
// access is turned on, this computer generates its own private key (ECDSA P-256, from
// the operating system's random source) and a certificate for it, and stores them in
// the settings folder with the key readable by the owner only.
//
// The certificate is self-signed, because a device on a private network has no public
// name a certificate authority could vouch for. A browser therefore asks once whether
// to trust it; the fingerprint shown in Settings > Network is how the owner can check
// that it is talking to this computer and not to something in between. An owner who has
// a certificate from an authority can point the settings at that instead.
//
// Pure Node: keys, signing and parsing are Node's (OpenSSL). The only thing done by
// hand is laying out the certificate's fields (ASN.1 DER), which is checked against
// Node's own parser every time one is made.

const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const CERT_FILE = 'network-tls-cert.pem';
const KEY_FILE = 'network-tls-key.pem';
const VALID_DAYS = 825;          // the longest lifetime Apple platforms accept for a certificate the user trusts by hand
const RENEW_BEFORE_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// ─── ASN.1 DER ───────────────────────────────────────────────────────────────

function derLength(length) {
  if (length < 0x80) return Buffer.from([length]);
  const bytes = [];
  for (let n = length; n > 0; n >>>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function der(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLength(body.length), body]);
}

const sequence = (...parts) => der(0x30, ...parts);
const set = (...parts) => der(0x31, ...parts);
const octetString = (buffer) => der(0x04, buffer);
const bitString = (buffer) => der(0x03, Buffer.from([0x00]), buffer);
const utf8String = (text) => der(0x0c, Buffer.from(text, 'utf8'));
const boolean = (value) => der(0x01, Buffer.from([value ? 0xff : 0x00]));
const explicit = (number, ...parts) => der(0xa0 | number, ...parts);

// A non-negative INTEGER from big-endian bytes.
function integer(bytes) {
  let buffer = Buffer.from(bytes);
  while (buffer.length > 1 && buffer[0] === 0x00 && !(buffer[1] & 0x80)) buffer = buffer.subarray(1);
  if (buffer[0] & 0x80) buffer = Buffer.concat([Buffer.from([0x00]), buffer]);
  return der(0x02, buffer);
}

function objectIdentifier(dotted) {
  const parts = dotted.split('.').map((p) => Number.parseInt(p, 10));
  const bytes = [parts[0] * 40 + parts[1]];
  for (const part of parts.slice(2)) {
    const chunk = [part & 0x7f];
    for (let n = part >>> 7; n > 0; n >>>= 7) chunk.unshift((n & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

// UTCTime through 2049, GeneralizedTime after, as X.509 requires.
function time(date) {
  const p = (n, width = 2) => String(n).padStart(width, '0');
  const tail = `${p(date.getUTCMonth() + 1)}${p(date.getUTCDate())}${p(date.getUTCHours())}${p(date.getUTCMinutes())}${p(date.getUTCSeconds())}Z`;
  const year = date.getUTCFullYear();
  if (year < 2050) return der(0x17, Buffer.from(`${p(year % 100)}${tail}`, 'ascii'));
  return der(0x18, Buffer.from(`${p(year, 4)}${tail}`, 'ascii'));
}

function ipBytes(address) {
  if (net.isIPv4(address)) return Buffer.from(address.split('.').map((p) => Number.parseInt(p, 10)));
  if (!net.isIPv6(address)) return null;
  const [head, tail] = address.split('::');
  const groups = (text) => (text ? text.split(':') : []);
  const left = groups(head);
  const right = tail === undefined ? [] : groups(tail);
  const zeros = tail === undefined ? [] : new Array(8 - left.length - right.length).fill('0');
  const all = [...left, ...zeros, ...right];
  if (all.length !== 8) return null;
  const out = Buffer.alloc(16);
  all.forEach((group, i) => out.writeUInt16BE(Number.parseInt(group, 16), i * 2));
  return out;
}

function extension(oid, critical, value) {
  return sequence(objectIdentifier(oid), ...(critical ? [boolean(true)] : []), octetString(value));
}

const OID = {
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  subjectKeyIdentifier: '2.5.29.14',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  basicConstraints: '2.5.29.19',
  extendedKeyUsage: '2.5.29.37',
  serverAuth: '1.3.6.1.5.5.7.3.1',
};

// ─── Names this computer answers to ──────────────────────────────────────────

function isDnsName(name) {
  return typeof name === 'string' && name.length <= 253 && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(name);
}

function localNames({ hostname = os.hostname(), interfaces = os.networkInterfaces() } = {}) {
  const dnsNames = new Set(['localhost']);
  const host = String(hostname || '').trim().toLowerCase();
  if (isDnsName(host)) {
    dnsNames.add(host);
    if (!host.includes('.')) dnsNames.add(`${host}.local`);
  }
  const ipAddresses = new Set(['127.0.0.1', '::1']);
  for (const list of Object.values(interfaces || {})) {
    for (const info of list || []) {
      if (!info || info.internal || typeof info.address !== 'string') continue;
      const address = info.address.split('%')[0];
      if (address.toLowerCase().startsWith('fe80:')) continue; // link-local: differs per interface, not typed into browsers
      if (net.isIP(address)) ipAddresses.add(address);
    }
  }
  return { dnsNames: [...dnsNames], ipAddresses: [...ipAddresses] };
}

// ─── Certificate ─────────────────────────────────────────────────────────────

function fingerprintOf(certPem) {
  return new crypto.X509Certificate(certPem).fingerprint256;
}

// The fingerprint of the certificate's public key (SHA-256 of its SubjectPublicKeyInfo,
// base64url). Unlike the certificate's own fingerprint it stays the same when the
// certificate is renewed with the same key, so it is what a paired app remembers.
function keyPinOf(certificate) {
  const parsed = certificate instanceof crypto.X509Certificate ? certificate : new crypto.X509Certificate(certificate);
  return crypto.createHash('sha256').update(parsed.publicKey.export({ type: 'spki', format: 'der' })).digest('base64url');
}

// A stored key that a renewed certificate may keep: an EC key on P-256, as made here.
function reusableKey(keyPem) {
  try {
    const privateKey = crypto.createPrivateKey(keyPem);
    if (privateKey.asymmetricKeyType !== 'ec' || privateKey.asymmetricKeyDetails.namedCurve !== 'prime256v1') return null;
    return privateKey;
  } catch (_) {
    return null;
  }
}

// Returns { certPem, keyPem, fingerprint256, keyPin, validTo }. options.keyPem: sign with this
// key instead of a new one (a renewal that keeps the key).
function generateCertificate(options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const days = Number.isFinite(options.days) ? options.days : VALID_DAYS;
  const names = options.dnsNames || options.ipAddresses
    ? { dnsNames: options.dnsNames || [], ipAddresses: options.ipAddresses || [] }
    : localNames(options);
  const dnsNames = names.dnsNames.filter(isDnsName);
  const addresses = names.ipAddresses.map(ipBytes).filter(Boolean);
  const organization = String(options.organization || 'Remote access').slice(0, 64);
  const commonName = String(options.commonName || dnsNames.find((n) => n !== 'localhost') || organization).slice(0, 64);

  const kept = options.keyPem ? reusableKey(options.keyPem) : null;
  if (options.keyPem && !kept) throw new Error('The key to keep is not a P-256 key');
  const { publicKey, privateKey } = kept
    ? { publicKey: crypto.createPublicKey(kept), privateKey: kept }
    : crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });

  const serial = crypto.randomBytes(16);
  serial[0] = (serial[0] & 0x7f) | 0x01; // positive and never zero

  const notBefore = new Date(now.getTime() - 60 * 60 * 1000); // tolerate a clock that is a little behind
  notBefore.setUTCMilliseconds(0);
  const notAfter = new Date(now.getTime() + days * DAY_MS);
  notAfter.setUTCMilliseconds(0);

  const name = sequence(
    set(sequence(objectIdentifier(OID.organization), utf8String(organization))),
    set(sequence(objectIdentifier(OID.commonName), utf8String(commonName))),
  );
  const signatureAlgorithm = sequence(objectIdentifier(OID.ecdsaWithSha256));

  const altNames = sequence(
    ...dnsNames.map((n) => der(0x82, Buffer.from(n.toLowerCase(), 'ascii'))),
    ...addresses.map((bytes) => der(0x87, bytes)),
  );
  const extensions = sequence(
    extension(OID.basicConstraints, true, sequence()),                              // not a certificate authority
    extension(OID.keyUsage, true, der(0x03, Buffer.from([0x07, 0x80]))),            // digitalSignature
    extension(OID.extendedKeyUsage, false, sequence(objectIdentifier(OID.serverAuth))),
    extension(OID.subjectAltName, false, altNames),
    extension(OID.subjectKeyIdentifier, false, octetString(crypto.createHash('sha1').update(spki).digest())),
  );

  const tbs = sequence(
    explicit(0, integer([2])),            // version 3
    integer(serial),
    signatureAlgorithm,
    name,                                 // issuer: itself
    sequence(time(notBefore), time(notAfter)),
    name,                                 // subject
    spki,
    explicit(3, extensions),
  );

  const signature = crypto.sign('sha256', tbs, privateKey); // DER-encoded ECDSA signature
  const certificate = sequence(tbs, signatureAlgorithm, bitString(signature));
  const certPem = `-----BEGIN CERTIFICATE-----\n${certificate.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`;
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  // Never hand out a certificate Node itself would not accept.
  const parsed = new crypto.X509Certificate(certPem);
  if (!parsed.verify(publicKey) || !parsed.checkPrivateKey(privateKey)) {
    throw new Error('The generated certificate did not verify');
  }
  return { certPem, keyPem, fingerprint256: parsed.fingerprint256, keyPin: keyPinOf(parsed), validTo: new Date(parsed.validTo).toISOString() };
}

// Is the stored pair usable: parses, matches, self-consistent, and not about to expire?
function inspectCertificate(certPem, keyPem, now = new Date()) {
  try {
    const certificate = new crypto.X509Certificate(certPem);
    const privateKey = crypto.createPrivateKey(keyPem);
    if (!certificate.checkPrivateKey(privateKey)) return null;
    const validFrom = new Date(certificate.validFrom).getTime();
    const validTo = new Date(certificate.validTo).getTime();
    if (!Number.isFinite(validFrom) || !Number.isFinite(validTo)) return null;
    return {
      fingerprint256: certificate.fingerprint256,
      keyPin: keyPinOf(certificate),
      validTo: new Date(validTo).toISOString(),
      subjectAltName: certificate.subjectAltName || '',
      current: now.getTime() >= validFrom && now.getTime() < validTo - RENEW_BEFORE_DAYS * DAY_MS,
    };
  } catch (_) {
    return null;
  }
}

function writeOwnerOnly(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(temp, 0o600); } catch (_) { /* not supported on this platform */ }
  fs.renameSync(temp, file);
}

// Loads this computer's certificate, making one the first time (and again shortly
// before it expires). A renewal keeps the key, so an app that was paired with this
// computer still recognises it; only a missing or unusable key is replaced.
// Returns { cert, key, fingerprint256, keyPin, validTo, generated, renewed }.
function ensureCertificate(dataDir, options = {}) {
  const certFile = path.join(dataDir, CERT_FILE);
  const keyFile = path.join(dataDir, KEY_FILE);
  const now = options.now instanceof Date ? options.now : new Date();

  let keptKey = null;
  try {
    const key = fs.readFileSync(keyFile, 'utf8');
    if (reusableKey(key)) keptKey = key;
    const cert = fs.readFileSync(certFile, 'utf8');
    const info = inspectCertificate(cert, key, now);
    if (info && info.current) {
      return { cert, key, fingerprint256: info.fingerprint256, keyPin: info.keyPin, validTo: info.validTo, generated: false, renewed: false };
    }
  } catch (_) { /* none yet, or unreadable: make a new one */ }

  const made = generateCertificate({ ...options, keyPem: keptKey || undefined });
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 }); // a folder made here is the owner's alone
  if (!keptKey) writeOwnerOnly(keyFile, made.keyPem);
  writeOwnerOnly(certFile, made.certPem);
  return {
    cert: made.certPem, key: made.keyPem, fingerprint256: made.fingerprint256, keyPin: made.keyPin,
    validTo: made.validTo, generated: true, renewed: Boolean(keptKey),
  };
}

// A certificate and key the owner supplied (for example from a certificate authority).
function loadSuppliedCertificate(certPath, keyPath) {
  const cert = fs.readFileSync(certPath, 'utf8');
  const key = fs.readFileSync(keyPath, 'utf8');
  const info = inspectCertificate(cert, key, new Date(0)); // only "does it parse and match"; its dates are the owner's business
  if (!info) throw new Error('The certificate and key files do not match or cannot be read.');
  return { cert, key, fingerprint256: info.fingerprint256, keyPin: info.keyPin, validTo: info.validTo, generated: false };
}

module.exports = {
  CERT_FILE,
  KEY_FILE,
  VALID_DAYS,
  generateCertificate,
  inspectCertificate,
  ensureCertificate,
  loadSuppliedCertificate,
  localNames,
  fingerprintOf,
  keyPinOf,
};
