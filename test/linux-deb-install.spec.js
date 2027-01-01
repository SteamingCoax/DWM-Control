'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installDeb, usableFile, SCRIPT, SYSTEM_DIRS } = require('../lib/linux-deb-install');

const DEB = '/home/pi/.cache/dwm-control-updater/pending/DWM Control $(x) 1.5.0.deb';

// A stand-in computer: which programs exist, whether sudo needs a password, what the
// elevated install does. Records every program started.
function machine(options = {}) {
  const calls = [];
  let installedVersion = options.before || '1.5.0-beta.12';
  const have = new Set(options.have || ['sh', 'dpkg', 'dpkg-deb', 'dpkg-query', 'sudo', 'pkexec']);
  const find = name => (have.has(name) ? `/usr/bin/${name}` : null);
  const install = () => {
    const outcome = options.install ? options.install() : { code: 0 };
    if (outcome.code === 0 || outcome.installs) installedVersion = '1.5.0-beta.13';
    return { code: outcome.code, stdout: '', stderr: outcome.stderr || '' };
  };
  const run = async (file, args) => {
    calls.push([file, ...args]);
    const name = path.basename(file);
    if (name === 'dpkg-deb') {
      return options.badFile
        ? { code: 2, stdout: '', stderr: "dpkg-deb: error: 'x.deb' is not a Debian format archive" }
        : { code: 0, stdout: 'Package: dwm-control\nVersion: 1.5.0-beta.13\n', stderr: '' };
    }
    if (name === 'dpkg-query') return { code: 0, stdout: `${installedVersion}\tii `, stderr: '' };
    if (name === 'sudo' && args[1] === 'true') return { code: options.sudoFree ? 0 : 1, stdout: '', stderr: 'sudo: a password is required' };
    if (name === 'sudo' || name === 'sh') return install();
    if (name === 'pkexec') return options.pkexec ? options.pkexec() : install();
    throw new Error(`unexpected program ${file}`);
  };
  return { run, find, calls, isRoot: !!options.isRoot };
}

describe('installDeb', () => {
  it('asks nothing where the account may use sudo without a password', async () => {
    const m = machine({ sudoFree: true });
    const result = await installDeb({ file: DEB, ...m });
    assert.deepEqual(result, { ok: true, how: 'sudo', version: '1.5.0-beta.13' });
    const elevated = m.calls.find(call => call[0] === '/usr/bin/sudo' && call[2] !== 'true');
    assert.deepEqual(elevated, ['/usr/bin/sudo', '-n', '/usr/bin/sh', '-c', SCRIPT, 'sh', DEB]);
    assert.ok(!m.calls.some(call => call[0] === '/usr/bin/pkexec'));
  });

  it('uses the system prompt where sudo needs a password', async () => {
    const m = machine({ sudoFree: false });
    const result = await installDeb({ file: DEB, ...m });
    assert.equal(result.ok, true);
    assert.equal(result.how, 'pkexec');
    const elevated = m.calls.find(call => call[0] === '/usr/bin/pkexec');
    assert.deepEqual(elevated, ['/usr/bin/pkexec', '--disable-internal-agent', '/usr/bin/sh', '-c', SCRIPT, 'sh', DEB]);
  });

  it('installs directly as root', async () => {
    const m = machine({ isRoot: true });
    const result = await installDeb({ file: DEB, ...m });
    assert.equal(result.how, 'root');
    assert.ok(!m.calls.some(call => /sudo|pkexec/.test(call[0])));
  });

  it('never lets a shell read the file path', async () => {
    const m = machine({ sudoFree: true });
    await installDeb({ file: DEB, ...m });
    for (const call of m.calls) {
      const at = call.indexOf('-c');
      if (at >= 0) assert.equal(call[at + 1], SCRIPT);
    }
    assert.ok(!SCRIPT.includes(DEB));
    assert.match(SCRIPT, /dpkg -i "\$1"/);
  });

  it('says the prompt was dismissed', async () => {
    const m = machine({ pkexec: () => ({ code: 126, stdout: '', stderr: '' }) });
    assert.deepEqual(await installDeb({ file: DEB, ...m }), { ok: false, reason: 'dismissed', detail: '' });
  });

  it('says there was no way to ask when no prompt could be shown', async () => {
    const m = machine({ pkexec: () => ({ code: 127, stdout: '', stderr: 'Error executing command as another user: No authentication agent found.' }) });
    const result = await installDeb({ file: DEB, ...m });
    assert.equal(result.reason, 'no-way');
    const none = machine({ have: ['sh', 'dpkg', 'dpkg-deb', 'dpkg-query'] });
    assert.equal((await installDeb({ file: DEB, ...none })).reason, 'no-way');
  });

  it('goes by what is installed, not by the exit status', async () => {
    // apt-get finished the install after dpkg complained: still an update.
    const warned = machine({ sudoFree: true, install: () => ({ code: 1, installs: true }) });
    assert.equal((await installDeb({ file: DEB, ...warned })).ok, true);
    // Exit 0 with the old version still there: not an update.
    const quiet = machine({ sudoFree: true, install: () => ({ code: 0 }), before: '1.5.0-beta.12' });
    quiet.run = (inner => async (file, args) => {
      if (path.basename(file) === 'dpkg-query') return { code: 0, stdout: '1.5.0-beta.12\tii ', stderr: '' };
      return inner(file, args);
    })(quiet.run);
    assert.equal((await installDeb({ file: DEB, ...quiet })).reason, 'failed');
  });

  it('passes on what dpkg said when it fails', async () => {
    const m = machine({ sudoFree: true, install: () => ({ code: 2, stderr: 'Selecting package\ndpkg: error: dpkg frontend lock was locked by another process with pid 812\n' }) });
    const result = await installDeb({ file: DEB, ...m });
    assert.equal(result.reason, 'failed');
    assert.match(result.detail, /frontend lock was locked/);
  });

  it('starts nothing for a file it cannot use, and nothing with rights for a bad package', async () => {
    for (const file of [null, 'relative.deb', '/tmp/update.AppImage', '/tmp/a\nb.deb', 42]) {
      const m = machine({ sudoFree: true });
      assert.equal((await installDeb({ file, ...m })).reason, 'bad-file');
      assert.equal(m.calls.length, 0);
    }
    const m = machine({ sudoFree: true, badFile: true });
    assert.equal((await installDeb({ file: DEB, ...m })).reason, 'failed');
    assert.ok(!m.calls.some(call => /sudo|pkexec|\/sh$/.test(call[0])));
  });

  it('looks for programs in system folders only', () => {
    assert.deepEqual(SYSTEM_DIRS, ['/usr/bin', '/bin', '/usr/sbin', '/sbin']);
    assert.equal(usableFile(DEB), true);
  });

  it('requires nothing but Node built-ins', () => {
    const source = fs.readFileSync(path.join(__dirname, '..', 'lib', 'linux-deb-install.js'), 'utf8');
    const required = [...source.matchAll(/require\('([^']+)'\)/g)].map(match => match[1]);
    assert.deepEqual(required.sort(), ['child_process', 'fs', 'path']);
  });
});
