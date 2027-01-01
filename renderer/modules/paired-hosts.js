// Other Meter Hosts this computer is paired with (docs/adr/0006): their Meters on the
// Control tab, and the list in Settings › Network where one is paired or forgotten.
//
// This window never talks to another computer. The main process does (lib/core/
// host-links.js), checks everything it is told, and sends the result here as
// 'paired-hosts-event' messages. A Meter of another Meter Host is a record like any
// other, with record.remoteHost set to that Meter Host's id; host-meters.js keeps each
// source's Meters apart.
//
// Only this computer's own window has any of this: the browser bridge has none of the
// pairedHost* calls, so a browser or phone signed in to this computer sees only the
// Meters connected to it.
(function attachPairedHostsModule() {
    if (typeof DWMControl === 'undefined') {
        console.error('DWMControl not defined before paired-hosts module loaded');
        return;
    }
    const P = DWMControl.prototype;
    const BACKFILL_MS = 5 * 60 * 1000;
    const api = () => window.electronAPI || {};

    // What a link's state means, in the list and on a card of a Meter it cannot reach.
    const STATE_TEXT = {
        connecting: 'Connecting…',
        connected: 'Connected',
        'needs-password': 'Needs its password',
        'wrong-key': 'Not the paired computer',
        'too-old': 'Its DWM Control is too old',
        unreachable: 'Out of reach; trying again',
        waiting: 'Waiting to try again',
    };

    P._pairedAvailable = function() {
        return typeof api().pairedHostsSubscribe === 'function';
    };

    P._pairedHostName = function(id) {
        return this.pairedHosts?.get(id)?.name || null;
    };

    P._pairedHostRate = function(id) {
        return this.pairedHosts?.get(id)?.rateMs;
    };

    P._pairedRecords = function(id) {
        return [...this.meterRegistry.values()].filter(r => r.remoteHost === id);
    };

    // Why the Meters of a Meter Host cannot be reached, or null when they can.
    P._pairedDownReason = function(host) {
        if (!host || host.state === 'connected') return null;
        if (host.state === 'connecting') return `Connecting to ${host.name}…`;
        return `${host.name}: ${host.error || STATE_TEXT[host.state] || 'not connected'}`;
    };

    // One Meter Host as the main process now describes it.
    P._pairedApplyHost = function(host) {
        if (!host || typeof host.id !== 'string') return;
        const before = this.pairedHosts.get(host.id);
        this.pairedHosts.set(host.id, host);
        const down = this._pairedDownReason(host);
        for (const record of this._pairedRecords(host.id)) {
            record.hostLinkDown = down;
            if (record.state && Number.isFinite(host.rateMs)) record.state.pollIntervalMs = host.rateMs;
            if (down && record.hostView && record.connectionState !== 'available') {
                this._hostApplyView({ ...record.hostView, state: 'available', reading: null, lastError: null });
            } else if (down) {
                this.updateMeterCardUI?.(record.key);
            }
        }
        if (before && before.name !== host.name && this._pairedRecords(host.id).length) this._hostDrawBoard();
        if (!before || before.state !== host.state) {
            this.appendOutput?.(`Meter Host ${host.name}: ${host.state === 'connected' ? 'connected' : (host.error || STATE_TEXT[host.state] || host.state)}`);
        }
        this._pairedRenderList();
    };

    // The whole picture: every paired Meter Host and its Meters.
    P._pairedSubscribe = async function() {
        const asked = this._pairedAsked = (this._pairedAsked || 0) + 1;
        let res;
        try {
            res = await api().pairedHostsSubscribe({ historyMs: BACKFILL_MS });
        } catch (_) {
            return false;
        }
        if (asked !== this._pairedAsked || !res || res.success !== true || !Array.isArray(res.hosts)) return false;
        const wanted = new Set(res.hosts.map(h => h.id));
        for (const id of [...this.pairedHosts.keys()]) {
            if (wanted.has(id)) continue;
            this.pairedHosts.delete(id);
            this._hostSyncMeters([], {}, id);
        }
        for (const host of res.hosts) {
            const { meters, history, ...view } = host;
            this._pairedApplyHost(view);
            if (view.state === 'connected') this._pairedSyncMeters(view.id, meters, history);
        }
        this._pairedRenderList();
        return true;
    };

    P._pairedSyncMeters = function(id, meters, history) {
        for (const record of this._pairedRecords(id)) record.hostLinkDown = null;
        this._hostSyncMeters(meters, history || {}, id);
        this._pairedRenderList(); // its count of meters
    };

    P._pairedOnEvent = function(event) {
        if (!event || typeof event !== 'object' || !this.pairedHosts) return;
        if (event.type === 'hosts') { this._pairedSubscribe(); return; }
        if (event.type === 'host') {
            if (!event.host || !this.pairedHosts.has(event.host.id)) this._pairedSubscribe();
            else this._pairedApplyHost(event.host);
            return;
        }
        const id = event.host;
        if (!this.pairedHosts.has(id)) return;
        switch (event.type) {
            case 'meters': this._pairedSyncMeters(id, event.meters, event.history); break;
            case 'meter': {
                if (!event.meter || event.meter.host !== id) return;
                // A key another source already has stays that source's.
                const existing = this.meterRegistry.get(event.meter.key);
                if (existing && existing.remoteHost !== id) return;
                this._hostApplyView(event.meter);
                break;
            }
            case 'reading': {
                const record = this.meterRegistry.get(event.key);
                if (record && record.remoteHost === id) this._hostOnReading(event.key, event.reading);
                break;
            }
            default: break;
        }
    };

    // Called once at startup, after the window follows its own Meter Host.
    P.setupPairedHosts = function() {
        this.pairedHosts = new Map();
        if (!this._pairedAvailable()) return Promise.resolve(false);
        api().onPairedHostsEvent?.(event => this._pairedOnEvent(event));
        return this._pairedSubscribe();
    };

    // ─── Settings › Network: Other Meter Hosts ────────────────────────────────

    P._renderPairedHosts = function() {
        if (!this._pairedAvailable()) return '';
        return `<div class="sv-props-section" id="paired-hosts">
                        <div class="sv-props-title">Other Meter Hosts</div>
                        <p class="settings-help" id="paired-hosts-help">Show the meters of another computer running DWM Control on this window's Control tab. On that computer, open Settings › Network, turn on network access and copy its pairing code. Its own remote-control switches decide what this computer may change there.</p>
                        <ul class="paired-hosts-list" id="paired-hosts-list" aria-label="Paired Meter Hosts"></ul>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="paired-host-code">Pairing code</label>
                            <input type="text" id="paired-host-code" class="sv-props-input" autocomplete="off" spellcheck="false" maxlength="2048" placeholder="dwmcontrol://pair?…" aria-describedby="paired-hosts-help">
                        </div>
                        <div class="sv-props-field">
                            <label class="sv-props-label" for="paired-host-password">That computer's network password</label>
                            <div class="network-inline">
                                <input type="password" id="paired-host-password" class="sv-props-input" autocomplete="off" maxlength="1024" aria-describedby="paired-host-password-help">
                                <button type="button" class="btn btn-secondary btn-small" id="paired-host-add">Pair</button>
                            </div>
                            <p class="settings-help" id="paired-host-password-help"></p>
                        </div>
                        <p class="settings-help" id="paired-hosts-status" role="status" aria-live="polite"></p>
                    </div>`;
    };

    P._pairedSay = function(text) {
        const el = document.getElementById('paired-hosts-status');
        if (el) el.textContent = text || '';
    };

    // What went wrong, for the person pairing.
    P._pairedFailureText = function(res) {
        const code = res && res.code;
        if (code === 'TOO_MANY_ATTEMPTS' && Number.isFinite(res.retryAfter)) return `Too many attempts. That computer asks you to wait ${Math.ceil(res.retryAfter)} seconds.`;
        return (res && res.error) || 'That did not work.';
    };

    P._pairedRenderList = function() {
        const list = document.getElementById('paired-hosts-list');
        if (!list) return;
        const esc = (value) => this.escapeHtml(value);
        const saved = this._pairedSaved || [];
        list.innerHTML = saved.length ? saved.map((host) => {
            const link = this.pairedHosts?.get(host.id);
            const state = link ? link.state : 'connecting';
            const status = link && link.state !== 'connected' && link.error ? link.error : (STATE_TEXT[state] || state);
            const meters = this._pairedRecords(host.id).length;
            const count = state === 'connected' ? ` · ${meters} ${meters === 1 ? 'meter' : 'meters'}` : '';
            const needs = state === 'needs-password' || host.password === 'none';
            const id = esc(host.id);
            return `<li class="paired-host paired-host-${esc(state)}" data-paired-host="${id}">
                            <div class="paired-host-line">
                                <span class="paired-host-name">${esc(host.name)}</span>
                                <span class="paired-host-state">${esc(status)}${count}</span>
                                <button type="button" class="btn btn-secondary btn-small" data-paired-action="forget" aria-label="Forget ${esc(host.name)}">Forget</button>
                            </div>${needs ? `
                            <div class="network-inline">
                                <input type="password" class="sv-props-input" data-paired-password autocomplete="off" maxlength="1024" aria-label="Password for ${esc(host.name)}">
                                <button type="button" class="btn btn-secondary btn-small" data-paired-action="password">Connect</button>
                            </div>` : ''}
                        </li>`;
        }).join('') : '<li class="paired-host-none">None yet.</li>';
    };

    P._refreshPairedHosts = async function() {
        if (!this._pairedAvailable() || !document.getElementById('paired-hosts')) return null;
        let res;
        try { res = await api().pairedHostsList(); } catch (_) { return null; }
        if (!res || res.success !== true) return null;
        this._pairedSaved = Array.isArray(res.hosts) ? res.hosts : [];
        const help = document.getElementById('paired-host-password-help');
        if (help) {
            help.textContent = res.canKeepPasswords
                ? 'Kept in this computer\'s keychain, so it is asked for once.'
                : 'This computer has no keychain, so the password is kept only until the app closes and is asked for again.';
        }
        this._pairedRenderList();
        return res;
    };

    P._pairedAdd = async function() {
        const codeEl = document.getElementById('paired-host-code');
        const passwordEl = document.getElementById('paired-host-password');
        const button = document.getElementById('paired-host-add');
        if (!codeEl || !passwordEl) return;
        const code = codeEl.value.trim();
        const password = passwordEl.value;
        if (!code) { this._pairedSay('Paste the pairing code from the other computer.'); return; }
        if (!password) { this._pairedSay('Type that computer\'s network password.'); return; }
        if (button) button.disabled = true;
        this._pairedSay('Pairing…');
        let res;
        try { res = await api().pairedHostAdd(code, password); } catch (error) { res = { success: false, error: error.message }; }
        if (button) button.disabled = false;
        passwordEl.value = ''; // not kept in the page, whatever the outcome
        if (res && res.success) {
            codeEl.value = '';
            this._pairedSay(`Paired with ${res.host?.name || 'the Meter Host'}. Its meters appear on the Control tab.`);
            this.announce?.('Paired.');
        } else {
            this._pairedSay(this._pairedFailureText(res));
        }
        await this._refreshPairedHosts();
    };

    P._pairedListClick = async function(event) {
        const button = event.target?.closest?.('[data-paired-action]');
        const row = button?.closest?.('[data-paired-host]');
        if (!button || !row) return;
        const id = row.getAttribute('data-paired-host');
        const host = (this._pairedSaved || []).find(h => h.id === id);
        if (!host) return;
        if (button.getAttribute('data-paired-action') === 'forget') {
            if (!window.confirm(`Forget ${host.name}?\n\nIts meters leave this window and its password is deleted from this computer.`)) return;
            const res = await api().pairedHostForget(id);
            this._pairedSay(res && res.success ? `Forgot ${host.name}.` : this._pairedFailureText(res));
        } else {
            const input = row.querySelector('[data-paired-password]');
            const password = input ? input.value : '';
            if (!password) { this._pairedSay('Type the password first.'); return; }
            button.disabled = true;
            this._pairedSay('Checking the password…');
            let res;
            try { res = await api().pairedHostSetPassword(id, password); } catch (error) { res = { success: false, error: error.message }; }
            if (input) input.value = '';
            button.disabled = false;
            this._pairedSay(res && res.success ? `Connecting to ${host.name}.` : this._pairedFailureText(res));
        }
        await this._refreshPairedHosts();
    };

    P._bindPairedHosts = function() {
        if (!this._pairedAvailable()) return;
        document.getElementById('paired-host-add')?.addEventListener('click', () => this._pairedAdd());
        document.getElementById('paired-hosts-list')?.addEventListener('click', (event) => this._pairedListClick(event));
        for (const id of ['paired-host-code', 'paired-host-password']) {
            document.getElementById(id)?.addEventListener('keydown', (event) => { if (event.key === 'Enter') this._pairedAdd(); });
        }
    };
})();
