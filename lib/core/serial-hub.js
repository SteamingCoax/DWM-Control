// Shares the meters' serial ports between several clients: the desktop window and
// any number of browsers. Pure Node (no Electron); the transport is injected.
//
// Every client runs the same renderer and believes it owns each meter: it opens the
// port, numbers its own requests and waits for the reply with that number. The hub
// keeps that illusion safe:
//
//   - Ports are reference-counted. A port opens for the first client and closes when
//     the last one lets go, so one browser disconnecting a meter never cuts off another.
//   - Request ids are rewritten. Two clients both send `req=101`; on the wire each
//     frame gets a hub-unique id, and the reply is sent back, with the original id,
//     to the client that asked and to nobody else.
//   - Frames are sent to a meter one at a time. The next frame goes out when the
//     reply to the previous one arrives (or a short wait expires), which is the same
//     one-command-at-a-time traffic a single desktop window produces.
//   - Identical readings are asked for once. When three browsers all poll `pwr.snap`,
//     the ones that ask while the same question is already waiting share its answer, so
//     a meter sees about the traffic of one window however many are watching.
//   - Writes from remote clients are checked against the host's permissions first.
//
// Events: 'client-count' ({ portPath, count }) is emitted for diagnostics only.

const { EventEmitter } = require('events');
const { performance } = require('perf_hooks');
const { classifyWrite, classifyLine, firstRefused, refusalMessage } = require('./command-policy');

const DEFAULTS = {
  listCacheMs: 1500,        // one port scan serves the discovery polls of every client
  listRescanMs: 300,        // at most this often when a client asks for a port the last scan did not list
  replyWaitMs: 1500,        // how long to hold the next frame for a reply
  frameGapMs: 4,            // pause between frames
  noIdHoldMs: 30,           // a frame without a request id cannot be matched to its reply: allow the meter this long to send it
  queueMaxAgeMs: 4000,      // a frame that waited this long has timed out in its client already
  queueMaxLength: 256,
  requestTtlMs: 30000,      // how long a late reply can still be routed
  staleAfterMs: 4000,       // a port that was written to and stayed silent this long is reopened on request
  partialFlushMs: 250,      // deliver non-frame text that never ends in a newline
  partialFrameMs: 2000,     // give up on an API frame that never ends
  rxBufferLimit: 8192,
  maxWriteLength: 2048,
};

const REQ_RE = /(^| )req=([^ \r\n]*)/;

function removeWhere(list, test) {
  for (let i = list.length - 1; i >= 0; i--) {
    if (test(list[i])) list.splice(i, 1);
  }
}

class SerialHub extends EventEmitter {
  // options: { serialManager, listPorts, isMeterPort, now, setTimeout, clearTimeout, log, ...DEFAULTS overrides }
  constructor(options = {}) {
    super();
    if (!options.serialManager) throw new Error('SerialHub needs a serialManager');
    if (typeof options.listPorts !== 'function') throw new Error('SerialHub needs listPorts');

    this.serialManager = options.serialManager;
    this._listPorts = options.listPorts;
    this._isMeterPort = typeof options.isMeterPort === 'function' ? options.isMeterPort : () => true;
    // Every time kept here is only ever compared with another one, so a clock that cannot
    // be set is used: correcting the computer's date (a Raspberry Pi does it after every
    // start) must not make the port list look fresh for hours or queued frames look old.
    this._now = options.now || (() => performance.now());
    this._setTimeout = options.setTimeout || setTimeout;
    this._clearTimeout = options.clearTimeout || clearTimeout;
    this._log = options.log || (() => {});
    this.opts = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      if (Number.isFinite(options[key])) this.opts[key] = options[key];
    }

    /** @type {Map<string, {id: string, isLocal: boolean, send: Function, getPermissions: Function}>} */
    this.clients = new Map();
    /** @type {Map<string, object>} */
    this.ports = new Map();
    this._listCache = null;     // { at, ports }
    this._listPending = null;

    this._onData = ({ portPath, data }) => this._handleData(portPath, data);
    this._onClose = ({ portPath }) => this._handleTransportClosed(portPath);
    this._onError = ({ portPath, error }) => {
      this._log(`Serial port error on ${portPath}: ${error && error.message}`);
      this._handleTransportClosed(portPath);
    };
    this.serialManager.on('data', this._onData);
    this.serialManager.on('close', this._onClose);
    this.serialManager.on('error', this._onError);
  }

  // ─── Clients ───────────────────────────────────────────────────────────────

  // client: { send(channel, payload), isLocal, getPermissions() }
  attachClient(clientId, client = {}) {
    if (typeof clientId !== 'string' || !clientId) throw new Error('clientId is required');
    const existing = this.clients.get(clientId);
    const record = existing || { id: clientId };
    record.isLocal = client.isLocal === true;
    record.send = typeof client.send === 'function' ? client.send : () => {};
    record.getPermissions = typeof client.getPermissions === 'function' ? client.getPermissions : () => null;
    this.clients.set(clientId, record);
    return record;
  }

  hasClient(clientId) {
    return this.clients.has(clientId);
  }

  // Forget a client and release every port it held.
  async detachClient(clientId) {
    if (!this.clients.has(clientId)) return;
    const held = [...this.ports.values()].filter((port) => port.clients.has(clientId)).map((port) => port.path);
    for (const portPath of held) {
      try { await this.close(clientId, portPath); } catch (_) { /* already gone */ }
    }
    this.clients.delete(clientId);
  }

  // ─── Port listing ──────────────────────────────────────────────────────────

  async listPorts() {
    const now = this._now();
    if (this._listCache && now - this._listCache.at < this.opts.listCacheMs) return this._listCache.ports;
    if (!this._listPending) {
      this._listPending = Promise.resolve()
        .then(() => this._listPorts())
        .then((ports) => {
          this._listCache = { at: this._now(), ports: Array.isArray(ports) ? ports : [] };
          return this._listCache.ports;
        })
        .finally(() => { this._listPending = null; });
    }
    return this._listPending;
  }

  async _isKnownMeterPath(portPath) {
    const check = (ports) => ports.some((port) => port && port.path === portPath && this._isMeterPort(port));
    if (this._listCache && check(this._listCache.ports)) return true;
    // The meter may have been plugged in since the last scan: look again, but not so
    // often that asking for ports that do not exist becomes a way to keep the host busy.
    if (this._listCache && this._now() - this._listCache.at < this.opts.listRescanMs) return false;
    this._listCache = null;
    return check(await this.listPorts());
  }

  // ─── Open / close ──────────────────────────────────────────────────────────

  async open(clientId, portPath, baudRate) {
    const client = this._requireClient(clientId);
    if (typeof portPath !== 'string' || !portPath) throw new Error('A serial port path is required');
    const baud = Number.isFinite(baudRate) && baudRate > 0 ? baudRate : 115200;

    // A remote connection may only open a port the host itself lists as a DWM meter.
    if (!client.isLocal && !(await this._isKnownMeterPath(portPath))) {
      throw new Error('Not a DWM meter port');
    }

    let port = this.ports.get(portPath);
    if (port && port.opening) {
      try { await port.opening; } catch (_) { /* that caller reports it; this one tries again below */ }
      port = this.ports.get(portPath);
    }

    if (port && this._isStale(port)) {
      // The handle looks dead (a client's watchdog is asking again). Reopen it for everyone.
      try {
        await this._openTransport(port, baud);
      } catch (error) {
        this._disposePort(port, new Error('Serial port not open'));
        throw error;
      }
    } else if (!port) {
      port = this._createPort(portPath);
      this.ports.set(portPath, port);
      try {
        await this._openTransport(port, baud);
      } catch (error) {
        this._disposePort(port, new Error('Serial port not open'));
        throw error;
      }
    }

    port.clients.add(clientId);
    this.emit('client-count', { portPath, count: port.clients.size });
  }

  // Close one port for this client, or every port it holds when portPath is omitted.
  async close(clientId, portPath) {
    this._requireClient(clientId);
    if (!portPath) {
      const held = [...this.ports.values()].filter((port) => port.clients.has(clientId)).map((port) => port.path);
      for (const heldPath of held) await this.close(clientId, heldPath);
      return;
    }

    const port = this.ports.get(portPath);
    if (!port) return;
    port.clients.delete(clientId);
    this._forgetClientRequests(port, clientId);
    this.emit('client-count', { portPath, count: port.clients.size });

    if (port.clients.size === 0) {
      this._disposePort(port, new Error('Serial port closed'));
      await this.serialManager.close(portPath);
    }
  }

  isOpenFor(clientId, portPath) {
    const port = this.ports.get(portPath);
    return Boolean(port && port.clients.has(clientId));
  }

  // ─── Write ─────────────────────────────────────────────────────────────────

  async write(clientId, portPath, data) {
    const client = this._requireClient(clientId);
    const port = this.ports.get(portPath);
    if (!port || !port.clients.has(clientId) || port.opening) throw new Error('Serial port not open');
    if (typeof data !== 'string') throw new Error('Serial data must be text');
    if (data.length === 0) return;
    if (data.length > this.opts.maxWriteLength) throw new Error('Serial write is too long');

    if (!client.isLocal) {
      const refused = firstRefused(client.getPermissions(), classifyWrite(data));
      if (refused) {
        const error = new Error(refusalMessage(refused));
        error.code = 'NOT_ALLOWED';
        throw error;
      }
    }

    // Split into lines (terminators kept) so each frame is queued and routed on its own.
    const segments = data.match(/[^\n]*\n|[^\n]+$/g) || [];
    const jobs = segments.map((segment) => this._enqueue(port, clientId, segment));
    await Promise.all(jobs);
  }

  // For a frame that only reads: the frame without its request id, which is what makes
  // two clients' questions "the same question". Null for anything else.
  _readKey(segment) {
    if (!segment.startsWith('proto=') || !segment.endsWith('\n')) return null;
    const line = segment.replace(/\r?\n$/, '');
    const match = REQ_RE.exec(line);
    if (!match || classifyLine(line) !== 'read') return null;
    return `${line.slice(0, match.index)}${line.slice(match.index + match[0].length)}`;
  }

  _enqueue(port, clientId, segment) {
    const reqMatch = segment.startsWith('proto=') ? REQ_RE.exec(segment) : null;
    const target = { clientId, clientReq: reqMatch ? reqMatch[2] : null };
    const key = this._readKey(segment);

    if (key === null) {
      port.writeSeq += 1; // anything that is not a plain read may change what a later read returns
    } else {
      // Share an identical read that is still waiting or in flight, as long as nothing
      // that could change the answer was queued after it.
      const shared = port.reads.get(key);
      if (shared && shared.seq === port.writeSeq) {
        shared.targets.push(target);
        return shared.promise;
      }
    }

    if (port.queue.length >= this.opts.queueMaxLength) return Promise.reject(new Error('Serial port is busy'));

    const job = { segment, reqMatch, key, targets: [target], seq: port.writeSeq, at: this._now() };
    job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
    job.promise.catch(() => {}); // each writer handles its own copy
    if (key !== null) port.reads.set(key, job);
    port.queue.push(job);
    this._pump(port);
    return job.promise;
  }

  // Stop offering a read to later askers of the same question.
  _unshare(port, job) {
    if (job && job.key !== null && port.reads.get(job.key) === job) port.reads.delete(job.key);
  }

  _dropJob(port, job, error) {
    this._unshare(port, job);
    job.reject(error);
  }

  _pump(port) {
    if (port.disposed || port.busy || port.opening) return;
    const now = this._now();

    let job = null;
    while (port.queue.length) {
      const next = port.queue.shift();
      if (now - next.at > this.opts.queueMaxAgeMs) {
        this._dropJob(port, next, new Error('Serial port is busy'));
        continue;
      }
      removeWhere(next.targets, (t) => !port.clients.has(t.clientId));
      if (next.targets.length === 0) {
        this._dropJob(port, next, new Error('Serial port not open'));
        continue;
      }
      job = next;
      break;
    }
    if (!job) return;

    port.busy = true;
    let wire = job.segment;
    let wireReq = null;

    if (job.reqMatch) {
      const match = job.reqMatch;
      wireReq = this._nextWireReq(port);
      port.requests.set(wireReq, { targets: job.targets, at: now });
      wire = `${wire.slice(0, match.index)}${match[1]}req=${wireReq}${wire.slice(match.index + match[0].length)}`;
      this._sweepRequests(port, now);
    }

    // The reply can arrive before the write callback does, so both are tracked here.
    const flight = { wireReq, job, written: false, answered: false };
    port.flight = flight;
    port.lastTxAt = now;
    if (!port.unansweredSince) port.unansweredSince = now;

    this.serialManager.write(port.path, wire).then(() => {
      job.resolve();
      if (port.flight !== flight) return; // the port was reset meanwhile
      flight.written = true;
      if (flight.answered) {
        this._release(port, flight);
        return;
      }
      // Hold the next frame until this one is answered, or the wait runs out. The meter
      // builds every reply in one buffer, so a frame that arrives while it is still
      // sending the previous reply can garble or lose that reply.
      port.waitTimer = this._setTimeout(() => {
        port.waitTimer = null;
        this._release(port, flight);
      }, wireReq === null ? this.opts.noIdHoldMs : this.opts.replyWaitMs);
    }, (error) => {
      if (wireReq !== null) port.requests.delete(wireReq);
      job.reject(error);
      this._release(port, flight);
    });
  }

  // Let the next queued frame go, after a short gap.
  _release(port, flight) {
    if (port.flight !== flight) return;
    port.flight = null;
    this._unshare(port, flight.job); // from here on, the same question is a new question
    if (port.waitTimer) { this._clearTimeout(port.waitTimer); port.waitTimer = null; }
    port.gapTimer = this._setTimeout(() => {
      port.gapTimer = null;
      port.busy = false;
      this._pump(port);
    }, this.opts.frameGapMs);
  }

  // ─── Incoming data ─────────────────────────────────────────────────────────

  _handleData(portPath, data) {
    const port = this.ports.get(portPath);
    if (!port || typeof data !== 'string' || !data) return;
    port.lastRxAt = this._now();
    port.unansweredSince = 0;
    port.rxBuffer += data;

    let newline;
    while ((newline = port.rxBuffer.indexOf('\n')) !== -1) {
      const line = port.rxBuffer.slice(0, newline + 1);
      port.rxBuffer = port.rxBuffer.slice(newline + 1);
      this._routeLine(port, line);
    }

    if (port.flushTimer) { this._clearTimeout(port.flushTimer); port.flushTimer = null; }
    if (!port.rxBuffer) return;

    if (port.rxBuffer.length > this.opts.rxBufferLimit) {
      this._flushPartial(port);
      return;
    }

    // An unfinished API frame waits for its newline; a frame that never finishes is
    // dropped so it cannot glue itself onto the next one. Other text (terminal output,
    // a prompt) is delivered after a short pause instead of being held back.
    const head = port.rxBuffer.slice(0, 6);
    const frameLike = 'proto='.startsWith(head) || head === 'proto=';
    port.flushTimer = this._setTimeout(() => {
      port.flushTimer = null;
      if (frameLike) port.rxBuffer = '';
      else this._flushPartial(port);
    }, frameLike ? this.opts.partialFrameMs : this.opts.partialFlushMs);
  }

  _flushPartial(port) {
    if (!port.rxBuffer) return;
    const text = port.rxBuffer;
    port.rxBuffer = '';
    this._broadcast(port, text);
  }

  _routeLine(port, line) {
    if (!line.startsWith('proto=')) {
      this._broadcast(port, line);
      return;
    }

    const match = REQ_RE.exec(line);
    if (!match) {
      this._broadcast(port, line); // an unsolicited frame belongs to everyone
      return;
    }

    const wireReq = match[2];
    const request = port.requests.get(wireReq);
    const flight = port.flight;
    if (flight && flight.wireReq === wireReq) {
      flight.answered = true;
      // Answered: nobody else can share this reading any more. Without this, a client that
      // asked the same question between the reply and the end of the write would be added
      // to a reading whose answer has already been handed out, and would wait for nothing.
      this._unshare(port, flight.job);
      if (flight.written) this._release(port, flight);
    }
    if (!request) return; // a reply nobody is waiting for any more; its id means nothing to any client
    port.requests.delete(wireReq);

    // Everyone who asked this question gets the answer, each under their own request id.
    const head = `${line.slice(0, match.index)}${match[1]}req=`;
    const tail = line.slice(match.index + match[0].length);
    for (const target of request.targets) {
      const client = this.clients.get(target.clientId);
      if (!client || !port.clients.has(target.clientId)) continue;
      this._send(client, port.path, `${head}${target.clientReq}${tail}`);
    }
  }

  _broadcast(port, text) {
    for (const clientId of port.clients) {
      const client = this.clients.get(clientId);
      if (client) this._send(client, port.path, text);
    }
  }

  _send(client, portPath, data) {
    try {
      client.send('serial-data', { portPath, data });
    } catch (error) {
      this._log(`Could not deliver serial data to ${client.id}: ${error && error.message}`);
    }
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  _requireClient(clientId) {
    const client = this.clients.get(clientId);
    if (!client) throw new Error('Unknown client');
    return client;
  }

  _createPort(portPath) {
    return {
      path: portPath,
      clients: new Set(),
      queue: [],
      reads: new Map(),         // identical reads waiting or in flight, by frame text without its id
      writeSeq: 0,
      requests: new Map(),
      nextWireReq: 1,
      rxBuffer: '',
      busy: false,
      flight: null,
      waitTimer: null,
      gapTimer: null,
      flushTimer: null,
      opening: null,
      reopening: false,
      disposed: false,
      lastRxAt: 0,
      lastTxAt: 0,
      unansweredSince: 0,
      openedAt: 0,
    };
  }

  _openTransport(port, baud) {
    port.reopening = true;
    this._resetTraffic(port);
    port.opening = this.serialManager.open(port.path, baud).then(() => {
      port.openedAt = this._now();
      port.lastRxAt = port.openedAt;
      port.lastTxAt = 0;
      port.unansweredSince = 0;
    }).finally(() => {
      port.opening = null;
      port.reopening = false;
      this._pump(port);
    });
    return port.opening;
  }

  _isStale(port) {
    if (port.opening) return false;
    if (!this.serialManager.isOpen(port.path)) return true;
    // Written to, and silent ever since.
    return port.unansweredSince > 0 && this._now() - port.unansweredSince > this.opts.staleAfterMs;
  }

  _nextWireReq(port) {
    for (;;) {
      const id = String(port.nextWireReq);
      port.nextWireReq = port.nextWireReq >= 999999999 ? 1 : port.nextWireReq + 1;
      if (!port.requests.has(id)) return id;
    }
  }

  _sweepRequests(port, now) {
    if (port.requests.size < 64) return;
    for (const [id, request] of port.requests) {
      if (now - request.at > this.opts.requestTtlMs) port.requests.delete(id);
    }
  }

  // A frame's list of askers is one array, shared by its queue entry and by the entry
  // that routes its reply, and it can still grow while the frame is in flight. It is
  // therefore edited in place: replacing it would cut later askers off from the reply.
  _forgetClientRequests(port, clientId) {
    const isTheirs = (t) => t.clientId === clientId;
    const flightJob = port.flight ? port.flight.job : null;
    for (const [id, request] of port.requests) {
      removeWhere(request.targets, isTheirs);
      // Nobody is left to hear the answer. The frame in flight keeps its entry all the
      // same: another client may still ask the same question before the reply arrives.
      if (request.targets.length === 0 && !(flightJob && flightJob.targets === request.targets)) port.requests.delete(id);
    }
    const kept = [];
    for (const job of port.queue) {
      removeWhere(job.targets, isTheirs);
      if (job.targets.length === 0) this._dropJob(port, job, new Error('Serial port not open'));
      else kept.push(job);
    }
    port.queue = kept;
  }

  // Drop queued and in-flight traffic (the transport is going away or being replaced).
  _resetTraffic(port, error = new Error('Serial port not open')) {
    for (const timer of ['waitTimer', 'gapTimer', 'flushTimer']) {
      if (port[timer]) { this._clearTimeout(port[timer]); port[timer] = null; }
    }
    const queued = port.queue;
    port.queue = [];
    for (const job of queued) job.reject(error);
    port.reads.clear();
    port.requests.clear();
    port.flight = null;
    port.busy = false;
    port.rxBuffer = '';
  }

  _disposePort(port, error) {
    port.disposed = true;
    this._resetTraffic(port, error);
    if (this.ports.get(port.path) === port) this.ports.delete(port.path);
  }

  // The OS closed the port (meter unplugged or rebooted). Every client finds out the
  // way a single window always has: its next write fails and its watchdog reconnects.
  _handleTransportClosed(portPath) {
    const port = this.ports.get(portPath);
    if (!port || port.reopening) return;
    this._disposePort(port, new Error('Serial port not open'));
    this.emit('client-count', { portPath, count: 0 });
  }

  async dispose() {
    this.serialManager.off('data', this._onData);
    this.serialManager.off('close', this._onClose);
    this.serialManager.off('error', this._onError);
    for (const port of [...this.ports.values()]) this._disposePort(port, new Error('Serial port closed'));
    this.clients.clear();
    try { await this.serialManager.close(); } catch (_) { /* shutting down */ }
  }
}

module.exports = { SerialHub, DEFAULTS };
