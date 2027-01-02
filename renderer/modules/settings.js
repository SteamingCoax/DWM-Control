// App-wide Settings, a page shown over the main area: General (theme, demo mode), Control (polling/board/cards), Accessibility, Updates,
// Network (browser access; panel in renderer/modules/network.js).
// The page shell and section list live in index.html; the panel bodies are rendered here.
// The element keeps the id app-settings-dialog from when it was a pop-up.
(function() {
  'use strict';
  const P = DWMControl.prototype;

  const SETTINGS_TABS = ['general', 'control', 'accessibility', 'updates', 'network'];
  const THEMES = [
    ['dark', 'Dark'], ['light', 'Light'], ['ocean', 'Ocean'], ['carbon', 'Carbon'], ['amber', 'Amber'],
  ];
  const BOARD_LAYOUTS = [
    ['column', 'Single Column'], ['auto-fit', 'Auto-Fit Grid'], ['grid-2', '2 Columns'],
    ['grid-3', '3 Columns'], ['grid-4', '4 Columns'],
  ];

  const option = (value, text, selected) => `<option value="${value}"${value === selected ? ' selected' : ''}>${text}</option>`;

  P.setupSettingsDialog = function() {
    for (const key of SETTINGS_TABS) {
      const panel = document.getElementById(`settings-panel-${key}`);
      if (!panel) continue;
      panel.innerHTML = this._renderSettingsPanel(key);
      this._bindSettingsPanel(key);
    }

    // The gear opens the page, and closes it again.
    document.getElementById('settings-button')?.addEventListener('click', () => {
      if (this._settingsIsOpen()) this.closeSettings(); else this.openSettings();
    });

    const page = document.getElementById('app-settings-dialog');
    if (page) {
      page.addEventListener('keydown', (event) => {
        if (event?.key !== 'Escape' || event.defaultPrevented) return;
        // A field that is being typed in, or an open list, may want Escape for itself.
        event.preventDefault?.();
        this.closeSettings();
      });
    }
    // Escape closes it wherever the focus is, unless a dialog (Add a Meter Host) is on top.
    document.addEventListener?.('keydown', (event) => {
      if (event?.key !== 'Escape' || event.defaultPrevented || !this._settingsIsOpen()) return;
      if (document.querySelector('dialog[open]')) return;
      this.closeSettings();
    });
    // Choosing one of the app's tabs leaves Settings.
    document.querySelector('.tab-navigation')?.addEventListener('click', (event) => {
      if (event?.target?.closest?.('.tab-button')) this.closeSettings();
    });

    const tabList = document.querySelector('.settings-tabs');
    if (tabList) {
      tabList.addEventListener('click', (event) => {
        const btn = event?.target?.closest?.('.settings-tab');
        if (!btn) return;
        const activated = this.activateSettingsTab(btn.getAttribute('data-settings-tab'));
        if (activated) activated.focus();
      });
      tabList.addEventListener('keydown', (event) => this._onSettingsTabKeydown(event));
    }

    window.electronAPI?.onMenuAction?.('menu-settings-open', () => this.openSettings());
    window.electronAPI?.onMenuAction?.('menu-add-swr-card', () => { this.activateTab?.('control'); this.addSwrCard(); });
    if (typeof this.applyUpdateChannel === 'function') this.applyUpdateChannel();
  };

  P.activateSettingsTab = function(tabKey) {
    const buttons = Array.from(document.querySelectorAll('.settings-tab'));
    const panels = Array.from(document.querySelectorAll('.settings-panel'));
    const target = buttons.find(btn => btn.getAttribute('data-settings-tab') === tabKey);
    if (!target) return null;

    buttons.forEach(btn => {
      const on = btn === target;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.setAttribute('tabindex', on ? '0' : '-1');
    });
    panels.forEach(panel => {
      const on = panel.id === `settings-panel-${tabKey}`;
      panel.classList.toggle('active', on);
      panel.hidden = !on;
      if (on) panel.removeAttribute('hidden');
      else panel.setAttribute('hidden', '');
    });
    this._settingsLastTab = tabKey;
    if (tabKey === 'network' && typeof this._refreshSettingsNetwork === 'function') this._refreshSettingsNetwork();
    return target;
  };

  P._onSettingsTabKeydown = function(event) {
    const current = event?.target;
    if (!current || !current.classList || !current.classList.contains('settings-tab')) return;
    const tabs = Array.from(document.querySelectorAll('.settings-tab'));
    const index = tabs.indexOf(current);
    if (index === -1 || tabs.length === 0) return;

    let next;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowRight': next = tabs[(index + 1) % tabs.length]; break;
      case 'ArrowUp':
      case 'ArrowLeft': next = tabs[(index - 1 + tabs.length) % tabs.length]; break;
      case 'Home': next = tabs[0]; break;
      case 'End': next = tabs[tabs.length - 1]; break;
      default: return;
    }
    event.preventDefault();
    const activated = this.activateSettingsTab(next.getAttribute('data-settings-tab'));
    if (activated) activated.focus();
  };

  P._settingsIsOpen = function() {
    const page = document.getElementById('app-settings-dialog');
    return Boolean(page && page.hidden === false);
  };

  // While Settings is shown the page under it takes no clicks or keys.
  P._settingsSetBehind = function(inert) {
    const main = document.querySelector('.main-content');
    if (!main) return;
    try { main.inert = inert; } catch (_) { /* not supported: the page covers it anyway */ }
  };

  P.openSettings = function(tabKey) {
    const page = document.getElementById('app-settings-dialog');
    if (!page) return;
    const key = SETTINGS_TABS.includes(tabKey) ? tabKey
      : (SETTINGS_TABS.includes(this._settingsLastTab) ? this._settingsLastTab : 'general');
    const tab = this.activateSettingsTab(key);

    if (page.hidden !== false) {
      this._settingsReturnFocus = document.activeElement || null;
      // It starts under the title bar, whatever height that has.
      const bar = document.querySelector('.tab-navigation');
      const top = bar && typeof bar.getBoundingClientRect === 'function' ? Math.round(bar.getBoundingClientRect().bottom) : 0;
      if (page.style) page.style.top = `${Math.max(0, top || 0)}px`;
      page.hidden = false;
      page.removeAttribute('hidden');
      this._settingsSetBehind(true);
      document.getElementById('settings-button')?.setAttribute('aria-expanded', 'true');
      // The title bar shows Settings as the place you are, and none of the app's tabs.
      document.querySelector('.tab-navigation')?.classList?.add('settings-open');
      this._settingsNameGear();
      this._refreshSettingsUpdates();
    }
    if (tab) tab.focus();
  };

  P.closeSettings = function() {
    const page = document.getElementById('app-settings-dialog');
    const wasOpen = Boolean(page && page.hidden === false);
    if (page) {
      page.hidden = true;
      page.setAttribute('hidden', '');
    }
    this._settingsSetBehind(false);
    document.getElementById('settings-button')?.setAttribute('aria-expanded', 'false');
    document.querySelector('.tab-navigation')?.classList?.remove('settings-open');
    this._settingsNameGear();
    if (wasOpen) this._settingsRestoreFocus();
  };

  P._settingsRestoreFocus = function() {
    const el = this._settingsReturnFocus;
    this._settingsReturnFocus = null;
    if (el && typeof el.focus === 'function') {
      try { el.focus(); } catch (_) { /* element gone */ }
    }
  };

  // ─── Panel markup ──────────────────────────────────────────────────────────

  P._renderSettingsPanel = function(key) {
    switch (key) {
      case 'general': return this._renderSettingsGeneral();
      case 'control': return this._renderSettingsControl();
      case 'accessibility': return this._a11yRenderSettingsGroup();
      case 'updates': return this._renderSettingsUpdates();
      case 'network': return typeof this._renderSettingsNetwork === 'function' ? this._renderSettingsNetwork() : '';
      default: return '';
    }
  };

  P._renderSettingsGeneral = function() {
    const theme = THEMES.some(([v]) => v === this.config?.theme) ? this.config.theme : 'carbon';
    return `<div class="settings-group">
                        <div class="settings-group-title">Appearance</div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="theme-select">Theme</label>
                            <select id="theme-select" class="sv-props-select">
                                ${THEMES.map(([v, t]) => option(v, t, theme)).join('')}
                            </select>
                        </div>
                    </div>
                    <div class="settings-group">
                        <div class="settings-group-title">Demo meters</div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="general-demo-mode"><input type="checkbox" id="general-demo-mode" aria-describedby="general-demo-mode-help"${this.config?.demoMode === true ? ' checked' : ''}> Demo mode (two simulated meters)</label>
                            <p class="settings-help" id="general-demo-mode-help">A steady meter and a voice-like meter, without hardware.</p>
                        </div>
                    </div>`;
  };

  P._renderSettingsControl = function() {
    const timingMs = this._getGlobalTimingMs();
    const boardLayout = this._getBoardLayout();
    const smoothingPct = this._getGlobalGaugeSmoothing();
    const debugLoggingEnabled = this.config?.globalDebugLoggingEnabled === true;
    const autoStart = this.config?.globalAutoStartPolling !== false;
    return `<div class="settings-group">
                        <div class="settings-group-title">Readings</div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="global-timing-ms">Refresh Rate (ms)</label>
                            <input type="number" id="global-timing-ms" class="sv-props-input"
                                min="10" max="2000" step="10" value="${timingMs}">
                        </div>
                        <div class="sv-props-field" style="display:none">
                            <label class="sv-props-label" for="global-gauge-smoothing">Gauge Smoothing (%)</label>
                            <input type="range" id="global-gauge-smoothing" min="0" max="95" step="5" value="${smoothingPct}">
                            <span id="global-gauge-smoothing-value" class="sv-props-label">${smoothingPct}%</span>
                        </div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="global-auto-start-polling"><input type="checkbox" id="global-auto-start-polling"${autoStart ? ' checked' : ''}> Start polling automatically when a meter connects</label>
                        </div>
                    </div>
                    <div class="settings-group">
                        <div class="settings-group-title">Board</div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="global-board-layout">Board Layout</label>
                            <select id="global-board-layout" class="sv-props-select">
                                ${BOARD_LAYOUTS.map(([v, t]) => option(v, t, boardLayout)).join('')}
                            </select>
                        </div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="global-board-sites">Sites</label>
                            <select id="global-board-sites" class="sv-props-select" aria-describedby="global-board-sites-help">
                                ${option('all', 'Every site on one board', this.config.boardSites === 'one' ? 'one' : 'all')}
                                ${option('one', 'One site at a time', this.config.boardSites === 'one' ? 'one' : 'all')}
                            </select>
                            <p class="settings-help" id="global-board-sites-help">With more than one site, show them all under headings, or one at a time with the sites to pick from above the cards.</p>
                        </div>
                    </div>
                    <div class="settings-group">
                        <div class="settings-group-title">Comparison cards</div>
                        <div class="sv-props-field sv-props-field--action">
                            <button type="button" class="btn btn-secondary btn-small" id="add-swr-card-btn">Add SWR / Return Loss Card</button>
                            <button type="button" class="btn btn-secondary btn-small" id="add-gain-card-btn">Add Gain Card</button>
                        </div>
                    </div>
                    <div class="settings-group">
                        <div class="settings-group-title">Troubleshooting</div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="global-debug-logging"><input type="checkbox" id="global-debug-logging"${debugLoggingEnabled ? ' checked' : ''}> Serial debug logging</label>
                        </div>
                    </div>`;
  };

  P._renderSettingsUpdates = function() {
    return `<div class="settings-group">
                        <div class="settings-group-title">This version</div>
                        <div class="settings-row settings-row-center">
                            <p class="settings-version settings-row-grow">Version <span id="settings-app-version">…</span></p>
                            <button type="button" class="btn btn-secondary btn-small" id="settings-check-updates">Check for updates now</button>
                        </div>
                    </div>
                    <div class="settings-group">
                        <div class="settings-group-title">Beta updates</div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="update-channel-beta"><input type="checkbox" id="update-channel-beta" aria-describedby="update-channel-beta-help"> Accept beta (pre-release) updates</label>
                            <p class="settings-help" id="update-channel-beta-help">Beta builds arrive before the stable release.</p>
                        </div>
                    </div>`;
  };

  // ─── Bindings ──────────────────────────────────────────────────────────────

  P._bindSettingsPanel = function(key) {
    switch (key) {
      case 'general': return this._bindSettingsGeneral(); // theme select is wired by setupThemeToggle (renderer.js)
      case 'control': return this._bindSettingsControl();
      case 'accessibility': return this._a11yBindSettingsEvents();
      case 'updates': return this._bindSettingsUpdates();
      case 'network': return typeof this._bindSettingsNetwork === 'function' ? this._bindSettingsNetwork() : undefined;
      default: return undefined;
    }
  };

  P._bindSettingsGeneral = function() {
    const demoBox = document.getElementById('general-demo-mode');
    if (demoBox) {
      demoBox.addEventListener('change', () => {
        const on = Boolean(demoBox.checked);
        this.config.demoMode = on;
        this.saveConfig();
        if (typeof this.setDemoMode === 'function') this.setDemoMode(on);
      });
    }
  };

  P._bindSettingsControl = function() {
    const timingInput = document.getElementById('global-timing-ms');
    if (timingInput) {
      timingInput.addEventListener('change', () => {
        const ms = Number.parseInt(timingInput.value, 10);
        if (!Number.isFinite(ms) || ms < 10 || ms > 2000) {
          timingInput.value = String(this._getGlobalTimingMs());
          return;
        }
        this._applyGlobalTimingMs(ms);
      });
    }

    const smoothingInput = document.getElementById('global-gauge-smoothing');
    const smoothingValue = document.getElementById('global-gauge-smoothing-value');
    if (smoothingInput && smoothingValue) {
      const updateSmoothing = () => {
        const pct = Math.max(0, Math.min(95, Number.parseInt(smoothingInput.value, 10) || 0));
        this.config.globalGaugeSmoothingPct = pct;
        smoothingValue.textContent = `${pct}%`;
        this.saveConfig();
      };
      smoothingInput.addEventListener('input', updateSmoothing);
      smoothingInput.addEventListener('change', updateSmoothing);
    }

    const autoStartInput = document.getElementById('global-auto-start-polling');
    if (autoStartInput) {
      autoStartInput.addEventListener('change', () => {
        this.config.globalAutoStartPolling = Boolean(autoStartInput.checked);
        this.saveConfig();
      });
    }

    const debugLoggingInput = document.getElementById('global-debug-logging');
    if (debugLoggingInput) {
      debugLoggingInput.addEventListener('change', () => {
        this.config.globalDebugLoggingEnabled = Boolean(debugLoggingInput.checked);
        this.saveConfig();
      });
    }

    const boardLayoutSelect = document.getElementById('global-board-layout');
    if (boardLayoutSelect) {
      boardLayoutSelect.addEventListener('change', () => {
        this._applyBoardLayout(boardLayoutSelect.value, true);
      });
    }

    const boardSitesSelect = document.getElementById('global-board-sites');
    if (boardSitesSelect) {
      boardSitesSelect.addEventListener('change', () => {
        this.config.boardSites = boardSitesSelect.value === 'one' ? 'one' : 'all';
        this.saveConfig();
        this.refreshMeterBoard?.();
        this._repaintAllCanvases?.();
      });
    }

    document.getElementById('add-swr-card-btn')?.addEventListener('click', () => {
      this.activateTab?.('control');
      this.addSwrCard();
      this.closeSettings();
    });
    document.getElementById('add-gain-card-btn')?.addEventListener('click', () => {
      this.activateTab?.('control');
      this.addGainCard();
      this.closeSettings();
    });
  };

  P._bindSettingsUpdates = function() {
    const betaBox = document.getElementById('update-channel-beta');
    if (betaBox) {
      betaBox.addEventListener('change', () => {
        if (typeof this.setUpdateChannel === 'function') {
          this.setUpdateChannel(betaBox.checked ? 'beta' : 'stable');
        }
      });
    }
    document.getElementById('settings-check-updates')?.addEventListener('click', () => {
      document.getElementById('update-button')?.click();
    });
    this._settingsFollowUpdateButton();
    return this._refreshSettingsUpdates();
  };

  // The updater keeps its state on #update-button, which is no longer shown in the title
  // bar. The button in Settings › Updates says and does the same, and the gear carries a
  // dot while an update is waiting to be downloaded or installed.
  P._settingsShowUpdateState = function() {
    const source = document.getElementById('update-button');
    if (!source) return null;
    const text = String(source.querySelector?.('.update-text')?.textContent || '').trim();
    const idle = !text || text === 'Check Updates';
    const has = (name) => Boolean(source.classList?.contains?.(name));
    const waiting = has('available') || has('ready-to-install');
    const button = document.getElementById('settings-check-updates');
    if (button) {
      button.textContent = idle ? 'Check for updates now' : text;
      button.disabled = source.disabled === true;
    }
    const dot = document.getElementById('settings-update-dot');
    if (dot) dot.hidden = !waiting;
    this._settingsUpdateWaiting = waiting;
    this._settingsNameGear();
    return { text: idle ? '' : text, waiting };
  };

  // The gear opens Settings and, drawn as a cross while Settings is shown, closes it.
  P._settingsNameGear = function() {
    const gear = document.getElementById('settings-button');
    if (!gear) return;
    const name = this._settingsIsOpen() ? 'Close Settings'
      : (this._settingsUpdateWaiting ? 'Settings, an update is available' : 'Settings');
    gear.setAttribute('aria-label', name);
    gear.setAttribute('title', this._settingsIsOpen() ? 'Close Settings (Esc)' : 'Settings (Ctrl+,)');
  };

  P._settingsFollowUpdateButton = function() {
    const source = document.getElementById('update-button');
    this._settingsShowUpdateState();
    if (!source || this._settingsUpdateObserver || typeof MutationObserver !== 'function') return;
    this._settingsUpdateObserver = new MutationObserver(() => this._settingsShowUpdateState());
    this._settingsUpdateObserver.observe(source, { attributes: true, childList: true, subtree: true, characterData: true });
  };

  // Version label + beta checkbox. Betas are opt-in: the box is unchecked unless the
  // user ticked it, whatever the running version.
  P._refreshSettingsUpdates = async function() {
    let version = '';
    try {
      version = (await window.electronAPI?.getAppVersion?.()) || '';
    } catch (_) { /* bridge unavailable */ }
    const span = document.getElementById('settings-app-version');
    if (span) span.textContent = version || 'unknown';
    const betaBox = document.getElementById('update-channel-beta');
    if (betaBox && typeof this.isBetaUpdatesEnabled === 'function') {
      try { betaBox.checked = Boolean(this.isBetaUpdatesEnabled(version)); } catch (_) { /* leave as is */ }
    }
  };
})();
