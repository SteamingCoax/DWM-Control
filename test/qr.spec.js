'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { encodeQr, MAX_VERSION } = require('../lib/remote-access/qr');

const digest = (qr) => crypto.createHash('sha256').update(qr.rows.join('\n')).digest('hex').slice(0, 16);
const FINDER = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111'];

describe('encodeQr', () => {
  it('draws a square of the right size with the three finder patterns, timing lines and dark module', () => {
    for (const length of [1, 14, 15, 122, 213, 412]) {
      const qr = encodeQr('a'.repeat(length));
      assert.equal(qr.size, 17 + 4 * qr.version);
      assert.equal(qr.rows.length, qr.size);
      assert.ok(qr.rows.every((row) => row.length === qr.size && /^[01]+$/.test(row)));
      const far = qr.size - 7;
      for (let y = 0; y < 7; y += 1) {
        assert.equal(qr.rows[y].slice(0, 7), FINDER[y], 'top left');
        assert.equal(qr.rows[y].slice(far), FINDER[y], 'top right');
        assert.equal(qr.rows[far + y].slice(0, 7), FINDER[y], 'bottom left');
        assert.equal(qr.rows[y][7], '0', 'separator');
      }
      for (let i = 8; i < qr.size - 8; i += 1) {
        assert.equal(qr.rows[6][i], i % 2 === 0 ? '1' : '0', 'timing row');
        assert.equal(qr.rows[i][6], i % 2 === 0 ? '1' : '0', 'timing column');
      }
      assert.equal(qr.rows[qr.size - 8][8], '1', 'dark module');
    }
  });

  it('picks the smallest version that holds the text', () => {
    assert.equal(encodeQr('a'.repeat(14)).version, 1);
    assert.equal(encodeQr('a'.repeat(15)).version, 2);
    assert.equal(encodeQr('a'.repeat(122)).version, 7);
    assert.equal(encodeQr('a'.repeat(123)).version, 8);
    assert.equal(encodeQr('a'.repeat(180)).version, 9);
    assert.equal(encodeQr('a'.repeat(181)).version, 10, 'the length takes two bytes from version 10');
    assert.equal(encodeQr('a'.repeat(412)).version, MAX_VERSION);
    assert.equal(encodeQr('é'.repeat(7)).version, 1, 'counted in bytes: 14');
    assert.equal(encodeQr('é'.repeat(8)).version, 2);
  });

  it('refuses text that does not fit', () => {
    assert.throws(() => encodeQr('a'.repeat(413)), /Too much text/);
  });

  // These drawings were each read back with macOS's own QR reader (CoreImage) when the
  // encoder was written, along with one of every version from 1 to 15. A change to the
  // encoder that alters them must be read back again before these values are updated.
  it('still draws the codes that were read back by a real reader', () => {
    assert.equal(digest(encodeQr('HELLO')), EXPECTED.hello);
    assert.equal(digest(encodeQr(PAIRING)), EXPECTED.pairing);
  });
});

const PAIRING = 'dwmcontrol://pair?v=1&k=Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXU&p=8380&a=192.168.1.5&a=shack-mac.local&n=Shack%20Mac';
const EXPECTED = { hello: 'c346c75add569873', pairing: 'f0071f6df0e2bb95' };
