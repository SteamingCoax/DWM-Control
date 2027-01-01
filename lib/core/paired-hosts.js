'use strict';
// The other Meter Hosts this computer has been paired with (docs/adr/0006), and the step
// that pairs one: read its pairing code, recognise it by its key, check the password by
// signing in, and remember it.
//
// What is kept, in paired-hosts.json under the app's data folder (owner-only):
//   - where each Meter Host is and what its key looks like. None of that is secret.
//   - its password, only as the operating system's keychain sealed it. Whoever runs this
//     (main.js) supplies `secrets`; without a keychain the password is held in memory
//     until the app closes and never written.
// A password is never returned by anything a window can call.
//
// Nothing here requires electron: tests run it under plain Node with a stand-in keychain.

const fs = require('node:fs');
const path = require('node:path');

const FILE = 'paired-hosts.json';
const MAX_HOSTS = 32;
const MAX_PASSWORD_LENGTH = 1024;
const MAX_SEALED_LENGTH = 16384; // base64 characters

function failure(code, error, extra = {}) {
  return { success: false, code, error, ...extra };
}

class PairedHosts {
  #passwords = new Map(); // id -> password, for this run
  #busy = false;

  // options:
  //   dataDir     where paired-hosts.json lives
  //   secrets     { canKeep(), seal(text) -> Buffer, open(Buffer) -> text }: the keychain
  //   scheme      the pairing code's scheme
  //   ownKeyPin   () -> this computer's own key pin, or null: it is not paired with itself
  //   hostClient  lib/host-client, or a stand-in
  constructor({ dataDir, secrets = null, scheme = 'dwmcontrol', ownKeyPin = () => null, hostClient = require('../host-client'), clientOptions = {}, now = () => Date.now() } = {}) {
    if (typeof dataDir !== 'string' || !dataDir) throw new TypeError('PairedHosts needs dataDir');
    this.dataDir = dataDir;
    this.file = path.join(dataDir, FILE);
    this.secrets = secrets;
    this.scheme = scheme;
    this.ownKeyPin = ownKeyPin;
    this.hostClient = hostClient;
    this.clientOptions = clientOptions;
    this.now = now;
    this.hosts = this.#load();
  }

  // ─── The file ──────────────────────────────────────────────────────────────

  #normalize(entry) {
    const { isKeyPin, isAddress, isPort, cleanName, MAX_ADDRESSES } = require('../host-client/pairing-code');
    if (!entry || typeof entry !== 'object' || !isKeyPin(entry.keyPin) || !isPort(entry.port) || !Array.isArray(entry.addresses)) return null;
    const addresses = [...new Set(entry.addresses.filter(isAddress))].slice(0, MAX_ADDRESSES);
    if (!addresses.length) return null;
    const sealed = typeof entry.sealed === 'string' && entry.sealed.length <= MAX_SEALED_LENGTH && /^[A-Za-z0-9+/]+={0,2}$/.test(entry.sealed) ? entry.sealed : null;
    return {
      keyPin: entry.keyPin,
      port: entry.port,
      addresses,
      name: cleanName(entry.name, 'Meter Host'),
      addedAt: Number.isFinite(entry.addedAt) ? entry.addedAt : 0,
      sealed,
    };
  }

  #load() {
    let stored;
    try { stored = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (_) { return []; }
    const list = stored && Array.isArray(stored.hosts) ? stored.hosts : [];
    const seen = new Set();
    const out = [];
    for (const entry of list) {
      const host = this.#normalize(entry);
      if (!host || seen.has(host.keyPin) || out.length >= MAX_HOSTS) continue;
      seen.add(host.keyPin);
      out.push(host);
    }
    return out;
  }

  // Atomic, owner-only write.
  #save() {
    fs.mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify({ version: 1, hosts: this.hosts }, null, 2), { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(temp, 0o600); } catch (_) { /* not supported on this platform */ }
    fs.renameSync(temp, this.file);
  }

  // ─── Passwords ─────────────────────────────────────────────────────────────

  #canKeep() {
    try { return Boolean(this.secrets && this.secrets.canKeep()); } catch (_) { return false; }
  }

  #remember(host, password) {
    this.#passwords.set(host.keyPin, password);
    host.sealed = null;
    if (!this.#canKeep()) return;
    try {
      // The key pin is sealed in with the password, so what is kept opens for this Meter
      // Host only: an entry in the file edited to point at another key gets no password.
      const sealed = Buffer.from(this.secrets.seal(`${host.keyPin}\n${password}`)).toString('base64');
      if (sealed.length <= MAX_SEALED_LENGTH) host.sealed = sealed;
    } catch (_) { /* kept for this run only */ }
  }

  // For the main process only: what to sign in with, or null when it must be asked for again.
  passwordFor(id) {
    if (this.#passwords.has(id)) return this.#passwords.get(id);
    const host = this.hosts.find((h) => h.keyPin === id);
    if (!host || !host.sealed || !this.#canKeep()) return null;
    try {
      const opened = this.secrets.open(Buffer.from(host.sealed, 'base64'));
      const prefix = `${host.keyPin}\n`;
      if (typeof opened !== 'string' || !opened.startsWith(prefix) || opened.length === prefix.length) return null;
      const password = opened.slice(prefix.length);
      this.#passwords.set(id, password);
      return password;
    } catch (_) {
      return null; // the keychain no longer opens it: ask again
    }
  }

  // For the main process only: the Meter Host refused the password that was kept, so it
  // is of no more use. It is dropped, and must be typed again.
  passwordRefused(id) {
    const host = this.hosts.find((h) => h.keyPin === id);
    this.#passwords.delete(id);
    if (!host || !host.sealed) return;
    host.sealed = null;
    try { this.#save(); } catch (_) { /* it is refused again at the next start */ }
  }

  // ─── What a window may see and ask for ─────────────────────────────────────

  #view(host) {
    return {
      id: host.keyPin,
      name: host.name,
      port: host.port,
      addresses: [...host.addresses],
      addedAt: host.addedAt,
      // 'kept': in the keychain. 'session': until the app closes. 'none': must be typed again.
      password: host.sealed ? 'kept' : this.#passwords.has(host.keyPin) ? 'session' : 'none',
    };
  }

  list() {
    return { success: true, hosts: this.hosts.map((host) => this.#view(host)), canKeepPasswords: this.#canKeep() };
  }

  // For the main process: a paired Meter Host as lib/host-client wants it.
  get(id) {
    const host = this.hosts.find((h) => h.keyPin === id);
    return host ? { keyPin: host.keyPin, port: host.port, addresses: [...host.addresses], name: host.name } : null;
  }

  #checkPassword(password) {
    return typeof password === 'string' && password.length > 0 && password.length <= MAX_PASSWORD_LENGTH;
  }

  // Signs in to prove the password, asks the Meter Host its name, and signs out again.
  async #prove(host, password) {
    const client = await this.hostClient.signInToHost(host, password, this.clientOptions);
    try {
      let hostName = '';
      try { hostName = String((await client.session()).hostName || ''); } catch (_) { /* the name is a nicety */ }
      await client.signOut();
      return { hostName };
    } finally {
      client.close();
    }
  }

  #explain(error) {
    const code = error && typeof error.code === 'string' ? error.code : '';
    const said = {
      NOT_A_CODE: 'That is not a pairing code. Copy it from Settings › Network on the Meter Host.',
      NEWER_FORMAT: 'That pairing code comes from a newer DWM Control. Update this app first.',
      INCOMPLETE: 'The pairing code is incomplete. Copy all of it.',
      WRONG_KEY: 'The computer at that address is not the Meter Host this code belongs to. Nothing was sent to it.',
      WRONG_PASSWORD: 'Incorrect password.',
      TOO_OLD: 'The Meter Host runs an older DWM Control than this app can work with. Update it first.',
      UNREACHABLE: 'The Meter Host did not answer. Check that it is on, on this network, and that network access is turned on there.',
    };
    if (code === 'TOO_MANY_ATTEMPTS') return failure(code, error.message, { retryAfter: error.retryAfter });
    if (said[code]) return failure(code, said[code]);
    if (code === 'REFUSED' || code === 'SIGNED_OUT') return failure(code, error.message);
    return failure('FAILED', 'Pairing did not work.');
  }

  async #alone(work) {
    if (this.#busy) return failure('BUSY', 'Another Meter Host is being paired. Try again in a moment.');
    this.#busy = true;
    try { return await work(); } finally { this.#busy = false; }
  }

  // Whose pairing code this is, before any password is asked for: nothing is sent
  // anywhere and nothing is remembered. known says it is already paired (pairing again
  // only takes its new addresses and password).
  readCode(codeText) {
    let code;
    try {
      code = this.hostClient.parsePairingCode(codeText, { scheme: this.scheme, fallbackName: 'Meter Host' });
    } catch (error) {
      return this.#explain(error);
    }
    let own = null;
    try { own = this.ownKeyPin(); } catch (_) { own = null; }
    if (own && own === code.keyPin) return failure('SELF', 'That pairing code is this computer\'s own.');
    const known = this.hosts.find((h) => h.keyPin === code.keyPin);
    if (!known && this.hosts.length >= MAX_HOSTS) return failure('FULL', `No more than ${MAX_HOSTS} Meter Hosts can be paired.`);
    const { cleanName } = require('../host-client/pairing-code');
    return { success: true, id: code.keyPin, name: known ? known.name : cleanName(code.name, 'Meter Host'), known: Boolean(known) };
  }

  // Without a pairing code: which computer answers at this address? Its key and the
  // fingerprint of its certificate are read from the handshake and nothing else is sent.
  // The answer proves nothing by itself: the window shows the fingerprint, the user
  // compares it with the one on that computer's own screen, and only then is `code`
  // (a pairing code made from what was seen) given to pair(), which accepts that key alone.
  // Nothing is remembered here.
  lookAtAddress(addressText, portValue) {
    return this.#alone(async () => {
      const { isAddress, isPort } = require('../host-client/pairing-code');
      let address = typeof addressText === 'string' ? addressText.trim().slice(0, 300) : '';
      address = address.replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
      let port = Number(portValue);
      // "192.168.1.20:8380", as Settings › Network shows it. An IPv6 address has more colons.
      const withPort = /^([^:]+):([0-9]{1,5})$/.exec(address);
      if (withPort) { address = withPort[1]; port = Number(withPort[2]); }
      address = address.replace(/^\[(.*)\]$/, '$1');
      if (!isAddress(address)) return failure('BAD_ADDRESS', 'Type the address of the Meter Host, for example 192.168.1.20.');
      if (!isPort(port)) return failure('BAD_ADDRESS', 'Type the port of the Meter Host. It is 8380 unless it was changed there.');
      let seen;
      try {
        seen = await this.hostClient.lookAt({ address, port, timeoutMs: this.clientOptions.connectTimeoutMs, tlsConnect: this.clientOptions.tlsConnect });
      } catch (error) {
        if (error && error.code === 'UNREACHABLE') {
          return failure('UNREACHABLE', 'No Meter Host answered at that address. Check the address and the port, and that network access is turned on there with encryption on.');
        }
        return this.#explain(error);
      }
      let own = null;
      try { own = this.ownKeyPin(); } catch (_) { own = null; }
      if (own && own === seen.keyPin) return failure('SELF', 'That address is this computer\'s own.');
      const known = this.hosts.find((h) => h.keyPin === seen.keyPin);
      if (!known && this.hosts.length >= MAX_HOSTS) return failure('FULL', `No more than ${MAX_HOSTS} Meter Hosts can be paired.`);
      const code = `${this.scheme}://pair?v=1&k=${seen.keyPin}&p=${port}&a=${encodeURIComponent(address)}`;
      return { success: true, id: seen.keyPin, fingerprint: seen.fingerprint256, address, port, code, name: known ? known.name : null, known: Boolean(known) };
    });
  }

  // Pairs with the Meter Host a pairing code describes. Nothing is remembered unless the
  // Meter Host showed the code's key and accepted the password.
  pair(codeText, password) {
    return this.#alone(async () => {
      let code;
      try {
        code = this.hostClient.parsePairingCode(codeText, { scheme: this.scheme, fallbackName: 'Meter Host' });
      } catch (error) {
        return this.#explain(error);
      }
      if (!this.#checkPassword(password)) return failure('WRONG_PASSWORD', 'Type the password set on the Meter Host.');
      let own = null;
      try { own = this.ownKeyPin(); } catch (_) { own = null; }
      if (own && own === code.keyPin) return failure('SELF', 'That pairing code is this computer\'s own.');
      const known = this.hosts.find((h) => h.keyPin === code.keyPin);
      if (!known && this.hosts.length >= MAX_HOSTS) return failure('FULL', `No more than ${MAX_HOSTS} Meter Hosts can be paired.`);

      let proof;
      try {
        proof = await this.#prove(code, password);
      } catch (error) {
        return this.#explain(error);
      }

      const { cleanName } = require('../host-client/pairing-code');
      const host = known || { keyPin: code.keyPin, addedAt: this.now(), name: cleanName(code.name === 'Meter Host' ? proof.hostName : code.name, 'Meter Host'), sealed: null };
      host.port = code.port;
      host.addresses = code.addresses;
      this.#remember(host, password);
      if (!known) this.hosts.push(host);
      this.#save();
      return { success: true, host: this.#view(host), again: Boolean(known) };
    });
  }

  // A new password for a Meter Host that changed its own. Kept only if it works.
  setPassword(id, password) {
    return this.#alone(async () => {
      const host = this.hosts.find((h) => h.keyPin === id);
      if (!host) return failure('NO_HOST', 'That Meter Host is not paired.');
      if (!this.#checkPassword(password)) return failure('WRONG_PASSWORD', 'Type the password set on the Meter Host.');
      try {
        await this.#prove(host, password);
      } catch (error) {
        return this.#explain(error);
      }
      this.#remember(host, password);
      this.#save();
      return { success: true, host: this.#view(host) };
    });
  }

  rename(id, name) {
    const host = this.hosts.find((h) => h.keyPin === id);
    if (!host) return failure('NO_HOST', 'That Meter Host is not paired.');
    const { cleanName } = require('../host-client/pairing-code');
    const cleaned = cleanName(typeof name === 'string' ? name : '', '');
    if (!cleaned) return failure('BAD_NAME', 'Type a name.');
    host.name = cleaned;
    this.#save();
    return { success: true, host: this.#view(host) };
  }

  // Forgets a Meter Host and its password. Pairing again needs its code and password.
  forget(id) {
    // Not while a password is being checked: that check would finish against a Meter Host
    // that is no longer here.
    if (this.#busy) return failure('BUSY', 'A Meter Host is being paired. Try again in a moment.');
    const index = this.hosts.findIndex((h) => h.keyPin === id);
    if (index === -1) return failure('NO_HOST', 'That Meter Host is not paired.');
    this.hosts.splice(index, 1);
    this.#passwords.delete(id);
    this.#save();
    return { success: true };
  }
}

module.exports = { PairedHosts, FILE, MAX_HOSTS };
