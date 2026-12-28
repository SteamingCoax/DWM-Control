// The remote-access server: serves an app's own interface to browsers on the local
// network and carries their requests to the app. Pure Node (net/http/https), no
// dependencies, and nothing in it is specific to one app: the app is an "adapter" object
// (see README.md in this folder) that says which channels exist, which permission each
// one needs, and where the interface's files are.
//
//   GET  /login, /web/login.*      sign-in page (the only pages served without a session)
//   POST /api/login, /api/logout   session cookie in, session cookie out
//   GET  /api/session              who am I, what may I do
//   GET  /api/events?client=<id>   server-sent events: whatever the app sends a client
//   POST /api/rpc/<channel>        the same channels the desktop window uses over IPC
//   POST /api/upload/<name>        a file chosen in the browser, for an upload the app declares
//   GET  /...                      the interface itself
//
// Rules applied to every request, in order: the caller's address must be on a private
// network (unless the owner allowed public addresses), the Host header must name this
// machine, everything except the sign-in page needs a session, anything that changes
// state must come from this server's own pages, and a channel that needs a permission
// is refused unless the owner granted it.
//
// Connections are encrypted (HTTPS) unless the owner turned that off. One port serves
// both cases: a browser that arrives speaking plain HTTP on an encrypted server is sent
// to the https address instead of being left with a broken page.

const http = require('http');
const https = require('https');
const net = require('net');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { verifyPassword, LoginLimiter, SessionStore } = require('./auth');
const {
  normalizeAddress, isPrivateAddress, isAllowedHost, isSameOriginRequest, throttleKey,
} = require('./net-policy');

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const CHANNEL_RE = /^[A-Za-z][A-Za-z0-9:._-]{0,63}$/;
const UPLOAD_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;

const LIMITS = {
  loginBody: 4 * 1024,
  rpcBody: 256 * 1024,
  rpcLargeBody: 10 * 1024 * 1024,   // for the channels an app marks as carrying large data
  maxClients: 16,
  maxConnections: 256,
  clientGraceMs: 15000,             // how long a browser may be disconnected before its ports are released
  eventBacklog: 256,                // events replayed to a browser that reconnects
  eventBufferBytes: 2 * 1024 * 1024,
  heartbeatMs: 15000,
  sweepMs: 30000,
  loginFailDelayMs: 400,
  // Deadlines that stop a slow or silent connection from tying the server up.
  firstByteMs: 10000,               // say something after connecting
  handshakeMs: 10000,               // finish the TLS handshake
  headersMs: 15000,                 // finish sending a request's headers
  bodyMs: 30000,                    // finish sending a request's body
  uploadBodyMs: 120000,             // ... or an uploaded file
  keepAliveMs: 10000,               // idle time between requests on one connection
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

// Stricter than the page's own <meta> policy: the app has no inline scripts or inline
// event handlers, so none are allowed here. (Its styles do use style attributes.)
const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
  + "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";
const STRICT_CSP = "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; "
  + "frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'";

const CLIENT_DIR = path.join(__dirname, 'client');
const PUBLIC_FILES = {
  '/web/login.css': path.join(CLIENT_DIR, 'login.css'),
  '/web/login.js': path.join(CLIENT_DIR, 'login.js'),
};
// The browser side of this module: transport, notices, sign out. Every app page gets it.
const CLIENT_FILES = {
  '/web/remote-client.js': path.join(CLIENT_DIR, 'remote-client.js'),
  '/web/remote-client.css': path.join(CLIENT_DIR, 'remote-client.css'),
};

function escapeHtml(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function hasRepeatedHost(req) {
  let seen = 0;
  const raw = req.rawHeaders || [];
  for (let i = 0; i < raw.length; i += 2) {
    if (String(raw[i]).toLowerCase() === 'host' && ++seen > 1) return true;
  }
  return false;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseCookies(header) {
  const out = {};
  if (typeof header !== 'string' || header.length > 4096) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (!name || Object.prototype.hasOwnProperty.call(out, name)) continue;
    out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

// Reads a request body of at most `limit` bytes.
//
// A body that turns out too large is still read to its end (and thrown away, not kept),
// because a sender that is cut off mid-upload sees a broken connection instead of the
// "too large" answer. That courtesy has its own ceiling: past `drainLimit` the answer is
// sent at once and the connection is closed.
function readBody(req, limit, deadlineMs = 30000) {
  return new Promise((resolve, reject) => {
    const drainLimit = limit + Math.max(limit * 8, 1024 * 1024);
    const tooLarge = (hangUp) => {
      const error = new HttpError(413, 'Request is too large');
      error.hangUp = hangUp;
      return error;
    };
    const declared = Number.parseInt(req.headers['content-length'], 10);
    if (Number.isFinite(declared) && declared > drainLimit) {
      reject(tooLarge(true));
      return;
    }
    let chunks = [];
    let size = 0;
    let over = false;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) reject(error); else resolve(value);
    };
    // A body that trickles in must not hold a connection open indefinitely.
    const timer = setTimeout(() => {
      finish(new HttpError(408, 'Request took too long'));
      req.destroy();
    }, deadlineMs);
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size <= limit) {
        chunks.push(chunk);
        return;
      }
      over = true;
      chunks = [];
      if (size > drainLimit) finish(tooLarge(true));
    });
    req.on('end', () => finish(over ? tooLarge(false) : null, over ? null : Buffer.concat(chunks)));
    req.on('error', (error) => finish(error));
    req.on('aborted', () => finish(new HttpError(400, 'Request aborted')));
  });
}

class WebServer {
  // options: { app, getConfig, getTls, hostName, log, now, limits }
  constructor(options = {}) {
    const app = options.app;
    if (!app || typeof app.invoke !== 'function' || typeof app.hasChannel !== 'function') {
      throw new Error('WebServer needs an app adapter');
    }
    if (!app.permissions || typeof app.permissions.effective !== 'function') throw new Error('The app adapter needs a permission set');
    if (!app.page || !app.page.root) throw new Error('The app adapter needs page.root');
    if (typeof options.getConfig !== 'function') throw new Error('WebServer needs getConfig');
    this.app = app;
    this.appName = String(app.name || 'This app');
    this.getConfig = options.getConfig;
    this.staticRoot = path.resolve(app.page.root);
    this.hostName = options.hostName || '';
    this.log = options.log || (() => {});
    this.now = options.now || (() => Date.now());
    this.limits = { ...LIMITS, ...(options.limits || {}) };

    this.sessions = new SessionStore({ now: this.now, ...(options.sessionOptions || {}) });
    this.sessions.onDestroyed = (sessionId) => this._dropSessionClients(sessionId);
    this.limiter = new LoginLimiter({ ...(options.now ? { now: options.now } : {}), ...(options.limiterOptions || {}) });

    /** @type {Map<string, object>} */
    this.clients = new Map();
    // getTls() -> { cert, key, fingerprint256, validTo } when connections are to be encrypted.
    this.getTls = typeof options.getTls === 'function' ? options.getTls : null;
    this.server = null;       // the listening socket; hands each connection to one of the two below
    this.appServer = null;    // serves the app (https, or http when encryption is off)
    this.redirectServer = null; // answers plain http on an encrypted server
    this.secure = false;
    this.tls = null;
    this.port = 0;
    this.sockets = new Set();
    this.deadlines = new WeakMap();
    this._sweepTimer = null;
    this._staticIndex = null;
    this._fileCache = new Map();
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  async start() {
    if (this.server) return this.address();
    const config = this.getConfig();
    if (!config.password) throw new Error('Set a password before turning on network access.');

    const handler = (req, res) => this._onRequest(req, res);
    const tls = this.getTls ? this.getTls() : null;
    if (tls) {
      this.appServer = https.createServer({
        cert: tls.cert,
        key: tls.key,
        minVersion: 'TLSv1.2',
        handshakeTimeout: this.limits.handshakeMs,
      }, handler);
      this.redirectServer = http.createServer((req, res) => this._redirectToHttps(req, res));
      this.secure = true;
      this.tls = { fingerprint256: tls.fingerprint256, keyPin: tls.keyPin || null, validTo: tls.validTo, generated: tls.generated !== false };
    } else {
      this.appServer = http.createServer(handler);
      this.redirectServer = null;
      this.secure = false;
      this.tls = null;
    }

    for (const inner of [this.appServer, this.redirectServer]) {
      if (!inner) continue;
      inner.keepAliveTimeout = this.limits.keepAliveMs;
      inner.maxRequestsPerSocket = 1000;
      inner.on('request', (req, res) => this._trackRequest(req, res));
      inner.on('clientError', (_error, socket) => {
        if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      });
      inner.on('tlsClientError', (_error, socket) => socket.destroy());
    }
    // A decrypted connection gets its own deadline for the first request.
    if (this.secure) {
      this.appServer.on('secureConnection', (socket) => {
        this._armDeadline(socket, this.limits.headersMs);
        socket.on('close', () => this._clearDeadline(socket));
      });
    }

    const server = net.createServer((socket) => this._onConnection(socket));
    server.maxConnections = this.limits.maxConnections;

    await new Promise((resolve, reject) => {
      const onError = (error) => { server.removeListener('listening', onListening); reject(error); };
      const onListening = () => { server.removeListener('error', onError); resolve(); };
      server.once('error', onError);
      server.once('listening', onListening);
      if (config.bindAddress) server.listen(config.port, config.bindAddress);
      else server.listen(config.port);
    });

    server.on('error', (error) => this.log(`Network server error: ${error.message}`));
    this.server = server;
    this.port = server.address().port;
    this._sweepTimer = setInterval(() => this._sweep(), this.limits.sweepMs);
    if (typeof this._sweepTimer.unref === 'function') this._sweepTimer.unref();
    return this.address();
  }

  // Every new connection: look at its first byte to tell TLS from plain HTTP, then
  // hand it to the matching server. A connection that says nothing is dropped.
  _onConnection(socket) {
    this.sockets.add(socket);
    socket.on('close', () => { this.sockets.delete(socket); this._clearDeadline(socket); });
    socket.on('error', () => socket.destroy());
    socket.setNoDelay(true);
    this._armDeadline(socket, this.limits.firstByteMs);

    socket.once('data', (first) => {
      socket.pause();
      const isTls = first[0] === 0x16; // TLS handshake record
      let target;
      if (this.secure) target = isTls ? this.appServer : this.redirectServer;
      else target = isTls ? null : this.appServer;
      if (!target || !this.server) {
        socket.destroy();
        return;
      }
      // Plain connections: the headers of the first request are due. Encrypted ones are
      // timed by the handshake timeout, then by 'secureConnection' above.
      if (isTls) this._clearDeadline(socket);
      else this._armDeadline(socket, this.limits.headersMs);
      socket.unshift(first);
      target.emit('connection', socket);
      process.nextTick(() => socket.resume());
    });
  }

  _armDeadline(socket, ms) {
    this._clearDeadline(socket);
    const timer = setTimeout(() => socket.destroy(), ms);
    if (typeof timer.unref === 'function') timer.unref();
    this.deadlines.set(socket, timer);
  }

  _clearDeadline(socket) {
    const timer = this.deadlines.get(socket);
    if (timer) {
      clearTimeout(timer);
      this.deadlines.delete(socket);
    }
  }

  // Headers arrived in time. When the response is done, the next request on the same
  // connection gets a fresh deadline (idle time plus time to send its headers).
  _trackRequest(req, res) {
    const socket = req.socket;
    this._clearDeadline(socket);
    res.once('close', () => {
      if (!socket.destroyed) this._armDeadline(socket, this.limits.keepAliveMs + this.limits.headersMs);
    });
  }

  // Plain HTTP on an encrypted server: point the browser at the https address.
  _redirectToHttps(req, res) {
    const config = this.getConfig();
    const address = normalizeAddress(req.socket.remoteAddress);
    res.setHeader('Connection', 'close');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const hostOk = !hasRepeatedHost(req) && isAllowedHost(req.headers.host, { allowedHosts: config.allowedHosts, hostname: this.hostName || undefined });
    const addressOk = config.allowPublicAddresses || isPrivateAddress(address);
    const pathOk = typeof req.url === 'string' && req.url.startsWith('/') && !req.url.startsWith('//') && req.url.length <= 2048;
    req.resume();
    if (!hostOk || !addressOk || (req.method !== 'GET' && req.method !== 'HEAD')) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(`${this.appName} uses an encrypted connection. Use an address that starts with https://\n`);
      return;
    }
    res.statusCode = 308;
    res.setHeader('Location', `https://${req.headers.host}${pathOk ? req.url : '/'}`);
    res.end();
  }

  async stop() {
    const server = this.server;
    if (!server) return;
    this.server = null;
    if (this._sweepTimer) { clearInterval(this._sweepTimer); this._sweepTimer = null; }
    this.sessions.destroyAll();
    for (const clientId of [...this.clients.keys()]) await this._removeClient(clientId);
    await new Promise((resolve) => {
      server.close(() => resolve());
      for (const socket of this.sockets) socket.destroy();
    });
    this.sockets.clear();
    this.appServer = null;
    this.redirectServer = null;
    this._fileCache.clear();
    this._staticIndex = null;
  }

  get running() {
    return Boolean(this.server);
  }

  address() {
    return this.server ? { port: this.port, secure: this.secure } : null;
  }

  // Sign every browser out (password changed, access turned off, or the owner asked).
  signOutAll() {
    this.sessions.destroyAll();
  }

  status() {
    return {
      running: this.running,
      port: this.port,
      secure: this.secure,
      sessions: this.sessions.size,
      clients: [...this.clients.values()].filter((c) => c.stream).length,
      certificate: this.tls,
    };
  }

  // Tell signed-in browsers that what they may do has changed.
  notifyPermissionsChanged() {
    const permissions = this._permissions();
    for (const client of this.clients.values()) this._sendToClient(client, 'remote-permissions', permissions);
  }

  // Send an event to every connected browser (for apps whose events are not per client).
  broadcast(channel, payload) {
    for (const client of this.clients.values()) this._sendToClient(client, channel, payload);
  }

  _permissions() {
    return this.app.permissions.effective(this.getConfig().permissions);
  }

  // ─── Request handling ──────────────────────────────────────────────────────

  _onRequest(req, res) {
    this._handle(req, res).catch((error) => {
      const status = error instanceof HttpError ? error.status : 500;
      if (!(error instanceof HttpError)) this.log(`Network request failed: ${error && error.message}`);
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error && error.hangUp) {
        // Far too much is on its way: answer, then stop listening to it.
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.socket.destroy());
      }
      this._json(res, status, { ok: false, error: error instanceof HttpError ? error.message : 'Internal error' });
    });
  }

  async _handle(req, res) {
    const config = this.getConfig();
    const address = normalizeAddress(req.socket.remoteAddress);
    this._securityHeaders(res);

    if (!config.allowPublicAddresses && !isPrivateAddress(address)) {
      throw new HttpError(403, 'Connections are only accepted from the local network.');
    }
    if (!isAllowedHost(req.headers.host, { allowedHosts: config.allowedHosts, hostname: this.hostName || undefined })) {
      throw new HttpError(403, `This address is not allowed for ${this.appName}.`);
    }
    // Node keeps the first Host header and drops the rest. No browser sends two, so a
    // request that does is refused rather than judged on only one of them.
    if (hasRepeatedHost(req)) throw new HttpError(400, 'Bad request');
    if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url.length > 2048) {
      throw new HttpError(400, 'Bad request');
    }

    let url;
    try { url = new URL(req.url, 'http://host.invalid'); } catch (_) { throw new HttpError(400, 'Bad request'); }
    const pathname = url.pathname;
    const method = req.method;

    if (method !== 'GET' && method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      throw new HttpError(405, 'Method not allowed');
    }

    const session = this._sessionFor(req);

    // ── Open to everyone on the network: the sign-in page ──────────────────
    if (method === 'GET' && pathname === '/login') {
      if (session) return this._redirect(res, '/');
      return this._sendCached(req, res, this._loginPage(), STRICT_CSP);
    }
    if (method === 'GET' && Object.prototype.hasOwnProperty.call(PUBLIC_FILES, pathname)) {
      return this._sendFile(req, res, PUBLIC_FILES[pathname], { csp: STRICT_CSP });
    }
    if (method === 'GET' && (pathname === '/favicon.ico' || pathname === '/web/icon.png')) {
      if (!this.app.page.icon) throw new HttpError(404, 'Not found');
      return this._sendFile(req, res, this.app.page.icon, { csp: STRICT_CSP });
    }
    if (method === 'POST' && pathname === '/api/login') return this._login(req, res, address);

    // ── Everything else needs a session ─────────────────────────────────────
    if (!session) {
      if (pathname.startsWith('/api/')) throw new HttpError(401, 'Sign in required');
      if (method === 'GET') return this._redirect(res, '/login');
      throw new HttpError(401, 'Sign in required');
    }

    if (method === 'POST') {
      this._requireOwnPage(req);
      if (pathname === '/api/logout') return this._logout(req, res, session);
      if (pathname.startsWith('/api/rpc/')) return this._rpc(req, res, session, pathname.slice('/api/rpc/'.length));
      if (pathname.startsWith('/api/upload/')) return this._upload(req, res, session, pathname.slice('/api/upload/'.length), url);
      throw new HttpError(404, 'Not found');
    }

    if (pathname === '/api/session') return this._sessionInfo(res);
    if (pathname === '/api/events') return this._events(req, res, session, url);
    if (pathname.startsWith('/api/')) throw new HttpError(404, 'Not found');
    return this._static(req, res, pathname);
  }

  _securityHeaders(res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), usb=(), serial=()');
    res.setHeader('Cache-Control', 'no-store');
    // No Strict-Transport-Security: it would apply to every other service on this host
    // name, on any port. The session cookie is Secure and plain http is redirected instead.
  }

  // On an encrypted server the __Host- prefix makes the browser itself refuse the cookie
  // unless it is Secure, host-only and for the whole site.
  _cookieName() {
    const slug = this.appName.toLowerCase().replace(/[^a-z0-9]/g, '') || 'app';
    return `${this.secure ? '__Host-' : ''}${slug}_session_${this.port}`;
  }

  _sessionFor(req) {
    const token = parseCookies(req.headers.cookie)[this._cookieName()];
    return token ? this.sessions.get(token) : null;
  }

  // State-changing requests must come from this server's own pages: a matching Origin,
  // and a header that a cross-site form or image cannot set.
  _requireOwnPage(req) {
    if (!isSameOriginRequest(req.headers, { secure: this.secure })) throw new HttpError(403, 'Cross-site request refused');
    if (req.headers['x-remote-request'] !== '1') throw new HttpError(403, 'Cross-site request refused');
  }

  // ─── Sign in / out ─────────────────────────────────────────────────────────

  async _login(req, res, address) {
    this._requireOwnPage(req);
    const config = this.getConfig();
    if (!config.password) throw new HttpError(503, 'No password is set on the host.');

    const caller = throttleKey(address);
    const gate = this.limiter.check(caller);
    if (!gate.allowed) {
      const seconds = Math.max(1, Math.ceil(gate.retryAfterMs / 1000));
      res.setHeader('Retry-After', String(seconds));
      return this._json(res, 429, { ok: false, error: `Too many attempts. Try again in ${seconds} seconds.`, retryAfter: seconds });
    }

    // Read the request first, then wait for a turn: password checks run one at a time
    // (see LoginLimiter), and a slow sender must not hold the turn while it dawdles.
    const body = await this._readJson(req, this.limits.loginBody);
    let release;
    try {
      release = await this.limiter.acquire();
    } catch (_) {
      res.setHeader('Retry-After', '2');
      return this._json(res, 429, { ok: false, error: 'Too many sign-ins at once. Try again in a moment.', retryAfter: 2 });
    }
    let ok = false;
    try {
      // Guesses sent side by side all passed the check above before any of them had
      // failed. By the time each gets its turn the earlier ones have been counted.
      if (this.limiter.isLocked(caller)) {
        const seconds = Math.max(1, Math.ceil(this.limiter.check(caller).retryAfterMs / 1000));
        res.setHeader('Retry-After', String(seconds));
        return this._json(res, 429, { ok: false, error: `Too many attempts. Try again in ${seconds} seconds.`, retryAfter: seconds });
      }
      ok = await verifyPassword(body && body.password, config.password);
      if (!ok) this.limiter.fail(caller);
    } finally {
      release();
    }

    if (!ok) {
      this.log(`Network access: failed sign-in from ${address}`);
      await new Promise((resolve) => setTimeout(resolve, this.limits.loginFailDelayMs));
      return this._json(res, 401, { ok: false, error: 'Incorrect password.' });
    }

    this.limiter.succeed(caller);
    const { token } = this.sessions.create({ address, userAgent: String(req.headers['user-agent'] || '').slice(0, 200) });
    res.setHeader('Set-Cookie', this._cookie(token, Math.floor(this.sessions.absoluteMs / 1000)));
    this.log(`Network access: signed in from ${address}`);
    return this._json(res, 200, { ok: true, ...this._apiNumber() });
  }

  _cookie(value, maxAgeSeconds) {
    const parts = [`${this._cookieName()}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${maxAgeSeconds}`];
    if (this.secure) parts.push('Secure');
    return parts.join('; ');
  }

  async _logout(req, res, session) {
    req.resume();
    this.sessions.destroy(session.id);
    res.setHeader('Set-Cookie', this._cookie('', 0));
    return this._json(res, 200, { ok: true });
  }

  // The app's API number, for a client that is not the app's own page (a phone app)
  // and so may be older or newer than this computer's version.
  _apiNumber() {
    return Number.isInteger(this.app.apiVersion) ? { api: this.app.apiVersion } : {};
  }

  _sessionInfo(res) {
    return this._json(res, 200, {
      ok: true,
      remote: true,
      ...this._apiNumber(),
      app: this.appName,
      version: this.app.version || '',
      hostName: this.hostName,
      secure: this.secure,
      permissions: this._permissions(),
    });
  }

  // ─── Clients (one per open browser tab) ────────────────────────────────────

  _clientFor(session, rawId) {
    if (typeof rawId !== 'string' || !CLIENT_ID_RE.test(rawId)) throw new HttpError(400, 'Invalid client id');
    const clientId = `web:${rawId}`;
    let client = this.clients.get(clientId);
    if (client) {
      if (client.sessionId !== session.id) throw new HttpError(403, 'Client belongs to another session');
      return client;
    }
    if (this.clients.size >= this.limits.maxClients && !this._recycleSlot()) throw new HttpError(503, 'Too many browsers are connected.');

    client = {
      id: clientId,
      sessionId: session.id,
      epoch: crypto.randomBytes(8).toString('hex'), // lets a browser notice the server forgot it
      stream: null,
      heartbeat: null,
      graceTimer: null,
      nextEventId: 1,
      backlog: [],
    };
    this.clients.set(clientId, client);
    if (typeof this.app.attachClient === 'function') {
      this.app.attachClient(clientId, {
        isLocal: false,
        getPermissions: () => this.getConfig().permissions,
        send: (channel, payload) => this._sendToClient(client, channel, payload),
      });
    }
    this._startGrace(client); // released again if its event stream never connects
    return client;
  }

  _contextFor(client) {
    return {
      clientId: client.id,
      remote: true,
      getPermissions: () => this.getConfig().permissions,
      send: (channel, payload) => this._sendToClient(client, channel, payload),
    };
  }

  // Every slot is taken. A tab that has gone away keeps its slot for a short while in
  // case it is only reconnecting; when a new tab needs the room, the tab that has been
  // gone longest gives its slot up now instead of the newcomer being turned away (a page
  // reloaded many times in a row would otherwise lock every browser out until the old
  // slots ran out). A tab that is connected is never dropped.
  _recycleSlot() {
    let longestGone = null;
    for (const client of this.clients.values()) {
      if (client.stream) continue;
      if (!longestGone || client.goneOrder < longestGone.goneOrder) longestGone = client;
    }
    if (!longestGone) return false;
    this._removeClient(longestGone.id).catch(() => {}); // leaves the table at once; its ports are released behind it
    return true;
  }

  _startGrace(client) {
    client.goneOrder = this._goneCount = (this._goneCount || 0) + 1; // without a stream from now on
    if (client.graceTimer) clearTimeout(client.graceTimer);
    client.graceTimer = setTimeout(() => {
      client.graceTimer = null;
      if (!client.stream) this._removeClient(client.id).catch(() => {});
    }, this.limits.clientGraceMs);
    if (typeof client.graceTimer.unref === 'function') client.graceTimer.unref();
  }

  async _removeClient(clientId) {
    const client = this.clients.get(clientId);
    if (!client) return;
    this.clients.delete(clientId);
    if (client.graceTimer) { clearTimeout(client.graceTimer); client.graceTimer = null; }
    this._closeStream(client);
    try {
      if (typeof this.app.detachClient === 'function') await this.app.detachClient(clientId);
    } catch (error) {
      this.log(`Could not release ${clientId}: ${error && error.message}`);
    }
  }

  _dropSessionClients(sessionId) {
    for (const client of [...this.clients.values()]) {
      if (client.sessionId === sessionId) this._removeClient(client.id).catch(() => {});
    }
  }

  _closeStream(client) {
    if (client.heartbeat) { clearInterval(client.heartbeat); client.heartbeat = null; }
    const stream = client.stream;
    client.stream = null;
    if (stream && !stream.writableEnded) {
      try { stream.end(); } catch (_) { /* already gone */ }
    }
  }

  _sendToClient(client, channel, payload) {
    if (!this.clients.has(client.id)) return;
    const event = { id: client.nextEventId++, text: `event: ${channel}\ndata: ${JSON.stringify(payload === undefined ? null : payload)}\n\n` };
    client.backlog.push(event);
    if (client.backlog.length > this.limits.eventBacklog) client.backlog.shift();
    this._writeEvent(client, event);
  }

  _writeEvent(client, event) {
    const stream = client.stream;
    if (!stream || stream.writableEnded || stream.destroyed) return;
    // A browser that stopped reading must not grow the server's memory without bound.
    if (stream.writableLength > this.limits.eventBufferBytes) {
      this._closeStream(client);
      this._startGrace(client);
      return;
    }
    stream.write(`id: ${event.id}\n${event.text}`);
  }

  _events(req, res, session, url) {
    const client = this._clientFor(session, url.searchParams.get('client'));
    if (client.graceTimer) { clearTimeout(client.graceTimer); client.graceTimer = null; }
    this._closeStream(client); // a reconnect replaces the previous stream

    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store, no-transform');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    res.write('retry: 1500\n\n');

    client.stream = res;

    // Replay what this browser missed while it was reconnecting.
    const lastId = Number.parseInt(req.headers['last-event-id'], 10);
    if (Number.isFinite(lastId)) {
      for (const event of client.backlog) {
        if (event.id > lastId) this._writeEvent(client, event);
      }
    }
    this._sendToClient(client, 'remote-ready', {
      epoch: client.epoch,
      permissions: this._permissions(),
    });

    client.heartbeat = setInterval(() => {
      if (client.stream === res && !res.writableEnded) {
        res.write(': ping\n\n');
        this.sessions.touchById(client.sessionId);
      }
    }, this.limits.heartbeatMs);
    if (typeof client.heartbeat.unref === 'function') client.heartbeat.unref();

    const onGone = () => {
      if (client.stream !== res) return;
      if (client.heartbeat) { clearInterval(client.heartbeat); client.heartbeat = null; }
      client.stream = null;
      if (this.clients.has(client.id)) this._startGrace(client);
    };
    res.on('close', onGone);
    res.on('error', onGone);
  }

  // ─── Calls ─────────────────────────────────────────────────────────────────

  async _readJson(req, limit) {
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') {
      req.resume();
      throw new HttpError(415, 'Expected application/json');
    }
    const buffer = await readBody(req, limit, this.limits.bodyMs);
    if (buffer.length === 0) return {};
    try {
      return JSON.parse(buffer.toString('utf8'));
    } catch (_) {
      throw new HttpError(400, 'Malformed JSON');
    }
  }

  async _rpc(req, res, session, channel) {
    if (!CHANNEL_RE.test(channel) || !this.app.hasChannel(channel)) {
      req.resume();
      throw new HttpError(404, 'Unknown channel');
    }
    const client = this._clientFor(session, req.headers['x-remote-client']);
    if (!client.stream) this._startGrace(client); // still alive while its event stream reconnects
    const large = typeof this.app.isLargeChannel === 'function' && this.app.isLargeChannel(channel);
    const body = await this._readJson(req, large ? this.limits.rpcLargeBody : this.limits.rpcBody);
    const args = Array.isArray(body && body.args) ? body.args.slice(0, 8) : [];

    // The owner's switches, checked here for every app; the app may check again.
    const needed = typeof this.app.channelPermission === 'function' ? this.app.channelPermission(channel) : null;
    if (needed && !this.app.permissions.isAllowed(this.getConfig().permissions, needed)) {
      const error = this.app.permissions.refusalMessage(needed);
      const shape = typeof this.app.channelRefusal === 'function' ? this.app.channelRefusal(channel) : 'throw';
      if (shape === 'result') return this._json(res, 200, { ok: true, result: { success: false, error, output: '', notAllowed: true } });
      return this._json(res, 200, { ok: false, error, notAllowed: true });
    }

    try {
      const result = await this.app.invoke(channel, this._contextFor(client), ...args);
      return this._json(res, 200, { ok: true, result: result === undefined ? null : result });
    } catch (error) {
      // The desktop bridge rejects the call here; the browser bridge does the same.
      return this._json(res, 200, {
        ok: false,
        error: String((error && error.message) || 'Request failed'),
        notAllowed: Boolean(error && error.code === 'NOT_ALLOWED'),
      });
    }
  }

  // A file chosen in the browser, for one of the uploads the app declares:
  //   app.uploads[name] = { maxBytes, permission, deadlineMs, handle(fileName, buffer, ctx) }
  async _upload(req, res, session, name, url) {
    const uploads = this.app.uploads || {};
    const upload = UPLOAD_NAME_RE.test(name) && Object.prototype.hasOwnProperty.call(uploads, name) ? uploads[name] : null;
    if (!upload) {
      req.resume();
      throw new HttpError(404, 'Not found');
    }
    const client = this._clientFor(session, req.headers['x-remote-client']);
    const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/octet-stream') {
      req.resume();
      throw new HttpError(415, 'Expected application/octet-stream');
    }
    if (upload.permission && !this.app.permissions.isAllowed(this.getConfig().permissions, upload.permission)) {
      req.resume();
      return this._json(res, 200, { ok: false, notAllowed: true, error: this.app.permissions.refusalMessage(upload.permission) });
    }
    const buffer = await readBody(req, upload.maxBytes, upload.deadlineMs || this.limits.uploadBodyMs);
    try {
      const result = await upload.handle(String(url.searchParams.get('name') || '').slice(0, 255), buffer, this._contextFor(client));
      return this._json(res, 200, { ok: true, result: result === undefined ? null : result });
    } catch (error) {
      return this._json(res, 200, { ok: false, error: String((error && error.message) || 'The file was not accepted') });
    }
  }

  // ─── Files ─────────────────────────────────────────────────────────────────

  // Which of the app's files may be served. Two ways, chosen by the app:
  //   page.mode 'referenced' (default): only what the index page itself refers to, plus
  //     the listed asset folders. Right for a page built from plain <script> tags.
  //   page.mode 'directory': anything under page.root with an allowed extension. Right
  //     for a page whose scripts import each other; page.root must then hold nothing but
  //     browser code.
  // Either way: never a hidden file, never anything outside page.root, never an
  // extension that is not on the list.
  _buildStaticIndex() {
    const page = this.app.page;
    const indexPath = path.join(this.staticRoot, page.index || 'index.html');
    const html = fs.readFileSync(indexPath, 'utf8');
    const files = new Map();
    const inside = (abs) => abs.startsWith(this.staticRoot + path.sep);
    const servable = (abs) => inside(abs) && Object.prototype.hasOwnProperty.call(MIME, path.extname(abs).toLowerCase())
      && !path.relative(this.staticRoot, abs).split(path.sep).some((part) => part.startsWith('.'));

    for (const match of html.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)="([^"]+)"/gi)) {
      const ref = match[1];
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(ref)) continue; // absolute URL, data:, fragment
      const rel = ref.replace(/^\.\//, '').replace(/[?#].*$/, '');
      const abs = path.resolve(this.staticRoot, rel);
      if (servable(abs)) files.set('/' + rel.split(path.sep).join('/'), abs);
    }

    for (const dir of Array.isArray(page.assetDirs) ? page.assetDirs : []) {
      try {
        for (const name of fs.readdirSync(path.join(this.staticRoot, dir))) {
          const abs = path.join(this.staticRoot, dir, name);
          if (/^[A-Za-z0-9._-]+$/.test(name) && servable(abs)) files.set(`/${dir}/${name}`, abs);
        }
      } catch (_) { /* no such folder */ }
    }

    // Extra files the app serves to signed-in browsers (its bridge to this module).
    for (const [urlPath, abs] of Object.entries(page.files || {})) files.set(urlPath, abs);
    for (const [urlPath, abs] of Object.entries(CLIENT_FILES)) files.set(urlPath, abs);

    // The same page the desktop window loads, with this module's browser client and the
    // app's bridge placed ahead of the app's own scripts, so the desktop API the page
    // expects exists before any of them runs.
    const tags = ['/web/remote-client.css', '/web/remote-client.js', ...(Array.isArray(page.inject) ? page.inject : [])]
      .map((urlPath) => (urlPath.endsWith('.css') ? `<link rel="stylesheet" href="${urlPath}">` : `<script src="${urlPath}"></script>`))
      .join('\n    ');
    const firstScript = html.search(/<script\b/i);
    const withBridge = firstScript === -1 ? html : `${html.slice(0, firstScript)}${tags}\n    ${html.slice(firstScript)}`;
    return { files, page: withBridge, directory: page.mode === 'directory', servable };
  }

  // 'directory' mode: resolve a URL path to a file under page.root, or null.
  _resolveInDirectory(pathname, servable) {
    let decoded;
    try { decoded = decodeURIComponent(pathname); } catch (_) { return null; }
    if (decoded.includes('\0') || decoded.includes('\\')) return null;
    const abs = path.resolve(this.staticRoot, `.${decoded}`);
    if (!servable(abs)) return null;
    try {
      const real = fs.realpathSync(abs);
      const root = fs.realpathSync(this.staticRoot);
      if (!real.startsWith(root + path.sep) || !fs.statSync(real).isFile()) return null;
      return real;
    } catch (_) {
      return null;
    }
  }

  _loginPage() {
    return this._cacheEntry('page:login', () => {
      const template = fs.readFileSync(path.join(CLIENT_DIR, 'login.html'), 'utf8');
      const icon = this.app.page.icon ? '<img class="login-icon" src="/web/icon.png" alt="" width="56" height="56">' : '';
      return Buffer.from(template.replace(/\{\{appName\}\}/g, escapeHtml(this.appName)).replace('{{icon}}', icon), 'utf8');
    }, '.html');
  }

  _static(req, res, pathname) {
    if (!this._staticIndex) this._staticIndex = this._buildStaticIndex();
    const { files, page, directory, servable } = this._staticIndex;

    if (pathname === '/' || pathname === '/index.html') {
      return this._sendCached(req, res, this._cacheEntry('page:index', () => Buffer.from(page, 'utf8'), '.html'), this.app.page.csp || APP_CSP);
    }
    const file = files.get(pathname) || (directory ? this._resolveInDirectory(pathname, servable) : null);
    if (!file) throw new HttpError(404, 'Not found');
    return this._sendFile(req, res, file, { csp: this.app.page.csp || APP_CSP });
  }

  // Files are read once and kept (with their compressed form and a fingerprint) for as
  // long as the server runs, so a reload costs a few header bytes, not a disk read.
  _cacheEntry(key, load, extension) {
    let entry = this._fileCache.get(key);
    if (!entry) {
      const body = load();
      entry = {
        body,
        type: MIME[extension] || 'application/octet-stream',
        etag: `"${crypto.createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`,
        compressible: ['.html', '.js', '.css', '.svg', '.json'].includes(extension) && body.length > 1024,
        gzip: null,
      };
      this._fileCache.set(key, entry);
    }
    return entry;
  }

  _sendFile(req, res, filePath, { csp } = {}) {
    let entry;
    try {
      entry = this._cacheEntry(filePath, () => fs.readFileSync(filePath), path.extname(filePath).toLowerCase());
    } catch (_) {
      throw new HttpError(404, 'Not found');
    }
    return this._sendCached(req, res, entry, csp);
  }

  async _sendCached(req, res, entry, csp) {
    res.setHeader('Content-Type', entry.type);
    if (csp) res.setHeader('Content-Security-Policy', csp);
    // The browser may keep a copy but must check it is still current before using it.
    res.setHeader('Cache-Control', 'private, no-cache');
    res.setHeader('ETag', entry.etag);
    res.setHeader('Vary', 'Accept-Encoding');

    const known = String(req.headers['if-none-match'] || '').split(',').map((t) => t.trim().replace(/^W\//, ''));
    if (known.includes(entry.etag)) {
      res.statusCode = 304;
      res.end();
      return undefined;
    }

    let body = entry.body;
    if (entry.compressible && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
      if (!entry.gzip) {
        entry.gzip = await new Promise((resolve, reject) => {
          zlib.gzip(entry.body, { level: 6 }, (error, out) => (error ? reject(error) : resolve(out)));
        });
      }
      body = entry.gzip;
      res.setHeader('Content-Encoding', 'gzip');
    }
    res.statusCode = 200;
    res.setHeader('Content-Length', body.length);
    res.end(body);
    return undefined;
  }

  _redirect(res, location) {
    res.statusCode = 302;
    res.setHeader('Location', location);
    res.end();
    return undefined;
  }

  _json(res, status, body) {
    const text = JSON.stringify(body);
    res.statusCode = status;
    res.setHeader('Content-Type', MIME['.json']);
    res.setHeader('Content-Security-Policy', STRICT_CSP);
    res.end(text);
    return undefined;
  }

  _sweep() {
    this.sessions.sweep();
  }
}

module.exports = { WebServer, HttpError, LIMITS, parseCookies };
