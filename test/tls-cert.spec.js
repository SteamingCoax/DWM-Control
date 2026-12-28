'use strict';
// lib/remote-access/tls-cert.js: the certificate network access encrypts with.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  generateCertificate, inspectCertificate, ensureCertificate, loadSuppliedCertificate, localNames, CERT_FILE, KEY_FILE, VALID_DAYS,
} = require('../lib/remote-access/tls-cert');

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-cert-')); });
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

const NAMES = { dnsNames: ['localhost', 'shack-pi', 'shack-pi.local'], ipAddresses: ['127.0.0.1', '192.168.1.5', '::1', 'fd12:3456::7', '2001:db8:0:1:2:3:4:5'] };

describe('generateCertificate', () => {
  it('makes a new key and serial number every time', () => {
    const a = generateCertificate(NAMES);
    const b = generateCertificate(NAMES);
    assert.notEqual(a.keyPem, b.keyPem);
    assert.notEqual(a.fingerprint256, b.fingerprint256);
    const [xa, xb] = [new crypto.X509Certificate(a.certPem), new crypto.X509Certificate(b.certPem)];
    assert.notEqual(xa.serialNumber, xb.serialNumber);
    assert.match(xa.serialNumber, /^[0-9A-F]{30,32}$/);
  });

  it('is a self-signed P-256 server certificate that Node accepts', () => {
    const made = generateCertificate(NAMES);
    const x = new crypto.X509Certificate(made.certPem);
    assert.equal(x.verify(x.publicKey), true, 'signed by its own key');
    assert.equal(x.checkPrivateKey(crypto.createPrivateKey(made.keyPem)), true);
    assert.equal(x.ca, false, 'cannot be used to sign other certificates');
    assert.equal(x.publicKey.asymmetricKeyType, 'ec');
    assert.equal(x.publicKey.asymmetricKeyDetails.namedCurve, 'prime256v1');
    assert.equal(x.subject, x.issuer);
    assert.match(x.subject, /CN=shack-pi/);
    assert.deepEqual(x.keyUsage, ['1.3.6.1.5.5.7.3.1'], 'TLS server use only');
    assert.equal(x.fingerprint256, made.fingerprint256);
  });

  it('names the addresses it was given, IPv4 and IPv6', () => {
    const x = new crypto.X509Certificate(generateCertificate(NAMES).certPem);
    for (const name of NAMES.dnsNames) assert.equal(x.checkHost(name), name);
    for (const address of NAMES.ipAddresses) assert.ok(x.checkIP(address), address);
    assert.equal(x.checkHost('evil.example.com'), undefined);
    assert.equal(x.checkIP('10.9.9.9'), undefined);
  });

  it('is valid from now for 825 days, with a little slack for a slow clock', () => {
    const now = new Date('2027-03-01T12:00:00Z');
    const x = new crypto.X509Certificate(generateCertificate({ ...NAMES, now }).certPem);
    assert.equal(new Date(x.validFrom).toISOString(), '2027-03-01T11:00:00.000Z');
    assert.equal(new Date(x.validTo).getTime() - now.getTime(), VALID_DAYS * 24 * 60 * 60 * 1000);
  });

  it('encodes dates after 2049 correctly too', () => {
    const x = new crypto.X509Certificate(generateCertificate({ ...NAMES, now: new Date('2049-06-01T00:00:00Z') }).certPem);
    assert.equal(new Date(x.validTo).getUTCFullYear(), 2051);
    assert.equal(new Date(x.validFrom).getUTCFullYear(), 2049);
  });

  it('leaves out names that are not valid, rather than failing', () => {
    const x = new crypto.X509Certificate(generateCertificate({ dnsNames: ['ok.local', 'bad name', '', '-x-', 'a..b'], ipAddresses: ['10.0.0.1', 'nope', '999.1.1.1'] }).certPem);
    assert.equal(x.subjectAltName, 'DNS:ok.local, IP Address:10.0.0.1');
  });

  it('works in a real TLS handshake, verified against itself', async () => {
    const made = generateCertificate(NAMES);
    const server = https.createServer({ cert: made.certPem, key: made.keyPem }, (req, res) => res.end('ok'));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    try {
      const result = await new Promise((resolve, reject) => {
        https.get({ host: '127.0.0.1', port: server.address().port, ca: made.certPem, agent: false }, (res) => {
          resolve({ authorized: res.socket.authorized, protocol: res.socket.getProtocol() });
          res.resume();
        }).on('error', reject);
      });
      assert.deepEqual(result, { authorized: true, protocol: 'TLSv1.3' });
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('is accepted by OpenSSL', (t) => {
    const made = generateCertificate(NAMES);
    const file = path.join(tmp, 'c.pem');
    fs.writeFileSync(file, made.certPem);
    let text;
    try {
      text = execFileSync('openssl', ['x509', '-in', file, '-noout', '-text'], { encoding: 'utf8' });
      execFileSync('openssl', ['verify', '-CAfile', file, file], { stdio: 'ignore' });
    } catch (error) {
      if (error.code === 'ENOENT') { t.skip('openssl is not available'); return; }
      throw error;
    }
    assert.match(text, /Version: 3/);
    assert.match(text, /Signature Algorithm: ecdsa-with-SHA256/);
    assert.match(text, /CA:FALSE/);
    assert.match(text, /TLS Web Server Authentication/);
    assert.match(text, /Digital Signature/);
  });
});

describe('localNames', () => {
  it('uses the host name, its .local form and the external addresses', () => {
    const names = localNames({
      hostname: 'Shack-Pi',
      interfaces: {
        lo: [{ address: '127.0.0.1', internal: true }],
        eth0: [{ address: '192.168.1.5', internal: false }, { address: 'fe80::1%eth0', internal: false }, { address: 'fd12::9', internal: false }],
      },
    });
    assert.deepEqual(names.dnsNames, ['localhost', 'shack-pi', 'shack-pi.local']);
    assert.deepEqual(names.ipAddresses, ['127.0.0.1', '::1', '192.168.1.5', 'fd12::9']);
    assert.deepEqual(localNames({ hostname: 'pi.example.org', interfaces: {} }).dnsNames, ['localhost', 'pi.example.org']);
    assert.deepEqual(localNames({ hostname: 'bad host!', interfaces: {} }).dnsNames, ['localhost']);
  });
});

describe('ensureCertificate', () => {
  it('makes one on first use, stores it owner-only and reuses it afterwards', () => {
    const first = ensureCertificate(tmp, NAMES);
    assert.equal(first.generated, true);
    assert.match(first.cert, /BEGIN CERTIFICATE/);
    assert.match(first.key, /BEGIN PRIVATE KEY/);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path.join(tmp, KEY_FILE)).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.join(tmp, CERT_FILE)).mode & 0o777, 0o600);
    }
    assert.deepEqual(fs.readdirSync(tmp).sort(), [CERT_FILE, KEY_FILE], 'no temporary files left');
    const second = ensureCertificate(tmp, NAMES);
    assert.equal(second.generated, false);
    assert.equal(second.fingerprint256, first.fingerprint256);
    assert.equal(second.key, first.key);
  });

  it('gives two installations different keys', () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-cert-b-'));
    try {
      assert.notEqual(ensureCertificate(tmp, NAMES).fingerprint256, ensureCertificate(other, NAMES).fingerprint256);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });

  it('replaces a certificate that is about to expire, damaged, or does not match its key', () => {
    const first = ensureCertificate(tmp, { ...NAMES, now: new Date('2027-01-01T00:00:00Z') });
    const soon = new Date(new Date(first.validTo).getTime() - 10 * 24 * 60 * 60 * 1000);
    const renewed = ensureCertificate(tmp, { ...NAMES, now: soon });
    assert.equal(renewed.generated, true);
    assert.notEqual(renewed.fingerprint256, first.fingerprint256);
    assert.ok(new Date(renewed.validTo) > new Date(first.validTo));
    // A paired phone remembers the key, so a renewal must not change it.
    assert.equal(renewed.renewed, true);
    assert.equal(first.renewed, false);
    assert.match(first.keyPin, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(renewed.keyPin, first.keyPin);
    assert.equal(renewed.key, first.key);
    assert.equal(new crypto.X509Certificate(renewed.cert).checkPrivateKey(crypto.createPrivateKey(first.key)), true);

    fs.writeFileSync(path.join(tmp, CERT_FILE), 'garbage');
    const repaired = ensureCertificate(tmp, { ...NAMES, now: soon });
    assert.equal(repaired.generated, true);
    assert.equal(repaired.keyPin, first.keyPin, 'a damaged certificate is remade around the same key');

    fs.writeFileSync(path.join(tmp, KEY_FILE), 'garbage');
    const fresh = ensureCertificate(tmp, { ...NAMES, now: soon });
    assert.equal(fresh.generated, true);
    assert.equal(fresh.renewed, false);
    assert.notEqual(fresh.keyPin, first.keyPin, 'only an unusable key is replaced');
    const rsa = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    fs.writeFileSync(path.join(tmp, KEY_FILE), rsa);
    assert.notEqual(ensureCertificate(tmp, { ...NAMES, now: soon }).key, rsa, 'a key of another kind is not kept');

    const stranger = generateCertificate(NAMES);
    fs.writeFileSync(path.join(tmp, KEY_FILE), stranger.keyPem);
    assert.equal(ensureCertificate(tmp, { ...NAMES, now: soon }).generated, true);

    fs.rmSync(path.join(tmp, KEY_FILE));
    assert.equal(ensureCertificate(tmp, { ...NAMES, now: soon }).generated, true);
    assert.equal(ensureCertificate(tmp, { ...NAMES, now: soon }).generated, false);
  });

  it('does not use a certificate from the future', () => {
    ensureCertificate(tmp, { ...NAMES, now: new Date('2030-01-01T00:00:00Z') });
    assert.equal(ensureCertificate(tmp, { ...NAMES, now: new Date('2027-01-01T00:00:00Z') }).generated, true);
  });
});

describe('a supplied certificate', () => {
  it('is used when it matches its key, and refused when it does not', () => {
    const a = generateCertificate(NAMES);
    const b = generateCertificate(NAMES);
    const cert = path.join(tmp, 'a-cert.pem');
    const key = path.join(tmp, 'a-key.pem');
    fs.writeFileSync(cert, a.certPem);
    fs.writeFileSync(key, a.keyPem);
    const loaded = loadSuppliedCertificate(cert, key);
    assert.equal(loaded.fingerprint256, a.fingerprint256);
    assert.equal(loaded.generated, false);
    fs.writeFileSync(key, b.keyPem);
    assert.throws(() => loadSuppliedCertificate(cert, key), /do not match/);
    assert.throws(() => loadSuppliedCertificate(path.join(tmp, 'missing.pem'), key), /ENOENT/);
    assert.equal(inspectCertificate('x', 'y'), null);
  });
});
