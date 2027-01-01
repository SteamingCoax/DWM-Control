// What to tell the user when a downloaded update could not be installed (no Electron).
//
// On Linux electron-updater installs while quitAndInstall() runs: for the deb it asks for
// administrator rights (pkexec, or another graphical sudo) and runs dpkg, and for the
// AppImage it replaces the file the app was started from. A failure there is reported as
// an error and the app does not quit, so main.js hands the error here to say what
// happened and how to install the file by hand.

const ASKERS = /\b(pkexec|gksudo|kdesudo|beesu|sudo)\b/;

// The updater's own text, short and on one line.
function plain(value) {
  const text = value && typeof value.message === 'string' ? value.message : String(value || '');
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

// A command for a terminal, or '' when the path could not be typed safely inside quotes.
function byHand(file) {
  if (typeof file !== 'string' || !file.endsWith('.deb')) return '';
  // eslint-disable-next-line no-control-regex
  if (file.length > 1024 || /['\u0000-\u001f\u007f]/.test(file)) return '';
  return `sudo dpkg -i '${file}'`;
}

// options: { platform, error, file }. file is the downloaded update, when known.
function describeInstallError(options = {}) {
  const message = plain(options.error);
  if (options.platform !== 'linux') {
    return message ? `The update could not be installed: ${message}` : 'The update could not be installed.';
  }
  if (/APPIMAGE env/i.test(message)) {
    return 'The update could not be installed because this copy was not started from its AppImage file. '
      + 'Download the new version from the Releases page and use that file.';
  }
  const command = byHand(options.file);
  const tail = command
    ? ` To install it by hand, close DWM Control and run this in a terminal: ${command}`
    : ' Download the new version from the Releases page and install it by hand.';
  const code = /exited with code (\d+)/.exec(message);
  if (ASKERS.test(message) && code) {
    const why = code[1] === '126'
      ? 'the request for administrator rights was dismissed'
      : code[1] === '127'
        ? 'nothing on this computer could ask for administrator rights'
        : `the installer stopped with code ${code[1]}`;
    return `The update could not be installed: ${why}.${tail}`;
  }
  return `The update could not be installed${message ? `: ${message}` : ''}.${tail}`;
}

module.exports = { describeInstallError, byHand };
