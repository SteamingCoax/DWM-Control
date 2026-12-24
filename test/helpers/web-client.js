'use strict';
// A minimal HTTP client for exercising the network server in tests: raw control over
// every header (Host, Origin, Cookie), plus a server-sent-events reader.
const http = require('node:http');
const https = require('node:https');

function request(origin, path, options = {}) {
  const url = new URL(path, origin);
  const lib = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = lib.request({
      hostname: url.hostname,
      port: url.port,
      path: options.rawPath || url.pathname + url.search,
      method: options.method || 'GET',
      headers: options.headers || {},
      rejectUnauthorized: false,
      agent: false,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

function cookieFrom(response) {
  const set = response.headers['set-cookie'];
  return set && set.length ? set[0].split(';')[0] : '';
}

let nextClient = 0;
function newClientId() {
  nextClient += 1;
  return `testclient${String(nextClient).padStart(8, '0')}`;
}

// A signed-in browser tab, as far as the server can tell.
class TestBrowser {
  constructor(origin, cookie, clientId = newClientId()) {
    this.origin = origin;
    this.cookie = cookie;
    this.clientId = clientId;
    this.events = [];
    this.stream = null;
    this.lastEventId = null;
  }

  static async signIn(origin, password, extraHeaders = {}) {
    const response = await request(origin, '/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1', ...extraHeaders },
      body: JSON.stringify({ password }),
    });
    if (response.status !== 200) throw new Error(`sign-in failed: ${response.status} ${response.text}`);
    return new TestBrowser(origin, cookieFrom(response));
  }

  tab() {
    return new TestBrowser(this.origin, this.cookie);
  }

  get(path, headers = {}) {
    return request(this.origin, path, { headers: { Cookie: this.cookie, ...headers } });
  }

  post(path, body, headers = {}) {
    return request(this.origin, path, {
      method: 'POST',
      headers: { Cookie: this.cookie, 'Content-Type': 'application/json', 'X-Remote-Request': '1', 'X-Remote-Client': this.clientId, ...headers },
      body: typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body),
    });
  }

  async rpc(channel, ...args) {
    const response = await this.post(`/api/rpc/${channel}`, { args });
    if (response.status !== 200) throw Object.assign(new Error(`rpc ${channel}: HTTP ${response.status} ${response.text}`), { response });
    if (!response.json.ok) throw Object.assign(new Error(response.json.error), { notAllowed: response.json.notAllowed, response });
    return response.json.result;
  }

  // Opens the event stream; resolves once the server has greeted this tab.
  openEvents({ lastEventId } = {}) {
    const url = new URL(`/api/events?client=${this.clientId}`, this.origin);
    const lib = url.protocol === 'https:' ? https : http;
    return new Promise((resolve, reject) => {
      const headers = { Cookie: this.cookie, Accept: 'text/event-stream' };
      if (lastEventId !== undefined) headers['Last-Event-ID'] = String(lastEventId);
      const req = lib.get({ hostname: url.hostname, port: url.port, path: url.pathname + url.search, headers, rejectUnauthorized: false, agent: false }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          reject(Object.assign(new Error(`events: HTTP ${res.statusCode}`), { status: res.statusCode }));
          return;
        }
        this.stream = { req, res, closed: false };
        res.on('close', () => { if (this.stream) this.stream.closed = true; });
        let buffer = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          buffer += chunk;
          let end;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            const event = { id: null, name: 'message', data: null };
            for (const line of block.split('\n')) {
              if (line.startsWith('id: ')) event.id = Number(line.slice(4));
              else if (line.startsWith('event: ')) event.name = line.slice(7);
              else if (line.startsWith('data: ')) event.data = JSON.parse(line.slice(6));
            }
            if (event.data === null && event.name === 'message') continue; // comment or retry line
            if (event.id !== null) this.lastEventId = event.id;
            this.events.push(event);
            if (event.name === 'remote-ready') resolve(event);
          }
        });
      });
      req.on('error', (error) => { if (!this.stream) reject(error); });
    });
  }

  closeEvents() {
    if (this.stream) {
      this.stream.req.destroy();
      this.stream = null;
    }
  }

  named(name) {
    return this.events.filter((e) => e.name === name);
  }

  serialLines() {
    return this.named('serial-data').map((e) => e.data.data);
  }
}

async function waitFor(check, ms = 1500, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`${what} not reached in ${ms} ms`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

module.exports = { request, cookieFrom, TestBrowser, waitFor, newClientId };
