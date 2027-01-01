// What to tell the user when a downloaded update could not be installed (no Electron).
// Nothing here asks the user to type a command: where the app cannot install the file
// itself, main.js shows the file in the file manager, where opening it installs it.

// One line, bounded.
function plain(value) {
  const text = value && typeof value.message === 'string' ? value.message : String(value || '');
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 300);
}

const SHOWN = ' The downloaded installer is now shown in your file manager: open it to install the update.';
const RELEASES = ' Download the new version from the Releases page and open it to install.';

// result: what installDeb() answered when it did not install. shown: whether the file
// was put in front of the user.
function describeDebFailure(result, shown) {
  const reason = result && result.reason;
  if (reason === 'dismissed') {
    return 'The update was not installed because the request for administrator rights was closed. Press the button to try again.';
  }
  const next = shown ? SHOWN : RELEASES;
  if (reason === 'no-way') {
    return `The update could not be installed because this computer gave no way to ask for administrator rights.${next}`;
  }
  const detail = plain(result && result.detail);
  return `The update could not be installed${detail ? `: ${detail}` : '.'}${detail && !/[.!?]$/.test(detail) ? '.' : ''}${next}`;
}

// An error electron-updater raised while installing. options: { platform, error }.
function describeInstallError(options = {}) {
  const message = plain(options.error);
  if (options.platform === 'linux' && /APPIMAGE env/i.test(message)) {
    return `The update could not be installed because this copy was not started from its AppImage file.${RELEASES}`;
  }
  const text = message ? `The update could not be installed: ${message}` : 'The update could not be installed.';
  return options.platform === 'linux' ? `${text}${/[.!?]$/.test(text) ? '' : '.'}${RELEASES}` : text;
}

module.exports = { describeInstallError, describeDebFailure };
