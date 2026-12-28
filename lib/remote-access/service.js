// Owns remote access for one app: its saved settings and the server that follows them.
// The desktop app drives it from its settings window; a headless host from the command line.

const os = require('os');
const { createConfigStore } = require('./config');
const { hashPassword, validatePassword } = require('./auth');
const { listAccessAddresses } = require('./net-policy');

function describeStartError(error, port, appName) {
  if (error && error.code === 'EADDRINUSE') return `Port ${port} is already in use on this computer. Choose another port.`;
  if (error && error.code === 'EACCES') return `This computer does not allow ${appName} to use port ${port}. Choose another port.`;
  if (error && error.code === 'EADDRNOTAVAIL') return 'The chosen network address is not available on this computer.';
  if (error && error.code === 'ENOENT') return `Could not read the certificate files: ${error.message}`;
  if (error && /certificate|PEM|key/i.test(String(error.message))) return `The certificate could not be used: ${error.message}`;
  return (error && error.message) || 'The network server could not start.';
}

class RemoteAccessService {
  // options: { app, dataDir, hostName, defaultPort, log, serverOptions }
  //   app: the adapter described in README.md (channels, permissions, page files)
  constructor(options = {}) {
    if (!options.app) throw new Error('RemoteAccessService needs an app adapter');
    if (!options.dataDir) throw new Error('RemoteAccessService needs dataDir');
    this.app = options.app;
    this.appName = String(options.app.name || 'This app');
    this.dataDir = options.dataDir;
    this.hostName = options.hostName || os.hostname();
    this.log = options.log || (() => {});
    this.serverOptions = options.serverOptions || {};
    this.store = createConfigStore({ dataDir: this.dataDir, permissions: this.app.permissions, defaultPort: options.defaultPort });
    this.config = this.store.load();
    this.server = null;
    this.lastError = null;
    this._chain = Promise.resolve(); // start/stop/restart never overlap
  }

  // Passwords nobody should be able to pick: the app's own name in its obvious spellings.
  _refusedPasswords() {
    const name = this.appName.toLowerCase();
    const slug = name.replace(/[^a-z0-9]/g, '');
    return [name, slug, `${slug}1`, `${slug}123`];
  }

  _serial(task) {
    const run = this._chain.then(task, task);
    this._chain = run.catch(() => {});
    return run;
  }

  // Apply the saved settings (called once at startup).
  init() {
    return this._serial(() => this._sync());
  }

  async _sync({ restart = false } = {}) {
    const shouldRun = this.config.enabled && Boolean(this.config.password);

    if (this.server && (!shouldRun || restart)) {
      const server = this.server;
      this.server = null;
      await server.stop();
    }
    if (!shouldRun) {
      this.lastError = this.config.enabled && !this.config.password ? 'Set a password to turn on network access.' : null;
      return;
    }
    if (this.server) return;

    // Loaded only when network access is actually turned on: with it off, the app
    // carries no server code, no open port and no timers.
    const { WebServer } = require('./server');
    const server = new WebServer({
      app: this.app,
      getConfig: () => this.config,
      getTls: () => this._tlsMaterial(),
      hostName: this.hostName,
      log: this.log,
      ...this.serverOptions,
    });
    try {
      await server.start();
      this.server = server;
      this.lastError = null;
      this.log(`Network access is on, port ${server.port}${server.secure ? ' (https)' : ''}.`);
    } catch (error) {
      this.lastError = describeStartError(error, this.config.port, this.appName);
      this.log(`Network access could not start: ${this.lastError}`);
    }
  }

  // The certificate and key to encrypt with, or null when the owner turned encryption
  // off. Without files of the owner's own, this computer's certificate is used; it is
  // generated here on first use and never leaves the settings folder.
  _tlsMaterial() {
    if (!this.config.encrypt) return null;
    const { ensureCertificate, loadSuppliedCertificate } = require('./tls-cert');
    if (this.config.tlsCertPath && this.config.tlsKeyPath) {
      return loadSuppliedCertificate(this.config.tlsCertPath, this.config.tlsKeyPath);
    }
    const material = ensureCertificate(this.dataDir, { hostname: this.hostName, organization: this.appName });
    if (material.renewed) this.log('Network access: renewed this computer\'s certificate (same key).');
    else if (material.generated) this.log('Network access: created this computer\'s certificate.');
    return material;
  }

  // What the owner sees in Settings > Network. Never includes the password hash or any key.
  getState() {
    const view = this.store.publicView(this.config);
    const status = this.server ? this.server.status() : { running: false, port: 0, secure: view.encrypt, sessions: 0, clients: 0, certificate: null };
    const addresses = status.running ? listAccessAddresses({ port: status.port, secure: status.secure, hostname: this.hostName }) : [];
    return {
      remote: false,
      config: view,
      status: {
        ...status,
        error: this.lastError,
        addresses,
        pairing: this._pairing(status, addresses),
      },
    };
  }

  // What a phone app scans to pair with this computer: where it is and the fingerprint
  // of its key, so the app can recognise it without a certificate warning. Never the
  // password. Only for an app that names a pairing scheme, and only when encrypted:
  // without a certificate there is nothing to recognise the computer by.
  //   <scheme>://pair?v=1&k=<key fingerprint>&p=<port>&a=<address>...&n=<name>
  _pairing(status, addresses) {
    const scheme = this.app.pairingScheme;
    const keyPin = status.certificate && status.certificate.keyPin;
    if (!scheme || !/^[a-z][a-z0-9+.-]*$/.test(scheme) || !status.running || !status.secure || !keyPin || !addresses.length) return null;
    const hosts = addresses.map((address) => {
      try { return new URL(address.url).hostname; } catch (_) { return null; }
    }).filter(Boolean).slice(0, 6);
    const query = [
      'v=1', `k=${keyPin}`, `p=${status.port}`,
      ...hosts.map((host) => `a=${encodeURIComponent(host)}`),
      `n=${encodeURIComponent(String(this.hostName || '').slice(0, 48))}`,
    ].join('&');
    const code = `${scheme}://pair?${query}`;
    if (this._pairingMemo && this._pairingMemo.code === code) return this._pairingMemo;
    try {
      const { encodeQr } = require('./qr');
      const qr = encodeQr(code);
      this._pairingMemo = { code, qr: { size: qr.size, rows: qr.rows } };
    } catch (_) {
      this._pairingMemo = { code, qr: null }; // too long to draw; the code can still be typed
    }
    return this._pairingMemo;
  }

  // patch: { enabled?, port?, encrypt?, permissions?, allowPublicAddresses?, allowedHosts?, bindAddress?, tlsCertPath?, tlsKeyPath? }
  update(patch = {}) {
    return this._serial(async () => {
      const next = { ...this.config };
      let restart = false;

      if (Object.prototype.hasOwnProperty.call(patch, 'port')) {
        const raw = Number.parseInt(patch.port, 10);
        if (!Number.isInteger(raw) || raw < 1024 || raw > 65535) {
          return { ...this.getState(), error: 'Choose a port from 1024 to 65535.' };
        }
        if (raw !== next.port) { next.port = raw; restart = true; }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'encrypt') && (patch.encrypt !== false) !== next.encrypt) {
        next.encrypt = patch.encrypt !== false;
        restart = true;
      }
      for (const key of ['bindAddress', 'tlsCertPath', 'tlsKeyPath']) {
        if (Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== next[key]) {
          next[key] = patch[key];
          restart = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(patch, 'allowPublicAddresses')) next.allowPublicAddresses = patch.allowPublicAddresses === true;
      if (Object.prototype.hasOwnProperty.call(patch, 'allowedHosts')) next.allowedHosts = patch.allowedHosts;

      let permissionsChanged = false;
      if (patch.permissions && typeof patch.permissions === 'object') {
        const merged = this.app.permissions.normalize({ ...next.permissions, ...patch.permissions });
        permissionsChanged = this.app.permissions.changed(merged, next.permissions);
        next.permissions = merged;
      }

      if (Object.prototype.hasOwnProperty.call(patch, 'enabled')) {
        if (patch.enabled === true && !next.password) {
          return { ...this.getState(), error: 'Set a password before turning on network access.' };
        }
        next.enabled = patch.enabled === true;
      }

      this.config = this.store.save(next);
      await this._sync({ restart });
      if (permissionsChanged && this.server) this.server.notifyPermissionsChanged();
      return this.getState();
    });
  }

  // Sets or changes the password. Every browser is signed out.
  setPassword(password) {
    return this._serial(async () => {
      const rules = { alsoRefuse: this._refusedPasswords() };
      const problem = validatePassword(password, rules);
      if (problem) return { ...this.getState(), error: problem };
      const record = await hashPassword(password, rules);
      this.config = this.store.save({ ...this.config, password: record });
      if (this.server) this.server.signOutAll();
      await this._sync();
      return this.getState();
    });
  }

  signOutAll() {
    if (this.server) this.server.signOutAll();
    return this.getState();
  }

  // Send an event to every connected browser.
  broadcast(channel, payload) {
    if (this.server) this.server.broadcast(channel, payload);
  }

  dispose() {
    return this._serial(async () => {
      if (!this.server) return;
      const server = this.server;
      this.server = null;
      await server.stop();
    });
  }
}

module.exports = { RemoteAccessService, describeStartError };
