'use strict';
// lib/remote-access/net-policy.js: who may connect, and which requests are genuine.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeAddress, isPrivateAddress, throttleKey, parseHostHeader, isAllowedHost, isSameOriginRequest, listAccessAddresses,
} = require('../lib/remote-access/net-policy');

describe('isPrivateAddress', () => {
  const table = [
    ['127.0.0.1', true], ['127.9.9.9', true], ['10.0.0.1', true], ['10.255.255.255', true],
    ['172.16.0.1', true], ['172.31.255.255', true], ['172.15.0.1', false], ['172.32.0.1', false],
    ['192.168.1.50', true], ['192.169.1.1', false], ['169.254.10.10', true],
    ['100.64.0.1', true], ['100.127.255.255', true], ['100.128.0.1', false], ['100.63.255.255', false],
    ['8.8.8.8', false], ['1.1.1.1', false], ['203.0.113.5', false], ['0.0.0.0', false], ['255.255.255.255', false],
    ['::1', true], ['::ffff:192.168.1.5', true], ['::ffff:8.8.8.8', false], ['::FFFF:10.0.0.1', true],
    ['fe80::1', true], ['fe80::1%eth0', true], ['fd12:3456:789a::1', true], ['fc00::1', true],
    ['2001:4860:4860::8888', false], ['2607:f8b0::1', false], ['::', false],
    ['', false], [undefined, false], ['not-an-ip', false], ['999.1.1.1', false],
  ];
  for (const [address, expected] of table) it(`${address} -> ${expected}`, () => assert.equal(isPrivateAddress(address), expected));

  it('normalizes mapped and zoned forms', () => {
    assert.equal(normalizeAddress('::ffff:192.168.1.5'), '192.168.1.5');
    assert.equal(normalizeAddress('FE80::1%en0'), 'fe80::1');
  });
});

describe('throttleKey', () => {
  it('counts an IPv4 address as itself', () => {
    assert.equal(throttleKey('192.168.1.5'), '192.168.1.5');
    assert.equal(throttleKey('::ffff:10.0.0.7'), '10.0.0.7');
    assert.notEqual(throttleKey('192.168.1.5'), throttleKey('192.168.1.6'));
  });

  it('counts every IPv6 address in one /64 as the same caller, however it is written', () => {
    const same = ['2001:db8:1:2::1', '2001:db8:1:2:aaaa:bbbb:cccc:dddd', '2001:0db8:0001:0002:ffff:ffff:ffff:ffff', '2001:db8:1:2::192.0.2.1'];
    assert.equal(new Set(same.map(throttleKey)).size, 1);
    assert.notEqual(throttleKey('2001:db8:1:2::1'), throttleKey('2001:db8:1:3::1'));
    assert.equal(throttleKey('fe80::1%eth0'), throttleKey('fe80::dead:beef'));
    assert.notEqual(throttleKey('fe80::1'), throttleKey('fd00::1'));
    assert.notEqual(throttleKey('::1'), throttleKey('2001:db8::1'));
  });
});

describe('parseHostHeader', () => {
  it('splits host and port', () => {
    assert.deepEqual(parseHostHeader('192.168.1.5:8380'), { host: '192.168.1.5', port: '8380' });
    assert.deepEqual(parseHostHeader('Shack-Pi.local'), { host: 'shack-pi.local', port: '' });
    assert.deepEqual(parseHostHeader('[fe80::1]:8380'), { host: 'fe80::1', port: '8380' });
    assert.deepEqual(parseHostHeader('[::1]'), { host: '::1', port: '' });
  });
  it('rejects malformed values', () => {
    for (const bad of ['', undefined, 'a b', 'user@host', 'host/path', 'host:port', 'host:999999', '[::1', '[nope]:80', 'ho#st', 'x'.repeat(300), 'host\\x']) {
      assert.equal(parseHostHeader(bad), null, String(bad));
    }
  });
});

describe('isAllowedHost', () => {
  const opts = { hostname: 'shack.example.org', allowedHosts: ['meters.example.com', '*.ts.net'] };
  const table = [
    ['192.168.1.5:8380', true], ['127.0.0.1', true], ['[::1]:8380', true], ['localhost:8380', true],
    ['raspberrypi:8380', true], ['raspberrypi.local', true], ['pi.lan:8380', true], ['pi.home.arpa', true],
    ['shack.example.org:8380', true], ['meters.example.com', true], ['pi.tail1234.ts.net:8380', true],
    ['evil.example.com', false], ['example.com:8380', false], ['ts.net', false], ['notmeters.example.com', false],
    ['192.168.1.5.evil.com', false], ['localhost.evil.com', false], ['evil.com.local.attacker.io', false],
    ['', false], [undefined, false], ['a b', false],
  ];
  for (const [host, expected] of table) it(`${host} -> ${expected}`, () => assert.equal(isAllowedHost(host, opts), expected));
});

describe('isSameOriginRequest', () => {
  const host = '192.168.1.5:8380';
  it('accepts this server\'s own pages', () => {
    assert.equal(isSameOriginRequest({ host, origin: 'http://192.168.1.5:8380' }), true);
    assert.equal(isSameOriginRequest({ host, origin: 'http://192.168.1.5:8380', 'sec-fetch-site': 'same-origin' }), true);
    assert.equal(isSameOriginRequest({ host }), true, 'not a browser cross-origin request');
  });
  it('refuses other origins', () => {
    assert.equal(isSameOriginRequest({ host, origin: 'http://evil.example.com' }), false);
    assert.equal(isSameOriginRequest({ host, origin: 'http://192.168.1.5:9999' }), false);
    assert.equal(isSameOriginRequest({ host, origin: 'null' }), false);
    assert.equal(isSameOriginRequest({ host, origin: 'garbage' }), false);
    assert.equal(isSameOriginRequest({ host, 'sec-fetch-site': 'cross-site' }), false);
    assert.equal(isSameOriginRequest({ host, 'sec-fetch-site': 'same-site' }), false);
    assert.equal(isSameOriginRequest({ host, origin: 'http://192.168.1.5:8380', 'sec-fetch-site': 'cross-site' }), false);
  });
  it('requires https origins on an https server', () => {
    assert.equal(isSameOriginRequest({ host, origin: 'http://192.168.1.5:8380' }, { secure: true }), false);
    assert.equal(isSameOriginRequest({ host, origin: 'https://192.168.1.5:8380' }, { secure: true }), true);
  });
});

describe('listAccessAddresses', () => {
  it('lists external IPv4 addresses and the host name', () => {
    const interfaces = {
      lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
      eth0: [{ address: '192.168.1.5', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }],
      wlan0: [{ address: '10.0.0.7', family: 4, internal: false }],
    };
    assert.deepEqual(listAccessAddresses({ port: 8380, interfaces, hostname: 'shack-pi' }), [
      { url: 'http://192.168.1.5:8380', kind: 'ipv4' },
      { url: 'http://10.0.0.7:8380', kind: 'ipv4' },
      { url: 'http://shack-pi.local:8380', kind: 'name' },
    ]);
    assert.deepEqual(listAccessAddresses({ port: 443, secure: true, interfaces: {}, hostname: 'a.example.org' }), [
      { url: 'https://a.example.org:443', kind: 'name' },
    ]);
    assert.deepEqual(listAccessAddresses({ port: 1, interfaces: {}, hostname: 'bad name!' }), []);
  });
});
