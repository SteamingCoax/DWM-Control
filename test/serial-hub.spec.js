'use strict';
// lib/core/serial-hub.js: several clients sharing the meters' serial ports.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { SerialHub } = require('../lib/core/serial-hub');
const { isDwmPort } = require('dwm-core');
const { SimMeter, SimSerialManager } = require('./helpers/sim-meter');

const PORT = '/dev/ttyACM0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const frame = (cmd, req, extra = '') => `proto=2 type=cmd cmd=${cmd}${req === undefined ? '' : ` req=${req}`}${extra ? ' ' + extra : ''}\r\n`;

let meter;
let manager;
let hub;
let inbox;

function setup(hubOptions = {}, meterOptions = {}) {
  meter = new SimMeter({ path: PORT, ...meterOptions });
  manager = new SimSerialManager([meter]);
  hub = new SerialHub({
    serialManager: manager,
    listPorts: async () => manager.listPorts(),
    isMeterPort: isDwmPort,
    frameGapMs: 1,
    replyWaitMs: 60,
    partialFlushMs: 20,
    partialFrameMs: 60,
    ...hubOptions,
  });
  inbox = {};
}

function client(id, { isLocal = false, permissions = { allowAll: true } } = {}) {
  inbox[id] = [];
  hub.attachClient(id, {
    isLocal,
    getPermissions: () => (typeof permissions === 'function' ? permissions() : permissions),
    send: (channel, payload) => inbox[id].push({ channel, ...payload }),
  });
  return id;
}

const lines = (id) => inbox[id].map((m) => m.data);
async function waitFor(check, ms = 500) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await sleep(2);
  }
  assert.fail('condition not reached in time');
}

beforeEach(() => setup());
afterEach(async () => { await hub.dispose(); });

describe('request routing', () => {
  it('gives each client its own reply when both use the same request id', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    await Promise.all([
      hub.write('a', PORT, frame('sys.id', 101)),
      hub.write('b', PORT, frame('sys.fw', 101)),
    ]);
    await waitFor(() => inbox.a.length === 1 && inbox.b.length === 1);
    assert.match(lines('a')[0], /cmd=sys\.id req=101 uid=/);
    assert.match(lines('b')[0], /cmd=sys\.fw req=101 fver=/);
    assert.equal(inbox.a[0].channel, 'serial-data');
    assert.equal(inbox.a[0].portPath, PORT);
  });

  it('puts a different id on the wire for every frame', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    for (let i = 0; i < 5; i++) {
      await hub.write('a', PORT, frame('pwr.snap', 1));
      await waitFor(() => inbox.a.length === i + 1);
      await hub.write('b', PORT, frame('pwr.snap', 1));
      await waitFor(() => inbox.b.length === i + 1);
    }
    const wire = meter.frames.map((f) => f.req);
    assert.equal(new Set(wire).size, 10);
    assert.ok(lines('a').every((l) => / req=1 /.test(l)));
  });

  it('keeps unusual request ids intact', async () => {
    client('a');
    await hub.open('a', PORT);
    await hub.write('a', PORT, frame('sys.id', 'abc-XYZ_9'));
    await waitFor(() => inbox.a.length === 1);
    assert.match(lines('a')[0], / req=abc-XYZ_9 /);
  });

  it('rewrites only the req token, not a value that happens to contain it', async () => {
    client('a');
    await hub.open('a', PORT);
    await hub.write('a', PORT, 'proto=2 type=cmd cmd=sys.nset req=5 name=prereq=5\r\n');
    await waitFor(() => inbox.a.length === 1);
    assert.equal(meter.frames[0].name, 'prereq=5');
    assert.match(lines('a')[0], / req=5 dname=prereq=5/);
  });

  it('routes a reply that arrives split across chunks', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    meter.silent = true;
    await hub.write('a', PORT, frame('sys.id', 9));
    const wireReq = meter.frames[0].req;
    manager.inject(PORT, `proto=2 type=resp status=ok cmd=sys.id re`);
    manager.inject(PORT, `q=${wireReq} uid=AA dname=x\r\nproto=2 type=`);
    await sleep(5);
    assert.deepEqual(lines('a'), ['proto=2 type=resp status=ok cmd=sys.id req=9 uid=AA dname=x\r\n']);
    assert.deepEqual(lines('b'), []);
  });

  it('drops a reply nobody is waiting for instead of showing its wire id to anyone', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    manager.inject(PORT, 'proto=2 type=resp status=ok cmd=sys.id req=424242 uid=AA dname=x\r\n');
    await sleep(5);
    assert.deepEqual(lines('a'), []);
    assert.deepEqual(lines('b'), []);
  });

  it('broadcasts unsolicited frames and plain text to every client on that port', async () => {
    client('a'); client('b'); client('c');
    await hub.open('a', PORT); await hub.open('b', PORT);
    manager.inject(PORT, 'proto=2 type=err status=error code=ERR_BAD_FRAME msg=invalid\r\nhello world\r\n');
    await sleep(5);
    for (const id of ['a', 'b']) {
      assert.deepEqual(lines(id), ['proto=2 type=err status=error code=ERR_BAD_FRAME msg=invalid\r\n', 'hello world\r\n']);
    }
    assert.deepEqual(lines('c'), []);
  });

  it('delivers text that never ends in a newline after a short pause', async () => {
    client('a');
    await hub.open('a', PORT);
    manager.inject(PORT, 'Select option> ');
    assert.deepEqual(lines('a'), []);
    await waitFor(() => inbox.a.length === 1);
    assert.deepEqual(lines('a'), ['Select option> ']);
  });

  it('holds an unfinished frame, and drops one that never finishes', async () => {
    client('a');
    await hub.open('a', PORT);
    manager.inject(PORT, 'proto=2 type=err status=err');
    await sleep(30); // longer than the plain-text flush
    assert.deepEqual(lines('a'), []);
    manager.inject(PORT, 'or code=ERR_BUSY msg=busy\r\n');
    await sleep(5);
    assert.deepEqual(lines('a'), ['proto=2 type=err status=error code=ERR_BUSY msg=busy\r\n']);

    manager.inject(PORT, 'proto=2 type=resp sta');
    await sleep(90); // past partialFrameMs
    manager.inject(PORT, 'proto=2 type=err status=error code=ERR_BUSY msg=again\r\n');
    await sleep(5);
    assert.equal(lines('a')[1], 'proto=2 type=err status=error code=ERR_BUSY msg=again\r\n');
  });
});

describe('one frame at a time', () => {
  it('sends the next frame only after the previous one was answered', async () => {
    setup({}, { replyDelayMs: 15 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    const events = [];
    const write = manager.write.bind(manager);
    manager.write = async (p, d) => { events.push('tx'); return write(p, d); };
    manager.on('data', () => events.push('rx'));
    await Promise.all([
      hub.write('a', PORT, frame('pwr.snap', 1)), hub.write('b', PORT, frame('sys.fw', 1)),
      hub.write('a', PORT, frame('pwr.info', 2)), hub.write('b', PORT, frame('sys.id', 2)),
    ]);
    await waitFor(() => inbox.a.length === 2 && inbox.b.length === 2);
    assert.deepEqual(events, ['tx', 'rx', 'tx', 'rx', 'tx', 'rx', 'tx', 'rx']);
  });

  it('moves on when a meter does not answer', async () => {
    client('a');
    await hub.open('a', PORT);
    meter.silent = true;
    const started = Date.now();
    await hub.write('a', PORT, frame('pwr.snap', 1));
    await hub.write('a', PORT, frame('pwr.info', 2));
    const waited = Date.now() - started;
    assert.equal(meter.frames.length, 2);
    assert.ok(waited >= 50, `second frame waited for the first (${waited} ms)`);
    assert.ok(waited < 400, `but not for long (${waited} ms)`);
  });

  it('does not stall when the reply beats the write callback', async () => {
    // One stalled frame costs a whole replyWaitMs, so make that far longer than five
    // frame gaps can take even where a 1 ms timer is rounded up to ~16 ms (Windows).
    setup({ replyWaitMs: 300 });
    client('a');
    await hub.open('a', PORT);
    // A transport that delivers the reply before its write promise settles.
    manager.write = async (portPath, data) => {
      const f = data.match(/req=(\S+)/)[1];
      manager.emit('data', { portPath, data: `proto=2 type=resp status=ok cmd=pwr.snap req=${f} d=1\r\n` });
    };
    const started = Date.now();
    for (let i = 0; i < 5; i++) await hub.write('a', PORT, frame('pwr.snap', i));
    await waitFor(() => inbox.a.length === 5);
    const took = Date.now() - started;
    assert.ok(took < 300, `no frame waited out replyWaitMs (${took} ms)`);
  });

  it('does not wait for a reply to a frame that has no request id', async () => {
    client('a');
    await hub.open('a', PORT);
    meter.silent = true;
    const started = Date.now();
    await hub.write('a', PORT, frame('pwr.snap'));
    await hub.write('a', PORT, frame('pwr.snap'));
    assert.ok(Date.now() - started < 400, 'far less than the wait for a reply');
  });

  it('gives the meter a moment to answer a frame that has no request id before sending the next', async () => {
    setup({ noIdHoldMs: 60, frameGapMs: 0 });
    client('a');
    client('b');
    await hub.open('a', PORT);
    await hub.open('b', PORT);
    const times = [];
    const original = manager.write.bind(manager);
    manager.write = (...args) => { times.push(Date.now()); return original(...args); };
    await Promise.all([
      hub.write('a', PORT, frame('pwr.snap')),
      hub.write('b', PORT, frame('pwr.get', 7, 'met=avg')),
    ]);
    assert.equal(times.length, 2);
    assert.ok(times[1] - times[0] >= 50, `second frame followed after ${times[1] - times[0]} ms`);
  });

  it('refuses new frames when the queue is full, and frames that waited too long', async () => {
    setup({ queueMaxLength: 3, replyWaitMs: 40, queueMaxAgeMs: 50 });
    client('a');
    await hub.open('a', PORT);
    meter.silent = true;
    const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => hub.write('a', PORT, frame('pwr.get', i, `met=m${i}`))));
    const busy = results.filter((r) => r.status === 'rejected');
    assert.ok(busy.length >= 4, `${busy.length} rejected`);
    assert.ok(busy.every((r) => /busy/.test(r.reason.message)));
    assert.ok(meter.frames.length < 8);
  });
});

describe('identical readings are asked for once', () => {
  it('answers every client that asked the same question from one frame on the wire', async () => {
    setup({}, { replyDelayMs: 10 });
    client('a'); client('b'); client('c');
    for (const id of ['a', 'b', 'c']) await hub.open(id, PORT);
    await Promise.all([
      hub.write('a', PORT, frame('pwr.snap', 11)),
      hub.write('b', PORT, frame('pwr.snap', 22)),
      hub.write('c', PORT, frame('pwr.snap', 33)),
    ]);
    await waitFor(() => inbox.a.length === 1 && inbox.b.length === 1 && inbox.c.length === 1);
    assert.equal(meter.frames.length, 1, 'the meter was asked once');
    assert.match(lines('a')[0], /cmd=pwr\.snap req=11 d=/);
    assert.match(lines('b')[0], /cmd=pwr\.snap req=22 d=/);
    assert.match(lines('c')[0], /cmd=pwr\.snap req=33 d=/);
    assert.equal(lines('a')[0].replace('req=11', ''), lines('b')[0].replace('req=22', ''), 'the same answer');
  });

  it('keeps meter traffic at about one window\'s worth however many are watching', async () => {
    setup({}, { replyDelayMs: 4 });
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
    for (const id of ids) { client(id); await hub.open(id, PORT); }
    // Six clients each poll ten times, a few milliseconds apart, as their timers would.
    for (let round = 0; round < 10; round++) {
      await Promise.all(ids.map((id) => hub.write(id, PORT, frame('pwr.snap', round))));
      await waitFor(() => ids.every((id) => inbox[id].length === round + 1));
    }
    assert.equal(meter.frames.length, 10, 'ten frames for sixty readings');
  });

  it('asks again once the answer has arrived', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    await hub.write('a', PORT, frame('pwr.snap', 1));
    await waitFor(() => inbox.a.length === 1);
    meter.watts = 99;
    await hub.write('b', PORT, frame('pwr.snap', 1));
    await waitFor(() => inbox.b.length === 1);
    assert.equal(meter.frames.length, 2);
    assert.match(lines('b')[0], /d=99\.000000/, 'a fresh reading, not the earlier one');
  });

  it('does not share different questions', async () => {
    setup({}, { replyDelayMs: 10 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    await Promise.all([
      hub.write('a', PORT, frame('pwr.get', 1, 'met=avg')),
      hub.write('b', PORT, frame('pwr.get', 1, 'met=peak')),
      hub.write('a', PORT, 'proto=1 type=cmd cmd=sys.id req=2\r\n'),
      hub.write('b', PORT, 'proto=2 type=cmd cmd=sys.id req=2\r\n'),
    ]);
    await waitFor(() => inbox.a.length === 2 && inbox.b.length === 2);
    assert.equal(meter.frames.length, 4);
    assert.match(lines('a')[0], /met=avg/);
    assert.match(lines('b')[0], /met=peak/);
  });

  it('never shares a reading that was asked before a change still on its way', async () => {
    setup({}, { replyDelayMs: 10 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    const before = hub.write('a', PORT, frame('cfg.get', 1, 'key=range'));       // in flight
    const change = hub.write('b', PORT, frame('cfg.set', 2, 'key=range val=2')); // queued behind it
    const after = hub.write('b', PORT, frame('cfg.get', 3, 'key=range'));        // must see the change
    await Promise.all([before, change, after]);
    await waitFor(() => inbox.a.length === 1 && inbox.b.length === 2);
    assert.deepEqual(meter.commands(), ['cfg.get', 'cfg.set', 'cfg.get']);
    assert.match(lines('a')[0], /req=1 key=range val=1/);
    assert.match(lines('b')[1], /req=3 key=range val=2/);
  });

  it('never shares anything that is not a plain read', async () => {
    setup({}, { replyDelayMs: 10 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    await Promise.all([
      hub.write('a', PORT, frame('sys.save', 1)), hub.write('b', PORT, frame('sys.save', 1)),
      hub.write('a', PORT, 'ping\r\n'), hub.write('b', PORT, 'ping\r\n'),
      hub.write('a', PORT, 'proto=2 type=cmd cmd=pwr.snap\r\n'), hub.write('b', PORT, 'proto=2 type=cmd cmd=pwr.snap\r\n'),
    ]);
    assert.equal(meter.raw.length, 6);
  });

  it('still answers the others when one of the askers leaves', async () => {
    setup({}, { replyDelayMs: 15 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    await Promise.all([hub.write('a', PORT, frame('sys.fw', 5)), hub.write('b', PORT, frame('sys.fw', 6))]);
    await hub.detachClient('a');
    await waitFor(() => inbox.b.length === 1);
    assert.match(lines('b')[0], /req=6 fver=/);
    assert.deepEqual(lines('a'), []);
    assert.equal(meter.frames.length, 1);
  });

  it('does not let a view-only client ride along on anything but a read', async () => {
    setup({}, { replyDelayMs: 10 });
    client('owner', { isLocal: true });
    client('viewer', { permissions: {} });
    await hub.open('owner', PORT); await hub.open('viewer', PORT);
    const save = hub.write('owner', PORT, frame('sys.save', 1));
    await assert.rejects(hub.write('viewer', PORT, frame('sys.save', 1)), /turned off on the host/);
    await save;
    assert.equal(meter.frames.length, 1);
  });
});

describe('identical readings: nobody is left without an answer', () => {
  it('asks again for a client whose question came after the answer, even before the write has finished', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    // A busy host: the meter's reply is read before the write is reported as done.
    manager.write = async (portPath, data) => {
      const reply = meter.handle(String(data).replace(/\r?\n$/, ''));
      manager.emit('data', { portPath, data: `${reply}\r\n` });
      await sleep(20);
    };
    const first = hub.write('a', PORT, frame('pwr.snap', 1));
    await waitFor(() => inbox.a.length === 1);
    const second = hub.write('b', PORT, frame('pwr.snap', 7));
    await Promise.all([first, second]);
    await waitFor(() => inbox.b.length === 1);
    assert.match(lines('b')[0], /cmd=pwr\.snap req=7 /);
    assert.equal(inbox.a.length, 1);
    assert.equal(meter.frames.length, 2);
  });

  it('still answers a client that joins a reading after another client has let go of the port', async () => {
    setup({ replyWaitMs: 300 }, { replyDelayMs: 40 });
    client('a'); client('b'); client('c');
    await hub.open('a', PORT); await hub.open('b', PORT); await hub.open('c', PORT);
    const first = hub.write('a', PORT, frame('pwr.snap', 1));
    await sleep(5);
    await hub.close('c', PORT);
    const second = hub.write('b', PORT, frame('pwr.snap', 7));
    await Promise.all([first, second]);
    await waitFor(() => inbox.a.length === 1 && inbox.b.length === 1);
    assert.match(lines('a')[0], / req=1 /);
    assert.match(lines('b')[0], / req=7 /);
    assert.equal(meter.frames.length, 1, 'one question on the wire');
    assert.equal(inbox.c.length, 0);
  });

  it('still answers a client that joins a reading whose only asker has just left', async () => {
    setup({ replyWaitMs: 300 }, { replyDelayMs: 40 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    const first = hub.write('a', PORT, frame('pwr.snap', 1));
    await sleep(5);
    await hub.close('a', PORT);
    const second = hub.write('b', PORT, frame('pwr.snap', 7));
    await Promise.all([first, second]);
    await waitFor(() => inbox.b.length === 1);
    assert.match(lines('b')[0], / req=7 /);
    assert.equal(inbox.a.length, 0);
    assert.equal(hub.ports.get(PORT).requests.size, 0);
  });

  it('gives every client exactly its own answers through a meter that is slow, silent or late at random', async () => {
    setup({ replyWaitMs: 25, queueMaxAgeMs: 5000 });
    const ids = ['a', 'b', 'c', 'd'].map((id) => client(id));
    for (const id of ids) await hub.open(id, PORT);
    let seed = 12345;
    const random = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    // Replies come back after 0 to 40 ms (some after the hub has stopped waiting), one in
    // twelve never, and now and then twice.
    manager.write = async (portPath, data) => {
      const reply = meter.handle(String(data).replace(/\r?\n$/, ''));
      const roll = random();
      if (roll < 1 / 12) return;
      const send = () => { if (manager.isOpen(portPath)) manager.emit('data', { portPath, data: `${reply}\r\n` }); };
      setTimeout(send, Math.floor(random() * 40));
      if (roll > 0.95) setTimeout(send, 45);
    };
    const asked = { a: new Map(), b: new Map(), c: new Map(), d: new Map() };
    const metrics = ['avg', 'pep', 'inst'];
    const writes = [];
    for (let round = 0; round < 60; round++) {
      for (const id of ids) {
        const req = `${id}${round}`;
        const met = metrics[Math.floor(random() * metrics.length)];
        asked[id].set(req, met);
        const write = hub.write(id, PORT, frame('pwr.get', req, `met=${met}`));
        write.catch(() => {}); // d's queued writes are refused when it closes at round 30; counted below
        writes.push(write);
      }
      if (round === 30) { await hub.close('d', PORT); await hub.open('d', PORT); }
      await sleep(Math.floor(random() * 6));
    }
    await Promise.allSettled(writes);
    await sleep(120);
    let answered = 0;
    for (const id of ids) {
      const seen = new Set();
      for (const line of lines(id)) {
        const req = / req=(\S+)/.exec(line)[1];
        const met = / met=(\S+)/.exec(line)[1];
        assert.ok(asked[id].has(req), `${id} was sent a reply to ${req}, which it never asked`);
        assert.equal(met, asked[id].get(req), `${id} ${req} got the answer to another question`);
        assert.ok(!seen.has(req), `${id} got ${req} twice`);
        seen.add(req);
        answered += 1;
      }
    }
    assert.ok(answered > 150, `${answered} of 240 answered`);
    assert.ok(meter.frames.length < 240, 'identical questions were shared');
  });
});

describe('sharing a port', () => {
  it('opens the port once and closes it when the last client lets go', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT); await hub.open('a', PORT);
    assert.equal(manager.openCount.get(PORT), 1);
    await hub.close('a', PORT);
    assert.ok(manager.isOpen(PORT), 'still open for b');
    assert.equal(hub.isOpenFor('a', PORT), false);
    await hub.write('b', PORT, frame('sys.id', 1));
    await waitFor(() => inbox.b.length === 1);
    await hub.close('b', PORT);
    assert.equal(manager.isOpen(PORT), false);
  });

  it('opens once when two clients ask at the same moment', async () => {
    client('a'); client('b');
    await Promise.all([hub.open('a', PORT), hub.open('b', PORT)]);
    assert.equal(manager.openCount.get(PORT), 1);
    assert.ok(hub.isOpenFor('a', PORT) && hub.isOpenFor('b', PORT));
  });

  it('refuses a write from a client that has not opened the port', async () => {
    client('a'); client('b');
    await hub.open('a', PORT);
    await assert.rejects(hub.write('b', PORT, frame('sys.id', 1)), /Serial port not open/);
    assert.equal(meter.frames.length, 0);
  });

  it('close without a path releases every port the client holds', async () => {
    const second = new SimMeter({ path: '/dev/ttyACM1', uid: 'FFEEDDCCBBAA998877665544' });
    manager.addMeter(second);
    client('a');
    await hub.open('a', PORT); await hub.open('a', second.path);
    await hub.close('a');
    assert.deepEqual(manager.list(), []);
  });

  it('detaching a client releases its ports and forgets its pending replies', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    meter.silent = true;
    await hub.write('a', PORT, frame('sys.id', 1));
    const wireReq = meter.frames[0].req;
    await hub.detachClient('a');
    assert.equal(hub.hasClient('a'), false);
    assert.ok(manager.isOpen(PORT));
    manager.inject(PORT, `proto=2 type=resp status=ok cmd=sys.id req=${wireReq} uid=AA dname=x\r\n`);
    await sleep(5);
    assert.deepEqual(lines('b'), [], 'a late reply for a departed client goes to nobody');
    await hub.detachClient('b');
    assert.equal(manager.isOpen(PORT), false);
    await hub.detachClient('nobody'); // harmless
  });

  it('rejects calls from an unknown client', async () => {
    await assert.rejects(hub.open('ghost', PORT), /Unknown client/);
    await assert.rejects(hub.write('ghost', PORT, 'x'), /Unknown client/);
  });
});

describe('a meter that goes away', () => {
  it('fails writes after an unplug and reconnects after a replug', async () => {
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    manager.unplug(PORT);
    await assert.rejects(hub.write('a', PORT, frame('sys.id', 1)), /Serial port not open/);
    await assert.rejects(hub.open('a', PORT), /Not a DWM meter port|Failed to open/);
    manager.replug(PORT);
    hub._listCache = null;
    await hub.open('a', PORT);
    await hub.write('a', PORT, frame('sys.id', 2));
    await waitFor(() => inbox.a.length === 1);
    assert.equal(hub.isOpenFor('b', PORT), false, 'b reconnects on its own, as a single window does');
  });

  it('rejects frames that were queued when the port closed', async () => {
    client('a');
    await hub.open('a', PORT);
    meter.silent = true;
    const first = hub.write('a', PORT, frame('pwr.snap', 1));
    const second = hub.write('a', PORT, frame('pwr.info', 2));
    await first;
    manager.unplug(PORT);
    await assert.rejects(second, /Serial port not open/);
  });

  it('reopens a silent port for everyone when a client asks again', async () => {
    setup({ staleAfterMs: 30, replyWaitMs: 10 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    meter.silent = true;
    await hub.write('a', PORT, frame('pwr.snap', 1));
    await sleep(90)   // well past staleAfterMs, whatever the clock's resolution;
    await hub.close('a', PORT);          // the watchdog: close, then open again
    await hub.open('a', PORT);
    assert.equal(manager.openCount.get(PORT), 2, 'the transport was really reopened');
    assert.ok(hub.isOpenFor('b', PORT), 'the other client kept its place');
    meter.silent = false;
    await hub.write('b', PORT, frame('sys.id', 7));
    await waitFor(() => inbox.b.length === 1);
  });

  it('does not reopen a healthy port just because a client asks again', async () => {
    setup({ staleAfterMs: 30 });
    client('a'); client('b');
    await hub.open('a', PORT); await hub.open('b', PORT);
    await hub.write('a', PORT, frame('pwr.snap', 1));
    await waitFor(() => inbox.a.length === 1);
    await sleep(45);
    await hub.open('b', PORT);
    assert.equal(manager.openCount.get(PORT), 1);
  });
});

describe('remote clients', () => {
  it('lets a view-only client read but not change anything', async () => {
    client('viewer', { permissions: {} });
    await hub.open('viewer', PORT);
    await hub.write('viewer', PORT, frame('pwr.snap', 1));
    await waitFor(() => inbox.viewer.length === 1);

    for (const data of [
      frame('cfg.set', 2, 'key=range val=2'),
      frame('sys.nset', 3, 'name=mine'),
      frame('sys.save', 4),
      frame('sys.rst', 5),
      frame('sys.dfu', 6),
      'anything at all\r\n',
      frame('pwr.snap', 7).trimEnd(),                          // no terminator
      frame('pwr.snap', 8) + frame('sys.dfu', 9),              // a permitted frame carrying a refused one
    ]) {
      await assert.rejects(hub.write('viewer', PORT, data), (error) => {
        assert.equal(error.code, 'NOT_ALLOWED');
        assert.match(error.message, /turned off on the host/);
        return true;
      });
    }
    assert.deepEqual(meter.commands(), ['pwr.snap'], 'nothing refused ever reached the meter');
  });

  it('applies each permission on its own', async () => {
    const cases = [
      ['meterSettings', frame('cfg.set', 1, 'key=bright val=3'), frame('sys.rst', 2)],
      ['meterRestart', frame('sys.rst', 1), frame('sys.dfu', 2)],
      ['firmware', frame('sys.dfu', 1), frame('cfg.set', 2, 'key=bright val=3')],
      ['rawCommands', 'free text\r\n', frame('sys.rst', 2)],
    ];
    for (const [permission, allowed, refused] of cases) {
      setup();
      client('r', { permissions: { [permission]: true } });
      await hub.open('r', PORT);
      await hub.write('r', PORT, allowed);
      await assert.rejects(hub.write('r', PORT, refused), /turned off on the host/, permission);
      assert.equal(meter.raw.length, 1, permission);
      await hub.dispose();
    }
    setup();
  });

  it('follows a permission change at once', async () => {
    let permissions = {};
    client('r', { permissions: () => permissions });
    await hub.open('r', PORT);
    await assert.rejects(hub.write('r', PORT, frame('sys.save', 1)), /turned off/);
    permissions = { allowAll: true };
    await hub.write('r', PORT, frame('sys.save', 2));
    permissions = {};
    await assert.rejects(hub.write('r', PORT, frame('sys.save', 3)), /turned off/);
    assert.deepEqual(meter.commands(), ['sys.save']);
  });

  it('never restricts the desktop window', async () => {
    client('local', { isLocal: true, permissions: {} });
    await hub.open('local', PORT);
    await hub.write('local', PORT, frame('sys.rst', 1));
    await hub.write('local', PORT, 'raw text\r\n');
    assert.equal(meter.raw.length, 2);
  });

  it('only opens ports the host lists as DWM meters', async () => {
    manager.listPorts = () => [meter.portInfo(), { path: '/dev/ttyUSB7', vendorId: '10c4', productId: 'ea60', manufacturer: 'Silicon Labs' }];
    client('r', { permissions: { allowAll: true } });
    await assert.rejects(hub.open('r', '/dev/ttyUSB7'), /Not a DWM meter port/);
    await assert.rejects(hub.open('r', '/etc/passwd'), /Not a DWM meter port/);
    await assert.rejects(hub.open('r', ''), /path is required/);
    await hub.open('r', PORT);
    assert.deepEqual(manager.list(), [PORT]);
  });

  it('limits the size and type of a write', async () => {
    client('r', { permissions: { allowAll: true } });
    await hub.open('r', PORT);
    await assert.rejects(hub.write('r', PORT, 'x'.repeat(5000)), /too long/);
    await assert.rejects(hub.write('r', PORT, { toString: () => 'x' }), /must be text/);
    await hub.write('r', PORT, '');
    assert.equal(meter.raw.length, 0);
  });
});

describe('listPorts', () => {
  it('answers several clients from one scan', async () => {
    let scans = 0;
    const real = manager.listPorts.bind(manager);
    hub._listPorts = async () => { scans += 1; await sleep(5); return real(); };
    const [x, y, z] = await Promise.all([hub.listPorts(), hub.listPorts(), hub.listPorts()]);
    await hub.listPorts();
    assert.equal(scans, 1);
    assert.equal(x, y);
    assert.equal(y, z);
    assert.equal(x[0].path, PORT);
  });

  it('keeps scanning when the computer\'s clock is set back', async () => {
    setup({ listCacheMs: 10 });
    let scans = 0;
    hub._listPorts = async () => { scans += 1; return manager.listPorts(); };
    const realNow = Date.now;
    try {
      await hub.listPorts();
      Date.now = () => realNow() - 6 * 60 * 60 * 1000; // someone corrected the date by six hours
      await sleep(20);
      await hub.listPorts();
    } finally {
      Date.now = realNow;
    }
    assert.equal(scans, 2);
  });

  it('scans again once the cache is old', async () => {
    setup({ listCacheMs: 10 });
    let scans = 0;
    hub._listPorts = async () => { scans += 1; return manager.listPorts(); };
    await hub.listPorts();
    await sleep(20);
    await hub.listPorts();
    assert.equal(scans, 2);
  });
});
