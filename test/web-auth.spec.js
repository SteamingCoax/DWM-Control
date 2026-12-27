'use strict';
// lib/remote-access/auth.js: password hashing, sign-in throttling, sessions.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { hashPassword, verifyPassword, validatePassword, isPasswordRecord, LoginLimiter, SessionStore } = require('../lib/remote-access/auth');

describe('passwords', () => {
  it('requires a reasonable password', () => {
    assert.match(validatePassword('short'), /at least 8/);
    assert.match(validatePassword('aaaaaaaaaa'), /less repetitive/);
    assert.match(validatePassword('x'.repeat(300)), /at most 256/);
    assert.match(validatePassword(12345678), /Enter a password/);
    assert.equal(validatePassword('correct horse'), null);
  });

  it('hashes with a random salt and verifies only the right password', async () => {
    const a = await hashPassword('correct horse');
    const b = await hashPassword('correct horse');
    assert.ok(isPasswordRecord(a));
    assert.notEqual(a.salt, b.salt);
    assert.notEqual(a.hash, b.hash);
    assert.equal(JSON.stringify(a).includes('correct horse'), false);
    assert.equal(await verifyPassword('correct horse', a), true);
    assert.equal(await verifyPassword('correct horsf', a), false);
    assert.equal(await verifyPassword('', a), false);
    assert.equal(await verifyPassword(undefined, a), false);
    assert.equal(await verifyPassword({ length: 12 }, a), false);
    assert.equal(await verifyPassword('x'.repeat(100000), a), false);
  });

  it('refuses to hash a weak password', async () => {
    await assert.rejects(hashPassword('short'), /at least 8/);
  });

  it('rejects malformed or implausible stored records', async () => {
    const good = await hashPassword('correct horse');
    for (const bad of [null, {}, { ...good, algo: 'md5' }, { ...good, N: 2 }, { ...good, N: 2 ** 30 }, { ...good, salt: 5 }, { ...good, hash: '' }, { ...good, salt: '' }]) {
      assert.equal(await verifyPassword('correct horse', bad), false);
    }
  });
});

describe('LoginLimiter', () => {
  function make(options = {}) {
    let now = 1000000;
    const limiter = new LoginLimiter({ now: () => now, ...options });
    return { limiter, advance: (ms) => { now += ms; } };
  }

  it('locks an address after five failures and doubles the wait', () => {
    const { limiter, advance } = make();
    for (let i = 0; i < 4; i++) limiter.fail('1.2.3.4');
    assert.equal(limiter.check('1.2.3.4').allowed, true);
    limiter.fail('1.2.3.4');
    const first = limiter.check('1.2.3.4');
    assert.equal(first.allowed, false);
    assert.equal(first.retryAfterMs, 30000);
    assert.equal(limiter.check('5.6.7.8').allowed, true, 'other addresses are unaffected');
    advance(30001);
    assert.equal(limiter.check('1.2.3.4').allowed, true);
    limiter.fail('1.2.3.4');
    assert.equal(limiter.check('1.2.3.4').retryAfterMs, 60000);
    for (let i = 0; i < 20; i++) { advance(16 * 60 * 1000 - 1); limiter.entries.get('1.2.3.4').lastAt = limiter.now(); limiter.fail('1.2.3.4'); }
    assert.equal(limiter.check('1.2.3.4').retryAfterMs, 15 * 60 * 1000, 'capped');
  });

  it('does not end a lock-out early when the computer\'s date is set forward', () => {
    const limiter = new LoginLimiter(); // its own clock
    for (let i = 0; i < 5; i++) limiter.fail('1.2.3.4');
    const realNow = Date.now;
    try {
      Date.now = () => realNow() + 24 * 60 * 60 * 1000;
      const check = limiter.check('1.2.3.4');
      assert.equal(check.allowed, false);
      assert.ok(check.retryAfterMs > 29000 && check.retryAfterMs <= 30000, `${check.retryAfterMs} ms left`);
      assert.equal(limiter.isLocked('1.2.3.4'), true);
    } finally {
      Date.now = realNow;
    }
  });

  it('forgives after a success, and after a quiet period', () => {
    const { limiter, advance } = make();
    for (let i = 0; i < 4; i++) limiter.fail('a');
    limiter.succeed('a');
    for (let i = 0; i < 4; i++) limiter.fail('a');
    assert.equal(limiter.check('a').allowed, true);
    advance(16 * 60 * 1000);
    limiter.fail('a');
    assert.equal(limiter.check('a').allowed, true, 'the old failures expired');
  });

  it('slows everyone down during a flood from many addresses', () => {
    const { limiter, advance } = make();
    for (let i = 0; i < 40; i++) limiter.fail(`10.0.0.${i}`);
    assert.equal(limiter.check('192.168.1.1').allowed, false);
    advance(60001);
    assert.equal(limiter.check('192.168.1.1').allowed, true);
  });

  it('checks one password at a time, with a short line behind it', async () => {
    const { limiter } = make({ maxWaiting: 2 });
    const order = [];
    const first = await limiter.acquire();
    const second = limiter.acquire().then((release) => { order.push('second'); return release; });
    const third = limiter.acquire().then((release) => { order.push('third'); return release; });
    await assert.rejects(limiter.acquire(), /Too many sign-ins at once/);
    assert.equal(limiter.check('a').allowed, false, 'the line is full');
    assert.deepEqual(order, []);
    first();
    const releaseSecond = await second;
    assert.deepEqual(order, ['second']);
    assert.equal(limiter.check('a').allowed, true);
    releaseSecond();
    (await third)();
    assert.deepEqual(order, ['second', 'third']);
    assert.equal(limiter.active, 0);
    (await limiter.acquire())();
    assert.equal(limiter.active, 0);
  });

  it('does not grow without bound', () => {
    const { limiter } = make({ maxTracked: 50, globalLimit: 1e9 });
    for (let i = 0; i < 500; i++) limiter.fail(`k${i}`);
    assert.equal(limiter.entries.size, 50);
  });
});

describe('SessionStore', () => {
  function make(options = {}) {
    let now = 5000000;
    const store = new SessionStore({ now: () => now, ...options });
    return { store, advance: (ms) => { now += ms; } };
  }

  it('creates unguessable tokens and keeps only their hash', () => {
    const { store } = make();
    const a = store.create({ address: '10.0.0.2' });
    const b = store.create();
    assert.match(a.token, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a.token, b.token);
    assert.equal(JSON.stringify([...store.sessions]).includes(a.token), false);
    assert.equal(store.get(a.token).address, '10.0.0.2');
    assert.equal(store.get(`${a.token}x`), null);
    assert.equal(store.get(''), null);
    assert.equal(store.get(undefined), null);
    assert.equal(store.get('x'.repeat(500)), null);
  });

  it('expires after idling, and after the absolute lifetime even when busy', () => {
    const { store, advance } = make({ idleMs: 1000, absoluteMs: 5000 });
    const { token } = store.create();
    advance(900); assert.ok(store.get(token));
    advance(900); assert.ok(store.get(token), 'use keeps it alive');
    advance(1001); assert.equal(store.get(token), null, 'idle too long');

    const busy = store.create().token;
    for (let i = 0; i < 5; i++) { advance(900); assert.ok(store.get(busy)); }
    advance(900);
    assert.equal(store.get(busy), null, 'absolute lifetime reached');
  });

  it('destroys sessions and reports each one', () => {
    const { store } = make();
    const gone = [];
    store.onDestroyed = (id) => gone.push(id);
    const a = store.create(); const b = store.create();
    assert.equal(store.destroy(a.session.id), true);
    assert.equal(store.destroy(a.session.id), false);
    assert.equal(store.get(a.token), null);
    store.destroyAll();
    assert.equal(store.get(b.token), null);
    assert.deepEqual(gone, [a.session.id, b.session.id]);
    assert.equal(store.size, 0);
  });

  it('evicts the oldest session when full', () => {
    const { store } = make({ maxSessions: 2 });
    const gone = [];
    store.onDestroyed = (id) => gone.push(id);
    const a = store.create(); store.create(); const c = store.create();
    assert.equal(store.size, 2);
    assert.equal(store.get(a.token), null);
    assert.ok(store.get(c.token));
    assert.deepEqual(gone, [a.session.id]);
  });

  it('sweep removes expired sessions', () => {
    const { store, advance } = make({ idleMs: 1000 });
    store.create(); store.create();
    advance(2000);
    const fresh = store.create();
    store.sweep();
    assert.equal(store.size, 1);
    assert.ok(store.get(fresh.token));
  });
});
