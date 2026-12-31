'use strict';
// Reading a pairing code: the text a computer running lib/remote-access shows so that
// another device can find it and recognise it.
//
//   <scheme>://pair?v=1&k=<key fingerprint>&p=<port>&a=<address>&a=<address>&n=<name>
//
// The code says where the computer is and what its key looks like. It never carries the
// password, and nothing here connects anywhere: a code is only text until the user types
// the password for it.

const FORMAT = 1;
const KEY_PIN_RE = /^[A-Za-z0-9_-]{43}$/;      // SHA-256, base64url, no padding
const ADDRESS_RE = /^[A-Za-z0-9.:-]{1,253}$/;  // an IP address or a host name, nothing else
const MAX_CODE_LENGTH = 2048;
const MAX_ADDRESSES = 8;
const MAX_NAME_LENGTH = 48;

class PairingCodeError extends Error {
  // code: NOT_A_CODE (some other text), NEWER_FORMAT (from a newer app than this one),
  // INCOMPLETE (a part is missing or damaged).
  constructor(code, message) {
    super(message);
    this.name = 'PairingCodeError';
    this.code = code;
  }
}

function isKeyPin(value) {
  return typeof value === 'string' && KEY_PIN_RE.test(value);
}

function isAddress(value) {
  return typeof value === 'string' && ADDRESS_RE.test(value);
}

function isPort(value) {
  return Number.isInteger(value) && value >= 1 && value <= 65535;
}

// A name is shown to the user and written to a settings file: no control characters.
function cleanName(value, fallback) {
  const name = String(value || '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').replace(/\s+/g, ' ').trim();
  return name ? name.slice(0, MAX_NAME_LENGTH) : fallback;
}

// Returns { keyPin, port, addresses, name }, or throws a PairingCodeError.
function parsePairingCode(text, { scheme, fallbackName = 'Computer' } = {}) {
  if (typeof scheme !== 'string' || !/^[a-z][a-z0-9+.-]*$/.test(scheme)) throw new TypeError('parsePairingCode needs the scheme to expect');
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed || trimmed.length > MAX_CODE_LENGTH) throw new PairingCodeError('NOT_A_CODE', 'That is not a pairing code.');

  const prefix = `${scheme}://pair?`;
  if (trimmed.slice(0, prefix.length).toLowerCase() !== prefix) throw new PairingCodeError('NOT_A_CODE', 'That is not a pairing code.');
  const query = new URLSearchParams(trimmed.slice(prefix.length).split('#')[0]);

  const versionText = query.get('v') || '';
  if (!/^[0-9]{1,6}$/.test(versionText)) throw new PairingCodeError('INCOMPLETE', 'The pairing code is incomplete.');
  const version = Number(versionText);
  if (version > FORMAT) throw new PairingCodeError('NEWER_FORMAT', 'The pairing code comes from a newer version than this app understands.');
  if (version !== FORMAT) throw new PairingCodeError('INCOMPLETE', 'The pairing code is incomplete.');

  const keyPin = query.get('k');
  const portText = query.get('p') || '';
  const port = /^[0-9]{1,5}$/.test(portText) ? Number(portText) : NaN;
  const addresses = [...new Set(query.getAll('a').filter(isAddress))].slice(0, MAX_ADDRESSES);
  if (!isKeyPin(keyPin) || !isPort(port) || addresses.length === 0) {
    throw new PairingCodeError('INCOMPLETE', 'The pairing code is incomplete.');
  }
  return { keyPin, port, addresses, name: cleanName(query.get('n'), fallbackName) };
}

module.exports = { parsePairingCode, PairingCodeError, isKeyPin, isAddress, isPort, cleanName, MAX_ADDRESSES };
