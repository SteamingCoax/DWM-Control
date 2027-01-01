// Settings > Network: let browsers on the local network open DWM Control, and choose
// what they may control. The settings themselves live in the main process
// (lib/web/network-service.js); this panel only shows and edits them.
//
// The same panel is shown in a browser that is connected remotely. There it is
// read-only: it says what the host allows and offers Sign out.
(function() {
  'use strict';
  const P = DWMControl.prototype;

  // Order and wording of the remote-control switches. Keys match
  // lib/core/command-policy.js PERMISSION_KEYS.
  const NETWORK_PERMISSIONS = [
    ['meterSettings', 'Change meter settings',
      'Range, element, ratings, averaging, backlight, meter name, and saving to the meter.'],
    ['meterRestart', 'Restart meters', 'Reboot a meter from the browser.'],
    ['firmware', 'Update firmware', 'Put a meter into update mode and flash firmware.'],
    ['files', 'Save workspaces and logs',
      'Save, rename or delete Schematic workspaces and write data logs on this computer.'],
    ['sites', 'Change sites',
      'Add, change or remove the sites the iPhone and iPad app keeps on this computer for everyone paired with it.'],
    ['rawCommands', 'Send raw commands',
      'Type any command to a meter from the debug console. A raw command can do anything the other switches cover.'],
  ];

  P._networkPermissionList = function() { return NETWORK_PERMISSIONS; };

  P._renderSettingsNetwork = function() {
    // The longer explanation of each switch is its tooltip, and is read out with it.
    const perms = NETWORK_PERMISSIONS.map(([key, label, help]) => `
                            <div class="settings-switch" title="${help}">
                                <label class="sv-props-label" for="network-perm-${key}"><input type="checkbox" id="network-perm-${key}" data-network-perm="${key}" aria-describedby="network-perm-${key}-help"> ${label}</label>
                                <p class="sr-only" id="network-perm-${key}-help">${help}</p>
                            </div>`).join('');

    return `<div id="network-host" class="network-host">
                    <div class="settings-group">
                        <div class="settings-group-title">Share this computer's meters</div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="network-enabled"><input type="checkbox" id="network-enabled" aria-describedby="network-status"> Let phones, browsers and other computers on this network connect</label>
                        </div>
                        <p class="settings-help network-status" id="network-status" role="status" aria-live="polite"></p>
                        <ul class="network-addresses" id="network-addresses" aria-label="Addresses to open in a browser"></ul>
                        <div class="settings-row">
                            <div class="sv-props-field settings-row-grow">
                                <label class="sv-props-label" for="network-password">Password</label>
                                <div class="network-inline">
                                    <input type="password" id="network-password" class="sv-props-input" autocomplete="new-password" maxlength="256" aria-describedby="network-password-help">
                                    <button type="button" class="btn btn-secondary btn-small" id="network-password-save">Set password</button>
                                </div>
                            </div>
                            <div class="sv-props-field settings-row-port">
                                <label class="sv-props-label" for="network-port">Port</label>
                                <input type="number" id="network-port" class="sv-props-input" min="1024" max="65535" step="1" aria-describedby="network-port-help">
                            </div>
                        </div>
                        <details class="settings-more" id="network-more">
                            <summary>More</summary>
                            <p class="settings-help" id="network-password-help">The password has at least 8 characters. Changing it signs every browser out.</p>
                            <p class="settings-help" id="network-port-help">The port is the number after the colon in the address: 8380 unless something else uses it.</p>
                            <div class="sv-props-field">
                                <label class="sv-props-label" for="network-encrypt"><input type="checkbox" id="network-encrypt" aria-describedby="network-encrypt-help network-fingerprint"> Encrypt connections (HTTPS)</label>
                                <p class="settings-help" id="network-encrypt-help">On by default. This computer makes its own certificate, so a browser asks once whether to trust it: check that it shows this fingerprint.</p>
                                <p class="settings-help network-fingerprint" id="network-fingerprint"></p>
                            </div>
                            <div class="settings-row settings-row-center">
                                <p class="settings-help settings-row-grow" id="network-sessions-line">Connected browsers: <span id="network-sessions">None.</span></p>
                                <button type="button" class="btn btn-secondary btn-small" id="network-sign-out-all">Sign out all browsers</button>
                            </div>
                        </details>
                    </div>
                    <div class="settings-group network-pairing" id="network-pairing" hidden>
                        <div class="settings-group-title" id="network-pairing-title">Pair a phone or another computer</div>
                        <div class="settings-row" id="network-pairing-row">
                            <button type="button" class="network-pairing-enlarge" id="network-pairing-enlarge" aria-expanded="false" aria-label="Make the pairing code larger" title="Click to make it larger">
                                <span class="network-pairing-qr" id="network-pairing-qr" role="img" aria-label="Pairing code for the phone app"></span>
                            </button>
                            <div class="settings-row-grow">
                                <p class="settings-help" id="network-pairing-help">Scan this with the phone app, or copy the code for another computer. It never holds the password.</p>
                                <div class="network-inline">
                                    <input type="text" id="network-pairing-code" class="sv-props-input" readonly spellcheck="false" aria-label="Pairing code" aria-describedby="network-pairing-code-help">
                                    <button type="button" class="btn btn-secondary btn-small" id="network-pairing-copy">Copy pairing code</button>
                                </div>
                                <p class="settings-help" id="network-pairing-code-help" role="status" aria-live="polite"></p>
                                <button type="button" class="btn btn-text btn-small settings-link" id="network-show-fingerprint">Show certificate fingerprint</button>
                            </div>
                        </div>
                    </div>
                    <div class="settings-group">
                        <div class="settings-group-title">What a remote device may do</div>
                        <p class="settings-help" id="network-permissions-help">It can always watch the readings. Changes apply at once.</p>
                        <div class="settings-switches">
                            <div class="settings-switch">
                                <label class="sv-props-label" for="network-allow-all"><input type="checkbox" id="network-allow-all" aria-describedby="network-permissions-help"> Allow everything</label>
                            </div>${perms}
                        </div>
                    </div>
                    ${typeof this._renderPairedHosts === 'function' ? this._renderPairedHosts() : ''}
                </div>
                <div id="network-remote" class="network-remote" hidden>
                    <div class="settings-group">
                        <div class="settings-group-title">Remote connection</div>
                        <p class="settings-help" id="network-remote-summary"></p>
                        <p class="settings-help">Network settings are changed on the host computer.</p>
                        <div class="sv-props-field sv-props-field--action">
                            <button type="button" class="btn btn-secondary btn-small" id="network-remote-signout">Sign out</button>
                        </div>
                    </div>
                </div>`;
  };

  // A click on the pairing code makes it large enough to scan from across a desk, and
  // another click makes it small again.
  P._networkToggleQr = function() {
    const button = document.getElementById('network-pairing-enlarge');
    const row = document.getElementById('network-pairing-row');
    if (!button) return false;
    const large = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', large ? 'true' : 'false');
    button.setAttribute('aria-label', large ? 'Make the pairing code smaller' : 'Make the pairing code larger');
    button.setAttribute('title', large ? 'Click to make it smaller' : 'Click to make it larger');
    row?.classList?.toggle('settings-row--qr-large', large);
    return large;
  };

  // The fingerprint is under More: open that and bring it into view.
  P._networkShowFingerprint = function() {
    const more = document.getElementById('network-more');
    const fingerprint = document.getElementById('network-fingerprint');
    if (more) more.open = true;
    try { fingerprint?.scrollIntoView?.({ block: 'center' }); } catch (_) { /* not on screen */ }
    return Boolean(more && fingerprint);
  };

  // One line describing the server for the owner.
  P._networkStatusText = function(state) {
    const config = state?.config || {};
    const status = state?.status || {};
    if (state?.error) return state.error;
    if (status.error) return status.error;
    if (!config.hasPassword) return 'Set a password to turn on network access.';
    if (!config.enabled) return 'Network access is off.';
    if (!status.running) return 'Network access is starting…';
    return 'Network access is on. Open one of these addresses in a browser on another device:';
  };

  // What the owner is told about encryption: the fingerprint to compare, or a plain warning.
  P._networkEncryptionText = function(state) {
    const config = state?.config || {};
    const certificate = state?.status?.certificate;
    if (config.encrypt === false) {
      return 'Not encrypted. Anyone on this network can read the connection, including the password.';
    }
    if (!certificate || !certificate.fingerprint256) return 'The certificate is made the first time network access is turned on.';
    const whose = certificate.generated === false ? 'Your certificate' : 'This computer\'s certificate';
    return `${whose}, SHA-256 fingerprint: ${certificate.fingerprint256}`;
  };

  // The pairing code as a drawing: dark squares on white whatever the theme, with the
  // four-module margin a camera needs. Attributes only, so it passes the page's CSP.
  P._networkQrSvg = function(qr) {
    const rows = Array.isArray(qr?.rows) ? qr.rows : [];
    const size = rows.length;
    if (!size || rows.some((row) => typeof row !== 'string' || row.length !== size || /[^01]/.test(row))) return '';
    const quiet = 4;
    let path = '';
    rows.forEach((row, y) => {
      for (let x = 0; x < size; x += 1) {
        if (row[x] !== '1') continue;
        let end = x;
        while (end + 1 < size && row[end + 1] === '1') end += 1;
        path += `M${x + quiet} ${y + quiet}h${end - x + 1}v1h-${end - x + 1}z`;
        x = end;
      }
    });
    const side = size + quiet * 2;
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${side} ${side}" shape-rendering="crispEdges" aria-hidden="true" focusable="false"><rect width="${side}" height="${side}" fill="#ffffff"/><path d="${path}" fill="#000000"/></svg>`;
  };

  P._networkSessionsText = function(status) {
    const sessions = Number(status?.sessions) || 0;
    const open = Number(status?.clients) || 0;
    if (!sessions) return 'None.';
    const signedIn = `${sessions} signed in`;
    return open ? `${signedIn}, ${open} open now.` : `${signedIn}, none open now.`;
  };

  // What a remote browser is told about its own access.
  P._networkRemoteSummary = function(state) {
    const perms = state?.permissions || {};
    const on = NETWORK_PERMISSIONS.filter(([key]) => perms[key] === true).map(([, label]) => label.toLowerCase());
    const off = NETWORK_PERMISSIONS.filter(([key]) => perms[key] !== true).map(([, label]) => label.toLowerCase());
    const host = state?.hostName ? ` to ${state.hostName}` : '';
    const lead = `You are connected${host} over the network.`;
    if (!off.length) return `${lead} The host allows full control.`;
    if (!on.length) return `${lead} The host allows viewing only.`;
    return `${lead} Allowed: ${on.join(', ')}. Turned off on the host: ${off.join(', ')}.`;
  };

  P._applyNetworkState = function(state) {
    if (!state) return;
    this._networkState = state;
    const $ = (id) => document.getElementById(id);
    const host = $('network-host');
    const remote = $('network-remote');

    if (state.remote) {
      if (host) host.hidden = true;
      if (remote) remote.hidden = false;
      const summary = $('network-remote-summary');
      if (summary) summary.textContent = this._networkRemoteSummary(state);
      return;
    }

    if (host) host.hidden = false;
    if (remote) remote.hidden = true;
    const config = state.config || {};
    const status = state.status || {};

    const enabled = $('network-enabled');
    if (enabled) {
      enabled.checked = config.enabled === true;
      enabled.disabled = !config.hasPassword;
    }

    const statusEl = $('network-status');
    if (statusEl) {
      statusEl.textContent = this._networkStatusText(state);
      statusEl.classList.toggle('network-status--error', Boolean(state.error || status.error));
    }

    const list = $('network-addresses');
    if (list) {
      const addresses = Array.isArray(status.addresses) ? status.addresses : [];
      list.innerHTML = addresses.map((a) => `<li><code>${this._networkEscape(a.url)}</code></li>`).join('');
      list.hidden = addresses.length === 0;
    }

    const encrypt = $('network-encrypt');
    if (encrypt) encrypt.checked = config.encrypt !== false;
    const fingerprint = $('network-fingerprint');
    if (fingerprint) {
      fingerprint.textContent = this._networkEncryptionText(state);
      fingerprint.classList.toggle('network-status--error', config.encrypt === false);
      // A warning that connections are not encrypted is not left folded away.
      const more = $('network-more');
      if (more && config.encrypt === false) more.open = true;
    }

    const pairing = $('network-pairing');
    if (pairing) {
      const svg = status.pairing ? this._networkQrSvg(status.pairing.qr) : '';
      const drawing = $('network-pairing-qr');
      if (drawing && drawing.dataset.code !== (svg ? status.pairing.code : '')) {
        drawing.innerHTML = svg;
        drawing.dataset.code = svg ? status.pairing.code : '';
      }
      pairing.hidden = !svg;
      const text = $('network-pairing-code');
      if (text) text.value = svg ? status.pairing.code : '';
    }

    const port = $('network-port');
    if (port && document.activeElement !== port) port.value = String(config.port || '');

    const save = $('network-password-save');
    if (save) save.textContent = config.hasPassword ? 'Change password' : 'Set password';

    const perms = config.permissions || {};
    const allowAll = $('network-allow-all');
    if (allowAll) allowAll.checked = perms.allowAll === true;
    for (const [key] of NETWORK_PERMISSIONS) {
      const box = $(`network-perm-${key}`);
      if (!box) continue;
      box.checked = perms.allowAll === true || perms[key] === true;
      box.disabled = perms.allowAll === true;
    }

    const sessions = $('network-sessions');
    if (sessions) sessions.textContent = this._networkSessionsText(status);
    const signOutAll = $('network-sign-out-all');
    if (signOutAll) signOutAll.disabled = !(Number(status.sessions) > 0);
  };

  P._networkEscape = function(text) {
    return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  };

  P._refreshSettingsNetwork = async function() {
    const api = window.electronAPI;
    if (!api || typeof api.networkGetState !== 'function') return null;
    try {
      const state = await api.networkGetState();
      this._applyNetworkState(state);
      this._refreshPairedHosts?.();
      return state;
    } catch (_) {
      return null; // bridge unavailable
    }
  };

  // Send a change to the main process and show what it answered.
  P._networkUpdate = async function(patch) {
    const api = window.electronAPI;
    if (!api || typeof api.networkUpdate !== 'function') return null;
    try {
      const state = await api.networkUpdate(patch);
      this._applyNetworkState(state);
      if (state?.error && typeof this.announce === 'function') this.announce(state.error, { assertive: true });
      return state;
    } catch (error) {
      this._applyNetworkState({ ...(this._networkState || {}), error: `Could not change network access: ${error.message}` });
      return null;
    }
  };

  P._networkSavePassword = async function() {
    const api = window.electronAPI;
    const input = document.getElementById('network-password');
    if (!api || typeof api.networkSetPassword !== 'function' || !input) return null;
    const password = String(input.value || '');
    try {
      const state = await api.networkSetPassword(password);
      this._applyNetworkState(state);
      if (state?.error) {
        if (typeof this.announce === 'function') this.announce(state.error, { assertive: true });
      } else {
        input.value = '';
        if (typeof this.announce === 'function') this.announce('Network access password saved');
      }
      return state;
    } catch (error) {
      this._applyNetworkState({ ...(this._networkState || {}), error: `Could not save the password: ${error.message}` });
      return null;
    }
  };

  // The pairing code holds addresses and a key fingerprint, never the password, so it
  // may go on the clipboard. Where the clipboard refuses, the text is selected instead.
  P._networkCopyPairingCode = async function() {
    const field = document.getElementById('network-pairing-code');
    const help = document.getElementById('network-pairing-code-help');
    const code = field ? String(field.value || '') : '';
    if (!code) return false;
    let copied = false;
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(code);
        copied = true;
      }
    } catch (_) { copied = false; }
    if (!copied) {
      try { field.focus(); field.select(); copied = document.execCommand('copy') === true; } catch (_) { copied = false; }
    }
    const said = copied
      ? 'Copied. On the other computer, choose Add a Meter Host and paste it.'
      : 'Could not copy it. The code is selected: copy it from the box.';
    if (help) help.textContent = said;
    if (copied && typeof this.announce === 'function') this.announce('Pairing code copied');
    return copied;
  };

  P._bindSettingsNetwork = function() {
    const $ = (id) => document.getElementById(id);
    const api = window.electronAPI;
    this._bindPairedHosts?.();

    $('network-pairing-copy')?.addEventListener('click', () => this._networkCopyPairingCode());
    $('network-show-fingerprint')?.addEventListener('click', () => this._networkShowFingerprint());
    $('network-pairing-enlarge')?.addEventListener('click', () => this._networkToggleQr());
    $('network-pairing-code')?.addEventListener('focus', (event) => { try { event.target.select(); } catch (_) { /* nothing to select */ } });

    $('network-enabled')?.addEventListener('change', (event) => {
      this._networkUpdate({ enabled: Boolean(event.target.checked) });
    });

    $('network-encrypt')?.addEventListener('change', (event) => {
      this._networkUpdate({ encrypt: Boolean(event.target.checked) });
    });

    const port = $('network-port');
    port?.addEventListener('change', () => {
      const value = Number.parseInt(port.value, 10);
      if (!Number.isInteger(value) || value < 1024 || value > 65535) {
        this._applyNetworkState({ ...(this._networkState || {}), error: 'Choose a port from 1024 to 65535.' });
        return;
      }
      this._networkUpdate({ port: value });
    });

    $('network-password-save')?.addEventListener('click', () => this._networkSavePassword());
    $('network-password')?.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        this._networkSavePassword();
      }
    });

    $('network-allow-all')?.addEventListener('change', (event) => {
      this._networkUpdate({ permissions: { allowAll: Boolean(event.target.checked) } });
    });
    for (const [key] of NETWORK_PERMISSIONS) {
      $(`network-perm-${key}`)?.addEventListener('change', (event) => {
        this._networkUpdate({ permissions: { [key]: Boolean(event.target.checked) } });
      });
    }

    $('network-sign-out-all')?.addEventListener('click', async () => {
      if (!api || typeof api.networkSignOutAll !== 'function') return;
      try { this._applyNetworkState(await api.networkSignOutAll()); } catch (_) { /* bridge unavailable */ }
    });

    $('network-remote-signout')?.addEventListener('click', () => api?.networkSignOut?.());
    api?.onRemotePermissionsChanged?.((permissions) => {
      if (this._networkState?.remote) this._applyNetworkState({ ...this._networkState, permissions });
    });

    return this._refreshSettingsNetwork();
  };
})();
