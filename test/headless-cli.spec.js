'use strict';
// lib/remote-access/cli.js with DWM Control's definition (lib/web/headless.js): the headless server's command line.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const cli = require('../lib/remote-access/cli');
const { DEFINITION } = require('../lib/web/headless');
const { PERMISSIONS } = require('../lib/core/command-policy');

const parseArgs = (argv) => cli.parseArgs(argv, DEFINITION.extraValueFlags);
const parseAllow = (value) => cli.parseAllow(value, PERMISSIONS);
const patchFromOptions = (options) => cli.patchFromOptions(options, PERMISSIONS);
const USAGE = cli.usage(DEFINITION);
const { freePort } = require('./helpers/sim-server');
const { request, TestBrowser, waitFor } = require('./helpers/web-client');

const SCRIPT = path.resolve(__dirname, '..', 'lib', 'web', 'headless.js');

describe('arguments', () => {
  it('defaults to run', () => {
    assert.deepEqual(parseArgs([]), { command: 'run', options: {}, errors: [] });
  });
  it('reads commands, values in both forms and repeated hosts', () => {
    const parsed = parseArgs(['config', '--port', '9000', '--allow=all', '--allowed-host', 'a.example', '--allowed-host=b.example', '--allow-public']);
    assert.equal(parsed.command, 'config');
    assert.deepEqual(parsed.options, { '--port': '9000', '--allow': 'all', '--allowed-host': ['a.example', 'b.example'], '--allow-public': true });
    assert.deepEqual(parsed.errors, []);
    assert.equal(parseArgs(['-h']).options['--help'], true);
  });
  it('reports what it does not understand', () => {
    assert.deepEqual(parseArgs(['serve']).errors, ['Unknown command: serve']);
    assert.deepEqual(parseArgs(['run', 'config']).errors, ['Unknown command: config']);
    assert.deepEqual(parseArgs(['--nope']).errors, ['Unknown option: --nope']);
    assert.deepEqual(parseArgs(['--port']).errors, ['--port needs a value']);
  });
  it('--allow takes all, none or a list', () => {
    assert.equal(parseAllow('all').allowAll, true);
    assert.deepEqual(parseAllow('none'), { allowAll: false, meterSettings: false, meterRestart: false, firmware: false, files: false, sites: false, rawCommands: false });
    assert.deepEqual(parseAllow('meterSettings, firmware'), { allowAll: false, meterSettings: true, meterRestart: false, firmware: true, files: false, sites: false, rawCommands: false });
    assert.match(parseAllow('everything'), /--allow takes/);
    assert.match(parseAllow(''), /--allow takes/);
  });
  it('turns options into a settings patch or an error', () => {
    assert.deepEqual(patchFromOptions({ '--port': '9000', '--bind': '10.0.0.5', '--allow-public': true }), { port: 9000, bindAddress: '10.0.0.5', allowPublicAddresses: true });
    assert.match(patchFromOptions({ '--port': '80' }), /1024 to 65535/);
    assert.match(patchFromOptions({ '--port': '90x' }), /1024 to 65535/);
    assert.match(patchFromOptions({ '--tls-cert': 'c.pem' }), /given together/);
    const tls = patchFromOptions({ '--tls-cert': 'c.pem', '--tls-key': 'k.pem' });
    assert.ok(path.isAbsolute(tls.tlsCertPath) && path.isAbsolute(tls.tlsKeyPath));
    assert.deepEqual(patchFromOptions({}), {});
    assert.deepEqual(patchFromOptions({ '--no-encrypt': true }), { encrypt: false });
    assert.deepEqual(patchFromOptions({ '--encrypt': true }), { encrypt: true });
    assert.match(patchFromOptions({ '--encrypt': true, '--no-encrypt': true }), /cannot be used together/);
  });
  it('keeps its settings apart from the desktop app', () => {
    assert.match(cli.defaultDataDir(DEFINITION.dataFolder), /dwm-control-server$/);
    assert.deepEqual(parseArgs(['--workspaces-dir', '/w', '--logs-dir=/l']).options, { '--workspaces-dir': '/w', '--logs-dir': '/l' });
    assert.match(USAGE, /--workspaces-dir/);
    assert.match(USAGE, /set-password/);
  });
});

// Asked to stop, the server finishes cleanly and exits 0. Windows has no such request:
// there the process is simply ended, which Node reports as no exit code.
function assertStopped(code) {
  if (process.platform === 'win32') assert.ok(code === null || code === 0 || code === 1, `exit code ${code}`);
  else assert.equal(code, 0);
}

describe('as a process', () => {
  let dataDir;
  let children;
  beforeEach(() => {
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-headless-'));
    children = [];
  });
  afterEach(async () => {
    for (const child of children) if (child.exitCode === null) child.kill('SIGKILL');
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  function run(args, { input } = {}) {
    const child = spawn(process.execPath, [SCRIPT, ...args, '--data-dir', dataDir], { stdio: ['pipe', 'pipe', 'pipe'] });
    children.push(child);
    const result = { child, out: '', err: '' };
    child.stdout.on('data', (c) => { result.out += c; });
    child.stderr.on('data', (c) => { result.err += c; });
    result.done = new Promise((resolve) => child.on('close', (code) => resolve(code)));
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
    return result;
  }

  it('refuses to run without a password and says how to set one', async () => {
    const r = run(['run']);
    assert.equal(await r.done, 2);
    assert.match(r.err, /No password is set yet/);
    assert.match(r.err, /dwm-control-server set-password/);
  });

  it('rejects a weak password and bad options', async () => {
    const weak = run(['set-password', '--password-stdin'], { input: 'short\n' });
    assert.equal(await weak.done, 1);
    assert.match(weak.err, /at least 8/);
    const bad = run(['run', '--port', '80']);
    assert.equal(await bad.done, 2);
    assert.match(bad.err, /1024 to 65535/);
    const help = run(['--help']);
    assert.equal(await help.done, 0);
    assert.match(help.out, /Usage: dwm-control-server/);
    assert.match(help.out, /DWM_DEMO=1/);
    assert.doesNotMatch(help.out, /DWM_HOST_POLLING/, 'who polls is not a choice');
  });

  it('sets a password, saves settings, serves and stops cleanly', async () => {
    const set = run(['set-password', '--password-stdin'], { input: 'headless-pass-1\n' });
    assert.equal(await set.done, 0);
    assert.match(set.out, /Password saved/);

    const cfg = run(['config', '--allow', 'meterSettings,firmware']);
    assert.equal(await cfg.done, 0);
    assert.match(cfg.out, /Browsers may:\s+meterSettings, firmware/);
    assert.match(cfg.out, /Password:\s+set/);
    assert.doesNotMatch(cfg.out, /headless-pass-1|scrypt/);

    const port = await freePort();
    const server = run(['run', '--port', String(port), '--bind', '127.0.0.1']);
    // The fingerprint is printed after the address list, so wait for the fingerprint itself.
    await waitFor(() => /Certificate fingerprint/.test(server.out) || server.child.exitCode !== null, 15000, 'server start');
    assert.match(server.out, new RegExp(`is serving on port ${port}`));
    assert.match(server.out, /Certificate fingerprint \(SHA-256\): ([0-9A-F]{2}:){31}[0-9A-F]{2}/);

    const origin = `https://127.0.0.1:${port}`;
    assert.equal((await request(origin, '/')).status, 302);
    assert.equal((await request(`http://127.0.0.1:${port}`, '/')).status, 308, 'plain http is sent to https');
    const browser = await TestBrowser.signIn(origin, 'headless-pass-1');
    const session = (await browser.get('/api/session')).json;
    assert.deepEqual(session.permissions, { meterSettings: true, meterRestart: false, firmware: true, files: false, sites: false, rawCommands: false });
    assert.equal(session.version, require('../package.json').version);
    // Only meters are listed: none in CI, the real ones on a bench that has some plugged in.
    // (On a machine without udev the scan itself fails, as it does in the desktop app.)
    const scan = await browser.rpc('get-serial-ports');
    if (scan.success) assert.deepEqual(scan.ports.filter((p) => String(p.vendorId).toLowerCase() !== '0483'), [], 'no other serial devices are shown');
    else assert.equal(typeof scan.error, 'string');
    assert.equal((await browser.get('/')).status, 200);

    server.child.kill('SIGTERM');
    assertStopped(await server.done);
    await assert.rejects(request(origin, '/login'), /ECONNREFUSED/);

    const key = fs.readFileSync(path.join(dataDir, 'network-tls-key.pem'), 'utf8');
    assert.equal(server.out.includes(key.split('\n')[1]), false, 'the private key is never printed');

    const plain = run(['run', '--port', String(port), '--bind', '127.0.0.1', '--no-encrypt']);
    // The warning is printed after the address list, so wait for the warning itself.
    await waitFor(() => /NOT encrypted/.test(plain.out) || plain.child.exitCode !== null, 15000, 'plain server start');
    assert.match(plain.out, /is serving on port/);
    assert.match(plain.out, /NOT encrypted/);
    assert.equal((await request(`http://127.0.0.1:${port}`, '/login')).status, 200);
    plain.child.kill('SIGTERM');
    assertStopped(await plain.done);

    const again = run(['config']);
    await again.done;
    assert.match(again.out, /Encrypted \(HTTPS\):\s+yes, with this computer's own certificate/, 'and --no-encrypt on a run was not saved either');
    assert.match(again.out, new RegExp('Port:\\s+8380'), 'options given to run were not saved');
  });
});
