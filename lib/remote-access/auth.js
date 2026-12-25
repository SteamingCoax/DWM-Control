// Password hashing, sign-in throttling and sessions for network access.
// Pure Node (crypto only).

const crypto = require('crypto');
const { performance } = require('perf_hooks');

// scrypt at one of the parameter sets OWASP lists (N=2^16, r=8, p=2): 64 MB and a few
// tenths of a second per check. The memory is the point (it is what makes guessing
// expensive), so checks run one at a time and the 64 MB goes back to the system as soon
// as each one finishes. The parameters are stored with each hash, so they can be raised
// later without invalidating existing passwords.
const SCRYPT = { N: 65536, r: 8, p: 2, keyLength: 32, saltLength: 16 };

// The passwords tried first by anyone guessing. Not a strength rating: just a refusal to
// accept the handful that are effectively no password at all.
const COMMON_PASSWORDS = new Set([
  'password', 'password1', 'password12', 'password123', 'passw0rd', '12345678', '123456789', '1234567890',
  '87654321', 'qwertyui', 'qwertyuiop', 'qwerty123', '1q2w3e4r', '1q2w3e4r5t', 'iloveyou', 'letmein1', 'letmein123',
  'admin123', 'administrator', 'welcome1', 'welcome123', 'changeme', 'changeme1', 'default1', 'raspberry',
  'raspberrypi', 'abcd1234', 'abc12345', 'baseball', 'football',
  'sunshine', 'princess', 'trustno1', 'superman', 'starwars', 'computer', 'internet',
]);
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 256;

// options.alsoRefuse: more passwords to turn away, such as the app's own name.
function validatePassword(password, options = {}) {
  if (typeof password !== 'string') return 'Enter a password.';
  if (password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > MAX_PASSWORD_LENGTH) return `Use at most ${MAX_PASSWORD_LENGTH} characters.`;
  if (new Set(password).size < 4) return 'Use a less repetitive password.';
  const lowered = password.toLowerCase();
  const also = Array.isArray(options.alsoRefuse) ? options.alsoRefuse.map((p) => String(p).toLowerCase()) : [];
  if (COMMON_PASSWORDS.has(lowered) || also.includes(lowered)) return 'That password is too easy to guess. Choose another.';
  return null;
}

function scrypt(password, salt, params) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, params.keyLength, { N: params.N, r: params.r, p: params.p, maxmem: 256 * 1024 * 1024 }, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
}

async function hashPassword(password, options = {}) {
  const problem = validatePassword(password, options);
  if (problem) throw new Error(problem);
  const salt = crypto.randomBytes(SCRYPT.saltLength);
  const key = await scrypt(password.normalize('NFKC'), salt, SCRYPT);
  return {
    algo: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
    salt: salt.toString('base64'), hash: key.toString('base64'),
  };
}

function isPasswordRecord(record) {
  return Boolean(record && record.algo === 'scrypt'
    && typeof record.salt === 'string' && typeof record.hash === 'string'
    && Number.isInteger(record.N) && Number.isInteger(record.r) && Number.isInteger(record.p)
    && record.N >= 1024 && record.N <= 1048576 && record.r >= 1 && record.r <= 32 && record.p >= 1 && record.p <= 16);
}

async function verifyPassword(password, record) {
  if (!isPasswordRecord(record) || typeof password !== 'string') return false;
  if (password.length === 0 || password.length > MAX_PASSWORD_LENGTH) return false;
  let expected;
  let salt;
  try {
    expected = Buffer.from(record.hash, 'base64');
    salt = Buffer.from(record.salt, 'base64');
  } catch (_) {
    return false;
  }
  if (expected.length < 16 || salt.length < 8) return false;
  const key = await scrypt(password.normalize('NFKC'), salt, { ...record, keyLength: expected.length });
  return key.length === expected.length && crypto.timingSafeEqual(key, expected);
}

// ─── Sign-in throttling ──────────────────────────────────────────────────────
// Per address: after `freeAttempts` failures the address is locked out, doubling
// each time up to `maxLockMs`. Across all addresses: a flood of failures slows every
// sign-in down. Password checks run one at a time, with a short line behind the one
// in progress, because each is deliberately expensive and a small host has little to spare.

class LoginLimiter {
  constructor(options = {}) {
    this.freeAttempts = options.freeAttempts ?? 5;
    this.baseLockMs = options.baseLockMs ?? 30 * 1000;
    this.maxLockMs = options.maxLockMs ?? 15 * 60 * 1000;
    this.windowMs = options.windowMs ?? 15 * 60 * 1000;
    this.globalLimit = options.globalLimit ?? 40;
    this.globalLockMs = options.globalLockMs ?? 60 * 1000;
    this.maxConcurrent = options.maxConcurrent ?? 1;
    this.maxWaiting = options.maxWaiting ?? 8;
    this.waiting = [];
    this.maxTracked = options.maxTracked ?? 2048;
    this.now = options.now || (() => performance.now()); // lock-outs are durations: setting the computer's date must not end one early
    this.entries = new Map();   // key -> { failures, lockedUntil, lastAt }
    this.globalFailures = [];
    this.globalLockedUntil = 0;
    this.active = 0;
  }

  // { allowed, retryAfterMs }
  check(key) {
    const now = this.now();
    if (this.globalLockedUntil > now) return { allowed: false, retryAfterMs: this.globalLockedUntil - now };
    if (this.waiting.length >= this.maxWaiting) return { allowed: false, retryAfterMs: 2000 };
    const entry = this.entries.get(key);
    if (entry && entry.lockedUntil > now) return { allowed: false, retryAfterMs: entry.lockedUntil - now };
    return { allowed: true, retryAfterMs: 0 };
  }

  // Whether this address (or everyone) is locked out right now.
  isLocked(key) {
    const now = this.now();
    if (this.globalLockedUntil > now) return true;
    const entry = this.entries.get(key);
    return Boolean(entry && entry.lockedUntil > now);
  }

  // Wait for a turn to check a password. Resolves with a function that gives the turn
  // up; rejects when too many are already waiting.
  acquire() {
    const release = () => {
      const next = this.waiting.shift();
      if (next) next(release);
      else this.active = Math.max(0, this.active - 1);
    };
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(release);
    }
    if (this.waiting.length >= this.maxWaiting) return Promise.reject(new Error('Too many sign-ins at once'));
    return new Promise((resolve) => this.waiting.push(resolve));
  }

  fail(key) {
    const now = this.now();
    let entry = this.entries.get(key);
    if (!entry || now - entry.lastAt > this.windowMs) entry = { failures: 0, lockedUntil: 0, lastAt: now };
    entry.failures += 1;
    entry.lastAt = now;
    if (entry.failures >= this.freeAttempts) {
      const over = entry.failures - this.freeAttempts;
      entry.lockedUntil = now + Math.min(this.maxLockMs, this.baseLockMs * 2 ** Math.min(over, 10));
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    if (this.entries.size > this.maxTracked) this.entries.delete(this.entries.keys().next().value);

    this.globalFailures = this.globalFailures.filter((t) => now - t < this.windowMs);
    this.globalFailures.push(now);
    if (this.globalFailures.length >= this.globalLimit) {
      this.globalLockedUntil = now + this.globalLockMs;
      this.globalFailures = [];
    }
  }

  succeed(key) {
    this.entries.delete(key);
  }
}

// ─── Sessions ────────────────────────────────────────────────────────────────
// The browser holds a random token in a cookie; the server keeps only its hash.

class SessionStore {
  constructor(options = {}) {
    this.idleMs = options.idleMs ?? 12 * 60 * 60 * 1000;
    this.absoluteMs = options.absoluteMs ?? 7 * 24 * 60 * 60 * 1000;
    this.maxSessions = options.maxSessions ?? 32;
    this.now = options.now || (() => Date.now());
    this.sessions = new Map(); // id (hash of token) -> session
  }

  static hashToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
  }

  create(meta = {}) {
    const token = crypto.randomBytes(32).toString('base64url');
    const id = SessionStore.hashToken(token);
    const now = this.now();
    const session = { id, createdAt: now, lastSeenAt: now, address: meta.address || '', userAgent: meta.userAgent || '' };
    this.sessions.set(id, session);
    while (this.sessions.size > this.maxSessions) {
      const oldest = this.sessions.keys().next().value;
      this.sessions.delete(oldest);
      if (typeof this.onDestroyed === 'function') this.onDestroyed(oldest);
    }
    return { token, session };
  }

  _expired(session, now) {
    return now - session.lastSeenAt > this.idleMs || now - session.createdAt > this.absoluteMs;
  }

  // Returns the live session for a cookie token, refreshing its idle timer.
  get(token, { touch = true } = {}) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 128) return null;
    const id = SessionStore.hashToken(token);
    const session = this.sessions.get(id);
    if (!session) return null;
    const now = this.now();
    if (this._expired(session, now)) {
      this.destroy(id);
      return null;
    }
    if (touch) session.lastSeenAt = now;
    return session;
  }

  getById(id) {
    return this.sessions.get(id) || null;
  }

  touchById(id) {
    const session = this.sessions.get(id);
    if (session) session.lastSeenAt = this.now();
  }

  destroy(id) {
    if (!this.sessions.delete(id)) return false;
    if (typeof this.onDestroyed === 'function') this.onDestroyed(id);
    return true;
  }

  destroyAll() {
    for (const id of [...this.sessions.keys()]) this.destroy(id);
  }

  sweep() {
    const now = this.now();
    for (const [id, session] of [...this.sessions]) {
      if (this._expired(session, now)) this.destroy(id);
    }
  }

  get size() {
    return this.sessions.size;
  }
}

module.exports = {
  hashPassword,
  verifyPassword,
  validatePassword,
  isPasswordRecord,
  LoginLimiter,
  SessionStore,
  MIN_PASSWORD_LENGTH,
  MAX_PASSWORD_LENGTH,
};
