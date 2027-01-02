'use strict';
// A client for another computer that runs lib/remote-access: the same sign-in, calls and
// event stream a phone app uses (docs/phone-api.md), from Node. Node built-ins only, and
// nothing here knows what the app on the other side does.
//
// How the other computer is recognised. It makes its own certificate, which no authority
// signed, so the usual certificate check cannot say anything about it. What identifies it
// is its key: the pairing code carries the SHA-256 of its public key (the "key pin"), and
// this client talks only to a server that proves, in the TLS handshake, that it holds the
// private half of exactly that key. The order below is what keeps the password safe:
//
//   1. connect and finish the TLS handshake, sending nothing;
//   2. compare the server's key with the pin, and close the connection if it differs;
//   3. only then create the HTTP request on that connection.
//
// A connection is never reused or resumed, so every request passes step 2.

const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const { isKeyPin, isAddress, isPort } = require('./pairing-code');

const CLIENT_ID_RE = /^[A-Za-z0-9_-]{16,64}$/;
const CHANNEL_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// One cookie pair as RFC 6265 allows it: nothing that could start a second header.
const COOKIE_PAIR_RE = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}=[!#-+\--:<-[\]-~]{0,512}$/;

const DEFAULTS = {
  minimumApi: 1,
  connectTimeoutMs: 6000,
  requestTimeoutMs: 8000,
  callTimeoutMs: 20000,              // an action on the other side can take several seconds
  streamIdleMs: 45000,               // a comment line arrives every 15 s; silence this long is a dead link
  // The other computer chooses every byte it sends, and a large answer is slow to read
  // however little it says. So answers and events are small unless the caller names a
  // channel whose answer is large by nature (maxBytesFor: { channel: bytes }).
  maxResponseBytes: 256 * 1024,
  maxBytesFor: {},
  maxEventBytes: 256 * 1024,
  maxEventLines: 4096,
  maxPasswordLength: 1024,
};

class HostClientError extends Error {
  // code:
  //   WRONG_KEY          the computer at that address is not the one that was paired; nothing was sent to it
  //   WRONG_PASSWORD
  //   TOO_MANY_ATTEMPTS  with retryAfter, in seconds
  //   SIGNED_OUT         the session has ended: sign in again
  //   UNREACHABLE        no answer, or one that could not be read
  //   TOO_OLD            the other computer's app is older than this client works with
  //   REFUSED            it answered, and said no
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'HostClientError';
    this.code = code;
    if (extra.retryAfter !== undefined) this.retryAfter = extra.retryAfter;
    if (extra.status !== undefined) this.status = extra.status;
  }
}

// The fingerprint of a certificate's public key: SHA-256 of its SubjectPublicKeyInfo,
// base64url. The same figure lib/remote-access/tls-cert.js puts in the pairing code.
function keyPinOf(certificate) {
  const spki = certificate.publicKey.export({ type: 'spki', format: 'der' });
  return crypto.createHash('sha256').update(spki).digest('base64url');
}

function samePin(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

// What the other side said went wrong, made safe to show: one line, no control characters.
function shownError(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, 300);
}

// Step 1, and the only place a connection is opened: finish the TLS handshake with
// whatever answers at the address, send nothing, and hand the connection and the
// certificate it showed to `judge`, which either keeps the connection (returns a value)
// or throws. On any failure the connection is destroyed.
function handshake({ address, port, timeoutMs, tlsConnect }, judge) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tlsConnect({
      host: address,
      port,
      // No name is sent for an IP address; a host name is sent so the server can pick its certificate.
      servername: net.isIP(address) ? undefined : address,
      // The certificate is self-made, so the authority check would always fail and says
      // nothing here. The key-pin comparison in connectPinned() is the check, and it is
      // stricter: it accepts one key, not any key some authority vouches for. Looking
      // at an address trusts nothing at all: it only reports what was shown.
      rejectUnauthorized: false,
      minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'],
    });
    const fail = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(error);
    };
    const timer = setTimeout(() => fail(new HostClientError('UNREACHABLE', 'No answer in time.')), timeoutMs);
    socket.once('error', (error) => fail(new HostClientError('UNREACHABLE', error && error.code ? `Could not connect (${error.code}).` : 'Could not connect.')));
    socket.once('close', () => fail(new HostClientError('UNREACHABLE', 'The connection closed.')));
    socket.once('secureConnect', () => {
      if (settled) return;
      let certificate = null;
      try { certificate = socket.getPeerX509Certificate() || null; } catch (_) { certificate = null; }
      let value;
      try { value = judge(socket, certificate); } catch (error) { fail(error); return; }
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners('error');
      socket.removeAllListeners('close');
      socket.on('error', () => {}); // whoever uses the connection hears of a failure through its own listeners
      resolve(value);
    });
  });
}

// Steps 1 and 2: an encrypted connection to a server that holds the paired key, or an error.
// Nothing but the handshake has been sent when this resolves.
function connectPinned({ address, port, keyPin, timeoutMs = DEFAULTS.connectTimeoutMs, tlsConnect = tls.connect }) {
  if (!isAddress(address) || !isPort(port) || !isKeyPin(keyPin)) {
    return Promise.reject(new TypeError('connectPinned needs an address, a port and a key pin'));
  }
  return handshake({ address, port, timeoutMs, tlsConnect }, (socket, certificate) => {
    let presented = null;
    try { presented = certificate ? keyPinOf(certificate) : null; } catch (_) { presented = null; }
    if (!presented || !samePin(presented, keyPin)) {
      throw new HostClientError('WRONG_KEY', 'The computer at that address is not the one that was paired.');
    }
    return socket;
  });
}

// For a computer there is no pairing code for: which key and certificate does the server
// at this address show? The handshake is finished and the connection closed; nothing else
// is sent, no connection is handed out, and the answer says nothing about who the server
// is. Whoever uses it must have a person compare fingerprint256 with the one that
// computer shows on its own screen, and may then pair with keyPin, so that every later
// connection still goes through connectPinned() and accepts that key alone.
function lookAt({ address, port, timeoutMs = DEFAULTS.connectTimeoutMs, tlsConnect = tls.connect }) {
  if (!isAddress(address) || !isPort(port)) return Promise.reject(new TypeError('lookAt needs an address and a port'));
  return handshake({ address, port, timeoutMs, tlsConnect }, (socket, certificate) => {
    let seen = null;
    try {
      const fingerprint256 = certificate ? String(certificate.fingerprint256 || '') : '';
      const keyPin = certificate ? keyPinOf(certificate) : null;
      if (isKeyPin(keyPin) && /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/.test(fingerprint256)) seen = { keyPin, fingerprint256 };
    } catch (_) {
      seen = null;
    }
    socket.destroy();
    if (!seen) throw new HostClientError('UNREACHABLE', 'The computer at that address showed no certificate.');
    return seen;
  });
}

// Step 3: one HTTP request on a connection connectPinned() returned, and on no other.
// http.request() uses the connection it is handed only when it is given no agent at all
// (with `agent: false` it makes an agent, which opens a connection of its own, in plain
// text). So no agent is named here, and nothing is written, neither headers nor body,
// until the request reports that the connection it will use is the pinned one.
function requestOn(socket, options, payload, onResponse) {
  const req = http.request({ ...options, createConnection: () => socket }, onResponse);
  req.once('socket', (used) => {
    if (used !== socket || !socket.encrypted) {
      req.destroy(new Error('The request left the pinned connection.'));
      socket.destroy();
      return;
    }
    req.end(payload || undefined);
  });
  return req;
}

// One address of one computer: sign-in, calls and the event stream.
class HostClient {
  #cookie = '';       // the session, kept in memory only and never printed
  #sockets = new Set();
  #closed = false;

  constructor({ address, port, keyPin, clientId, ...options } = {}) {
    if (!isAddress(address)) throw new TypeError('HostClient needs an address');
    if (!isPort(port)) throw new TypeError('HostClient needs a port');
    if (!isKeyPin(keyPin)) throw new TypeError('HostClient needs the key pin from the pairing code');
    const id = clientId === undefined ? crypto.randomBytes(16).toString('hex') : clientId;
    if (typeof id !== 'string' || !CLIENT_ID_RE.test(id)) throw new TypeError('Invalid client id');
    this.address = address;
    this.port = port;
    this.keyPin = keyPin;
    this.clientId = id;
    this.options = { ...DEFAULTS, ...options };
    this.api = null;
  }

  get signedIn() { return this.#cookie !== ''; }

  // Step 3, for a request with a whole answer. Resolves { status, json }.
  async #request(method, path, { body, timeoutMs = this.options.requestTimeoutMs, maxBytes = this.options.maxResponseBytes } = {}) {
    if (this.#closed) throw new HostClientError('UNREACHABLE', 'This client has been closed.');
    const socket = await connectPinned({
      address: this.address, port: this.port, keyPin: this.keyPin,
      timeoutMs: Math.min(timeoutMs, this.options.connectTimeoutMs), tlsConnect: this.options.tlsConnect,
    });
    if (this.#closed) {
      socket.destroy();
      throw new HostClientError('UNREACHABLE', 'This client has been closed.');
    }
    this.#sockets.add(socket);
    socket.once('close', () => this.#sockets.delete(socket));

    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        socket.destroy();
        if (error) reject(error); else resolve(value);
      };
      const timer = setTimeout(() => finish(new HostClientError('UNREACHABLE', 'No answer in time.')), timeoutMs);
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
      const req = requestOn(socket, {
        host: this.address,
        port: this.port,
        method,
        path,
        headers: this.#headers(payload),
      }, payload, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > maxBytes) finish(new HostClientError('TOO_LARGE', 'The answer was too large.'));
          else chunks.push(chunk);
        });
        res.on('error', () => finish(new HostClientError('UNREACHABLE', 'The answer was cut short.')));
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch (_) { /* not JSON */ }
          finish(null, { status: res.statusCode, json: json && typeof json === 'object' ? json : null, headers: res.headers });
        });
      });
      req.on('error', () => finish(new HostClientError('UNREACHABLE', 'The connection failed.')));
      socket.once('close', () => finish(new HostClientError('UNREACHABLE', 'The connection closed.')));
    });
  }

  // No Origin header: this is not a page. X-Remote-Request is what the server asks of
  // every request that changes something.
  #headers(payload) {
    const headers = { Accept: 'application/json', Connection: 'close', 'X-Remote-Client': this.clientId };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
      headers['X-Remote-Request'] = '1';
    }
    if (this.#cookie) headers.Cookie = this.#cookie;
    return headers;
  }

  // Signs in and returns the other computer's API number. The password is sent once, to
  // a server that has already shown the paired key.
  async signIn(password) {
    if (typeof password !== 'string' || !password || password.length > this.options.maxPasswordLength) {
      throw new TypeError('signIn needs the password');
    }
    this.#cookie = '';
    this.api = null;
    const { status, json, headers } = await this.#request('POST', '/api/login', { body: { password } });
    const said = json || {};
    if (status === 401) throw new HostClientError('WRONG_PASSWORD', 'Incorrect password.');
    if (status === 429) {
      const seconds = Number.isFinite(said.retryAfter) ? Math.min(3600, Math.max(1, Math.ceil(said.retryAfter))) : 30;
      throw new HostClientError('TOO_MANY_ATTEMPTS', `Too many attempts. Try again in ${seconds} seconds.`, { retryAfter: seconds });
    }
    if (status !== 200 || said.ok !== true) {
      throw new HostClientError('REFUSED', shownError(said.error, `The other computer answered ${status}.`), { status });
    }
    const cookie = [].concat(headers['set-cookie'] || []).map((line) => String(line).split(';')[0].trim()).find((pair) => COOKIE_PAIR_RE.test(pair));
    if (!cookie || cookie.endsWith('=')) throw new HostClientError('REFUSED', 'The other computer did not start a session.', { status });
    this.#cookie = cookie;
    if (!Number.isInteger(said.api) || said.api < this.options.minimumApi) {
      await this.signOut();
      throw new HostClientError('TOO_OLD', 'The app on the other computer is older than this one can work with.');
    }
    this.api = said.api;
    return said.api;
  }

  #needSession() {
    if (!this.#cookie) throw new HostClientError('SIGNED_OUT', 'Not signed in.');
  }

  #signedOut() {
    this.#cookie = '';
    return new HostClientError('SIGNED_OUT', 'The session has ended. Sign in again.');
  }

  // Who the other computer says it is, and what it allows: { api, app, version, hostName, permissions }.
  async session() {
    this.#needSession();
    const { status, json } = await this.#request('GET', '/api/session', { timeoutMs: this.options.requestTimeoutMs });
    if (status === 401) throw this.#signedOut();
    if (status !== 200 || !json || json.ok !== true) throw new HostClientError('REFUSED', shownError(json && json.error, `The other computer answered ${status}.`), { status });
    return json;
  }

  // Calls one of the other computer's channels and returns its result.
  async call(channel, ...args) {
    if (typeof channel !== 'string' || !CHANNEL_RE.test(channel)) throw new TypeError('Invalid channel name');
    this.#needSession();
    const larger = this.options.maxBytesFor;
    const maxBytes = larger && Object.prototype.hasOwnProperty.call(larger, channel) && Number.isInteger(larger[channel]) ? larger[channel] : this.options.maxResponseBytes;
    const slower = this.options.timeoutMsFor;
    const wait = slower && Object.prototype.hasOwnProperty.call(slower, channel) && Number.isInteger(slower[channel]) && slower[channel] > 0 ? slower[channel] : this.options.callTimeoutMs;
    const { status, json } = await this.#request('POST', `/api/rpc/${channel}`, { body: { args }, timeoutMs: wait, maxBytes });
    if (status === 401) throw this.#signedOut();
    if (status !== 200 || !json || json.ok !== true) throw new HostClientError('REFUSED', shownError(json && json.error, `The other computer answered ${status}.`), { status });
    return json.result;
  }

  async signOut() {
    if (!this.#cookie) return;
    try { await this.#request('POST', '/api/logout', { body: {} }); } catch (_) { /* it ends by itself */ }
    this.#cookie = '';
    this.api = null;
  }

  // Opens the event stream. onEvent({ id, event, data }) is called for each event, with
  // data already parsed; onClose(error) once, when the stream ends for any reason but
  // close(). Resolves { close() } when the other computer has accepted the stream.
  // lastEventId asks for what was missed since that event.
  async openEvents({ onEvent, onClose, lastEventId } = {}) {
    if (typeof onEvent !== 'function') throw new TypeError('openEvents needs onEvent');
    this.#needSession();
    if (this.#closed) throw new HostClientError('UNREACHABLE', 'This client has been closed.');
    const socket = await connectPinned({
      address: this.address, port: this.port, keyPin: this.keyPin,
      timeoutMs: this.options.connectTimeoutMs, tlsConnect: this.options.tlsConnect,
    });
    if (this.#closed) {
      socket.destroy();
      throw new HostClientError('UNREACHABLE', 'This client has been closed.');
    }
    this.#sockets.add(socket);
    socket.once('close', () => this.#sockets.delete(socket));

    return new Promise((resolve, reject) => {
      let opened = false;
      let ended = false;
      let idle = null;
      const end = (error) => {
        if (ended) return;
        ended = true;
        clearTimeout(idle);
        socket.destroy();
        if (!opened) reject(error || new HostClientError('UNREACHABLE', 'The connection closed.'));
        else if (typeof onClose === 'function' && error !== null) onClose(error);
      };
      const alive = () => {
        clearTimeout(idle);
        idle = setTimeout(() => end(new HostClientError('UNREACHABLE', 'The other computer went quiet.')), this.options.streamIdleMs);
      };
      alive();

      const headers = { ...this.#headers(null), Accept: 'text/event-stream' };
      if (lastEventId !== undefined && lastEventId !== null && /^[0-9]{1,15}$/.test(String(lastEventId))) headers['Last-Event-ID'] = String(lastEventId);
      const req = requestOn(socket, {
        host: this.address,
        port: this.port,
        method: 'GET',
        path: `/api/events?client=${this.clientId}`,
        headers,
      }, null, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          end(res.statusCode === 401 ? this.#signedOut() : new HostClientError('REFUSED', `The other computer answered ${res.statusCode}.`, { status: res.statusCode }));
          return;
        }
        const parser = new EventStreamParser(this.options.maxEventBytes, this.options.maxEventLines);
        res.setEncoding('utf8');
        res.on('data', (text) => {
          alive();
          let events;
          try { events = parser.feed(text); } catch (error) { end(error); return; }
          for (const event of events) {
            if (ended) return;
            try { onEvent(event); } catch (_) { /* a listener's mistake must not end the stream */ }
          }
        });
        res.on('error', () => end(new HostClientError('UNREACHABLE', 'The stream was cut short.')));
        res.on('end', () => end(new HostClientError('UNREACHABLE', 'The stream ended.')));
        opened = true;
        resolve({ close: () => end(null) });
      });
      req.on('error', () => end(new HostClientError('UNREACHABLE', 'The connection failed.')));
      socket.once('close', () => end(new HostClientError('UNREACHABLE', 'The connection closed.')));
    });
  }

  // Ends every open connection. The session on the other computer is left to run out;
  // call signOut() first to end it there too.
  close() {
    this.#closed = true;
    this.#cookie = '';
    for (const socket of this.#sockets) socket.destroy();
    this.#sockets.clear();
  }
}

// Server-sent events, as lib/remote-access/server.js writes them: "id:", "event:" and
// "data:" lines, a blank line to end an event, and comment lines that start with a colon.
class EventStreamParser {
  constructor(maxBytes = DEFAULTS.maxEventBytes, maxLines = DEFAULTS.maxEventLines) {
    this.maxBytes = maxBytes;
    this.maxLines = maxLines;
    this.pieces = [];      // text received since the last line end, not yet joined
    this.piecesLength = 0;
    this.reset();
  }

  reset() {
    this.id = null;
    this.event = 'message';
    this.data = [];
    this.size = 0;
    this.lines = 0;
  }

  // Returns the events completed by this piece of text.
  feed(text) {
    const out = [];
    // A piece with no line end in it is only set aside: it is never searched twice.
    if (text.indexOf('\n') === -1) {
      this.pieces.push(text);
      this.piecesLength += text.length;
      if (this.size + this.piecesLength > this.maxBytes) throw new HostClientError('UNREACHABLE', 'An event was too large.');
      return out;
    }
    let rest = this.pieces.length ? this.pieces.join('') + text : text;
    this.pieces = [];
    this.piecesLength = 0;
    let at;
    while ((at = rest.indexOf('\n')) !== -1) {
      const line = rest.slice(0, at).replace(/\r$/, '');
      rest = rest.slice(at + 1);
      // Every line counts, whatever it holds: an event is bounded in lines and in bytes.
      this.lines += 1;
      this.size += line.length + 1;
      if (line !== '' && (this.lines > this.maxLines || this.size > this.maxBytes)) throw new HostClientError('UNREACHABLE', 'An event was too large.');
      if (line === '') {
        if (this.data.length) {
          let data = null;
          let readable = true;
          try { data = JSON.parse(this.data.join('\n')); } catch (_) { readable = false; }
          if (readable) out.push({ id: this.id, event: this.event, data });
        }
        this.reset();
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') this.event = value;
      else if (field === 'data') this.data.push(value);
      else if (field === 'id' && /^[0-9]{1,15}$/.test(value)) this.id = Number(value);
    }
    if (rest) {
      this.pieces.push(rest);
      this.piecesLength = rest.length;
      if (this.size + this.piecesLength > this.maxBytes) throw new HostClientError('UNREACHABLE', 'An event was too large.');
    }
    return out;
  }
}

// Finds which of a paired computer's addresses answers with the paired key, trying them
// all at once, then signs in at that one. The password therefore goes to one address,
// once: a wrong password costs one attempt, however many addresses the pairing code had.
// When none answers, a computer with another key is reported ahead of plain silence.
// host: { keyPin, port, addresses }.
async function signInToHost(host, password, options = {}) {
  const addresses = Array.isArray(host && host.addresses) ? host.addresses.filter(isAddress) : [];
  if (!addresses.length) throw new TypeError('signInToHost needs at least one address');
  const address = await new Promise((resolve, reject) => {
    let left = addresses.length;
    let found = false;
    let wrongKey = null;
    let last = null;
    for (const candidate of addresses) {
      connectPinned({ address: candidate, port: host.port, keyPin: host.keyPin, timeoutMs: options.connectTimeoutMs, tlsConnect: options.tlsConnect }).then((socket) => {
        socket.destroy();
        if (!found) { found = true; resolve(candidate); }
      }, (error) => {
        if (error && error.code === 'WRONG_KEY') wrongKey = error; else last = error;
      }).finally(() => {
        left -= 1;
        if (left === 0 && !found) reject(wrongKey || last || new HostClientError('UNREACHABLE', 'No address answered.'));
      });
    }
  });
  const client = new HostClient({ ...options, address, port: host.port, keyPin: host.keyPin });
  try {
    await client.signIn(password);
  } catch (error) {
    client.close();
    throw error;
  }
  return client;
}

module.exports = { HostClient, HostClientError, EventStreamParser, connectPinned, lookAt, signInToHost, keyPinOf, DEFAULTS };
