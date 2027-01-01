// Installs a downloaded .deb update on Linux with one click (no Electron).
//
// electron-updater's own step asks for administrator rights only through a graphical
// prompt (pkexec), builds a shell command from the file's path, and blocks the app
// while it waits. Where no such prompt can be shown (a Raspberry Pi desktop without a
// polkit agent, for one) it fails and the user is left to install by hand. This does
// the same work in an order that needs nothing from the user where the system allows
// it:
//
//   1. already root: install.
//   2. `sudo -n` works (the account may use sudo without a password, as the first
//      account on Raspberry Pi OS may): install through it. Nothing is asked.
//   3. pkexec: the operating system's own prompt for a password.
//
// Every program is started by its full path in a system folder with its arguments as a
// list, so nothing in the file's path is ever read by a shell. The file itself was
// checked against the release's SHA-512 by electron-updater when it was downloaded.
//
// Afterwards the package database is asked whether that version is installed, because
// that, not an exit status, is what tells an update from a failure.

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const SYSTEM_DIRS = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'];
const SYSTEM_PATH = '/usr/sbin:/usr/bin:/sbin:/bin';
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const QUICK_TIMEOUT_MS = 30 * 1000;

// Run as root. "$1" is the file. dpkg leaves a package unpacked when something it
// depends on is missing, and apt-get then fetches that and finishes the install.
const SCRIPT = [
  `export PATH=${SYSTEM_PATH} DEBIAN_FRONTEND=noninteractive`,
  'dpkg -i "$1" || apt-get install -f -y',
].join('; ');

// The full path of a system program, or null. Only system folders: a program of the
// same name somewhere in the user's PATH is never used.
function find(name) {
  for (const dir of SYSTEM_DIRS) {
    const full = path.join(dir, name);
    try {
      fs.accessSync(full, fs.constants.X_OK);
      return full;
    } catch { /* not here */ }
  }
  return null;
}

// Never rejects: { code, stdout, stderr }. code is null when the program could not be
// started or ran out of time.
function run(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, {
      timeout: options.timeoutMs || QUICK_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      env: { ...process.env, PATH: SYSTEM_PATH, LC_ALL: 'C' },
      windowsHide: true,
    }, (error, stdout, stderr) => {
      const code = !error ? 0 : (typeof error.code === 'number' ? error.code : null);
      resolve({ code, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function usableFile(file) {
  // eslint-disable-next-line no-control-regex
  return typeof file === 'string' && path.isAbsolute(file) && file.endsWith('.deb')
    && file.length <= 4096 && !/[\u0000-\u001f\u007f]/.test(file);
}

// The last thing a program said, on one line, for the message to the user.
function lastWords(result) {
  const text = `${result.stderr}\n${result.stdout}`;
  // eslint-disable-next-line no-control-regex
  const lines = text.split(/\r?\n/).map(line => line.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).filter(Boolean);
  const said = lines.find(line => /^(dpkg|E|sudo|pkexec)\b.*:/.test(line) && /error|cannot|unable|fail|lock/i.test(line))
    || lines[lines.length - 1] || '';
  return said.slice(0, 300);
}

// options: { file, run, find, isRoot } (the last three are for tests).
// Answers { ok: true, how, version } or { ok: false, reason, detail }, where reason is
//   'bad-file'   not a .deb this can install
//   'dismissed'  the prompt for administrator rights was closed or refused
//   'no-way'     nothing here could give or ask for administrator rights
//   'failed'     the installer ran and the new version is not installed
async function installDeb(options = {}) {
  const runIt = options.run || run;
  const findIt = options.find || find;
  const isRoot = typeof options.isRoot === 'boolean'
    ? options.isRoot
    : (typeof process.getuid === 'function' && process.getuid() === 0);
  const file = options.file;
  if (!usableFile(file)) return { ok: false, reason: 'bad-file', detail: '' };

  const sh = findIt('sh');
  const dpkgDeb = findIt('dpkg-deb');
  const dpkgQuery = findIt('dpkg-query');
  if (!sh || !dpkgDeb || !dpkgQuery || !findIt('dpkg')) {
    return { ok: false, reason: 'failed', detail: 'This computer does not use .deb packages.' };
  }

  // What the file says it is, so the result can be checked afterwards.
  const named = await runIt(dpkgDeb, ['-f', file, 'Package', 'Version']);
  const pkg = (/^Package:\s*([a-z0-9][a-z0-9+.-]{1,127})\s*$/m.exec(named.stdout) || [])[1];
  const version = (/^Version:\s*([A-Za-z0-9.+~:-]{1,127})\s*$/m.exec(named.stdout) || [])[1];
  if (named.code !== 0 || !pkg || !version) {
    return { ok: false, reason: 'failed', detail: lastWords(named) || 'The downloaded file is not a package.' };
  }
  const installed = async () => {
    const asked = await runIt(dpkgQuery, ['-W', '-f', '${Version}\\t${db:Status-Abbrev}', pkg]);
    const [has, status] = asked.stdout.split('\t');
    return asked.code === 0 && has === version && /^ii/.test(status || '');
  };

  const work = [sh, '-c', SCRIPT, 'sh', file];
  const long = { timeoutMs: INSTALL_TIMEOUT_MS };
  let how = null;
  let result = null;
  if (isRoot) {
    how = 'root';
    result = await runIt(work[0], work.slice(1), long);
  } else {
    const sudo = findIt('sudo');
    const pkexec = findIt('pkexec');
    if (sudo && (await runIt(sudo, ['-n', 'true'])).code === 0) {
      how = 'sudo';
      result = await runIt(sudo, ['-n', ...work], long);
    } else if (pkexec) {
      how = 'pkexec';
      // Without --disable-internal-agent pkexec would ask on a terminal nobody sees.
      result = await runIt(pkexec, ['--disable-internal-agent', ...work], long);
      if (result.code === 126) return { ok: false, reason: 'dismissed', detail: '' };
      if (result.code === 127 && !(await installed())) return { ok: false, reason: 'no-way', detail: lastWords(result) };
    } else {
      return { ok: false, reason: 'no-way', detail: '' };
    }
  }

  if (await installed()) return { ok: true, how, version };
  return { ok: false, reason: 'failed', detail: lastWords(result) || `The installer stopped with code ${result.code}.` };
}

module.exports = { installDeb, find, run, usableFile, SCRIPT, SYSTEM_DIRS };
