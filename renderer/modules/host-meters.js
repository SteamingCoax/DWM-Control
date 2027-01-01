// The meters, as this window sees them. The Meter Host reads every meter once
// (lib/core/meter-service.js) and each window or browser is a viewer: nothing here
// opens a serial port or runs a polling timer.
//
// The host's meters are the records in meterRegistry. sendApiCommand answers reads from
// what the host last told us (record.hostView, record.hostReading) and turns writes into
// named requests to the host; readings arrive as events. Demo meters are the host's too
// (isHostedDemo).
//
// Until the host has answered, and again whenever it stops reading its meters, there is
// nothing to show: this window asks again every few seconds (_hostFollow, _hostWait).
(function attachHostMetersModule() {
    if (typeof DWMControl === 'undefined') {
        console.error('DWMControl not defined before host-meters module loaded');
        return;
    }
    const P = DWMControl.prototype;

    const POWER_METRICS = ['inst', 'avg', 'peak', 'max', 'min', 'dev'];
    const BACKFILL_MS = 5 * 60 * 1000;   // the longest history window a card offers
    const UPDATE_HOLD_MS = 10 * 60 * 1000; // how long a finished update's card outlives the host's listing of it
    const BOARD_RETRY_MS = 300;          // how often a declined board redraw is tried again
    const FRESH_CHECK_MS = 5000;         // how often this window checks it is still hearing from the host
    const RESYNC_MS = 60000;             // ...and how long it goes without asking for the whole picture again
    const ANSWER_TIMEOUT_MS = 5000;      // how long one question to the host may take before it is asked again
    const RETRY_MS = 3000;               // ...and how long to wait before asking again
    const CARD_STATE = {
        connected: 'connected',
        available: 'available',
        connecting: 'available',
        'not-configured': 'not-configured',
        disconnected: 'disconnected',
        released: 'updating',
    };

    const api = () => window.electronAPI || {};
    // A demo meter's name reads as words on its card.
    const shownName = (view) => (view.demo ? String(view.name || '').replace(/_/g, ' ') : (view.name || ''));
    const fixed = (value, digits) => (Number.isFinite(Number(value)) ? Number(value) : 0).toFixed(digits);

    function apiError(code, message) {
        const error = new Error(message);
        error.code = code;
        return error;
    }

    function rawLine(resp) {
        const head = ['proto', 'type', 'status', 'cmd', 'req'];
        const tokens = head.filter(k => resp[k] !== undefined).map(k => `${k}=${resp[k]}`);
        Object.keys(resp).forEach(k => {
            if (head.includes(k) || k === 'raw') return;
            tokens.push(`${k}=${String(resp[k]).replace(/ /g, '_')}`);
        });
        return tokens.join(' ');
    }

    // The facts a card shows; a 'meter' event that changes none of them needs no redraw.
    function factsKey(view) {
        if (!view) return '';
        return JSON.stringify([
            view.name, view.uid, view.protocolVersion, view.element, view.elementProfiles,
            view.range, view.brightness, view.averagingS, (view.commands || []).length, view.firmware && view.firmware.raw,
        ]);
    }

    // A Meter of another Meter Host (renderer/modules/paired-hosts.js) has that Meter
    // Host's id here; one of this computer's own has none.
    P._hostIsRemote = function(record) {
        return Boolean(record && record.remoteHost);
    };

    // Where a meter is, for a message: its port here, or the Meter Host that has it.
    P._hostPlace = function(record) {
        if (!record) return '';
        if (record.remoteHost) return `on ${this._pairedHostName?.(record.remoteHost) || 'another Meter Host'}`;
        return `at ${record.portPath}`;
    };

    // ─── Pure: answer a read from what the host told us ───────────────────────

    // Returns the reply for a read command, or null if the command is not a read.
    P._hostAnswerRead = function(view, reading, command, fields = {}) {
        const cmd = String(command || '');
        const v = view || {};
        const el = v.element || {};
        const profiles = Array.isArray(v.elementProfiles) ? v.elementProfiles : [];
        const ok = (payload = {}) => ({ proto: v.protocolVersion === '1' ? '1' : '2', type: 'resp', status: 'ok', cmd, ...payload });
        const info = () => ({
            elem: el.elem == null ? '' : String(el.elem),
            etype: el.etype || '',
            eval: Number.isFinite(el.eval) ? el.eval.toFixed(3) : '',
            range: v.range ? v.range.label : '',
        });
        const profileFor = (n) => {
            const elem = Number.parseInt(n, 10);
            const found = profiles.find(p => p.elem === elem);
            if (found) return found;
            if (elem === el.elem) return { elem, eval: el.eval, etype: el.etype };
            return null;
        };
        const needReading = () => {
            if (!reading) throw apiError('ERR_NO_READING', 'No reading from the host yet');
            return reading;
        };

        switch (cmd) {
            case 'pwr.snap': {
                const r = needReading();
                const d = [...POWER_METRICS.map(m => fixed(r[m], 6)), fixed(r.pvolt, 2), fixed(r.svolt, 1)].join(',');
                return ok({ d, ...info() });
            }
            case 'pwr.get': {
                const r = needReading();
                const met = String(fields.met || 'avg').toLowerCase();
                if (![...POWER_METRICS, 'pvolt', 'svolt'].includes(met)) throw apiError('ERR_UNKNOWN_METRIC', `Unknown metric: ${met}`);
                const value = met === 'pvolt' ? fixed(r.pvolt, 2) : met === 'svolt' ? fixed(r.svolt, 1) : fixed(r[met], 6);
                return ok({ met, value, ...info() });
            }
            case 'pwr.info': return ok(info());
            case 'sys.id': return ok({ uid: v.uid || '', dname: shownName(v) });
            case 'sys.nget': return ok({ dname: shownName(v) });
            case 'sys.cmds': return ok({ cmds: (v.commands || []).join(',') });
            case 'sys.fw':
                if (!v.firmware || !v.firmware.raw) throw apiError('ERR_NO_READING', 'The host has not read the firmware version yet');
                return ok({ fver: v.firmware.raw });
            case 'cfg.elems': {
                const payload = {};
                profiles.forEach(p => {
                    payload[`e${p.elem}v`] = fixed(p.eval, 3);
                    payload[`e${p.elem}t`] = p.etype;
                });
                return ok(payload);
            }
            case 'cfg.elem': {
                const p = profileFor(fields.elem == null ? el.elem : fields.elem);
                if (!p) throw apiError('ERR_VALUE_RANGE', 'No such element');
                return ok({ elem: String(p.elem), eval: fixed(p.eval, 6), etype: p.etype });
            }
            case 'cfg.get': {
                const key = String(fields.key || '');
                switch (key) {
                    case 'bright':
                        if (v.brightness == null) throw apiError('ERR_NO_READING', 'The host has not read this setting yet');
                        return ok({ key, val: String(v.brightness) });
                    case 'avgw':
                        if (v.averagingS == null) throw apiError('ERR_NO_READING', 'The host has not read this setting yet');
                        return ok({ key, val: fixed(v.averagingS, 3) });
                    case 'elem': return ok({ key, val: el.elem == null ? '' : String(el.elem) });
                    case 'range': return ok({ key, val: v.range ? String(v.range.cfg) : '' });
                    case 'eval':
                    case 'etype': {
                        const p = profileFor(fields.elem == null ? el.elem : fields.elem);
                        if (!p) throw apiError('ERR_VALUE_RANGE', 'No such element');
                        const val = key === 'eval' ? fixed(p.eval, 6) : p.etype;
                        return ok(fields.elem == null ? { key, val } : { key, elem: String(p.elem), val });
                    }
                    default: throw apiError('ERR_BAD_ENUM', 'Unknown setting');
                }
            }
            default: return null;
        }
    };

    // ─── Commands ─────────────────────────────────────────────────────────────

    // A write: ask the host by name. Throws with the host's reason if it says no.
    P._hostRequest = async function(record, command, fields = {}) {
        const a = api();
        const key = record.key;
        const cmd = String(command || '');
        const ok = (payload = {}) => ({ proto: record.hostView?.protocolVersion === '1' ? '1' : '2', type: 'resp', status: 'ok', cmd, ...payload });
        const ask = async (promise) => {
            const res = await promise;
            if (!res || res.success !== true) {
                throw apiError(res?.notAllowed ? 'NOT_ALLOWED' : (res?.code || 'ERR_HOST'), res?.error || 'The host did not accept the request');
            }
            // The reply carries the meter as it now is, so a read made straight after sees it.
            if (res.meter && res.meter.key === key) record.hostView = res.meter;
            return res;
        };

        switch (cmd) {
            case 'cfg.set': {
                const name = String(fields.key || '');
                const raw = fields.val;
                const arg = { key, name, value: typeof raw === 'number' ? raw : String(raw ?? '').trim() };
                if (fields.elem != null && fields.elem !== '') arg.element = Number.parseInt(fields.elem, 10);
                const res = await ask(a.meterSetConfig(arg));
                const payload = { key: name, val: String(res.value ?? arg.value) };
                if (arg.element !== undefined) payload.elem = String(arg.element);
                return ok(payload);
            }
            case 'sys.nset': {
                const res = await ask(a.meterRename(key, String(fields.name || '')));
                return ok({ dname: res.name });
            }
            case 'sys.save': await ask(a.meterSave(key)); return ok();
            case 'sys.rst': await ask(a.meterRestart(key)); return ok();
            case 'sys.fw': {
                await ask(a.meterRefresh(key));
                return this._hostAnswerRead(record.hostView, record.hostReading, 'sys.fw', fields);
            }
            // The host sends the meter into update mode and steps aside until it is back.
            case 'sys.dfu': await ask(a.meterEnterDfu(key)); return ok();
            default: throw apiError('ERR_UNKNOWN_CMD', `${cmd} is not a command the host passes on`);
        }
    };

    P._hostHandleCommand = async function(record, command, fields = {}) {
        const key = record.key;
        const req = String(record.state.nextRequestId++);
        const proto = record.hostView?.protocolVersion === '1' ? '1' : '2';
        try {
            this.appendMeterDebug?.(key, 'TX', this.buildApiFrame(command, req, fields, proto));
        } catch (_) { /* debug only */ }

        try {
            let resp = null;
            const firmwareUnread = command === 'sys.fw' && !record.hostView?.firmware?.raw;
            if (!firmwareUnread) resp = this._hostAnswerRead(record.hostView, record.hostReading, command, fields);
            if (!resp) resp = await this._hostRequest(record, command, fields);
            resp.req = req;
            resp.raw = rawLine(resp);
            this.appendMeterDebug?.(key, 'RX', `${resp.raw}\r\n`);
            this.updateMeterLastFrame?.(key);
            return resp;
        } catch (error) {
            this.appendMeterDebug?.(key, 'RX', `proto=${proto} type=err status=error cmd=${command} req=${req} code=${error.code || 'ERR_HOST'}\r\n`);
            throw error;
        }
    };

    // ─── Following the host ───────────────────────────────────────────────────

    P._hostActive = function() {
        return this._hostFollowing === true;
    };

    P._hostRecords = function() {
        return [...this.meterRegistry.values()];
    };

    P._hostFixActive = function() {
        const active = this.meterRegistry.get(this.activeMeterKey);
        if (!active || active.connectionState !== 'connected') {
            this.activeMeterKey = null;
            for (const [k, r] of this.meterRegistry) {
                if (r.connectionState === 'connected') { this.activeMeterKey = k; break; }
            }
        }
        this.isConnected = [...this.meterRegistry.values()].some(r => r.connectionState === 'connected');
    };

    // Readings the host already had, placed on this window's clock.
    P._hostBackfill = function(record, history, maxPowerW = 0) {
        if (!record.state || !Array.isArray(history) || history.length === 0) return;
        const offset = Date.now() - history[history.length - 1].t;
        const clip = v => {
            const n = Number.parseFloat(v) || 0;
            return maxPowerW > 0 ? Math.min(Math.max(0, n), maxPowerW) : Math.max(0, n);
        };
        record.state.history = history.map(p => {
            const point = { t: p.t + offset };
            POWER_METRICS.forEach(m => { point[m] = clip(p[m]); });
            return point;
        });
    };

    P._hostRefreshFacts = async function(key) {
        const quiet = { quiet: true };
        const steps = ['refreshDeviceIdentity', 'loadDeviceName', 'refreshElementProfiles', 'refreshPowerInfo', 'refreshCfgBrightness', 'refreshCfgAvgw'];
        for (const step of steps) {
            const record = this.meterRegistry.get(key);
            if (record?.connectionState !== 'connected') return;
            try { await this[step](key, quiet); } catch (_) { /* shown on the card by the step itself */ }
        }
    };

    P._hostConnected = function(record, view, history) {
        const key = record.key;
        if (!record.state) {
            record.state = this._seedMeterStateFromPrefs(key, this.createMeterState());
            const layout = this._resolveMeterCardLayout(record);
            record.state.cardLayout = layout;
            if (layout !== 'dual') this._setMeterCardLayout(key, layout);
        }
        record.state.protocolVersion = view.protocolVersion === '1' ? '1' : '2';
        record._hostConnectedAt = Date.now();
        record.protocolVersion = record.state.protocolVersion;
        const rateMs = record.remoteHost ? this._pairedHostRate?.(record.remoteHost) : this._hostRateMs;
        if (Number.isFinite(rateMs)) record.state.pollIntervalMs = rateMs;
        record.connectionState = 'connected';
        record.hostReconnecting = false;
        if (!this.activeMeterKey) this.activeMeterKey = key;
        this.isConnected = true;
        if (history) this._hostBackfill(record, history, view.maxPowerW || 0);

        this.appendOutput?.(record.remoteHost ? `Connected to ${record.friendlyName || 'DWM V2'} ${this._hostPlace(record)}` : `Connected to ${record.portPath}`);
        this.announce?.(`Connected to ${record.friendlyName || 'DWM V2'}`);
        this.updateMeterCardUI?.(key);
        if (typeof this._fwOnReconnected === 'function') this._fwOnReconnected(key);
        this._autoQueryMeterOnConnect?.(key);
        if (this.config?.globalAutoStartPolling !== false) this.startMeterMonitoring?.(key);
    };

    P._hostNewRecord = function(view) {
        const port = { path: view.portPath, serialNumber: view.serialNumber };
        if (view.demo) port.friendlyName = String(view.name || 'Demo meter').replace(/_/g, ' ');
        const record = this.upsertMeterRecord(view.key, port);
        record.isHostedDemo = view.demo === true;
        record.remoteHost = typeof view.host === 'string' ? view.host : null;
        record.connectionState = 'available';
        return record;
    };

    // Why the host could not open a meter's port, kept while it tries again (its state goes
    // 'connecting' and back at every try, with the reason blank in between). Without this a
    // card whose port another program holds only says "Connect to this meter", and Connect fails.
    const PORT_BUSY = /cannot lock port|resource temporarily unavailable|resource busy|access denied|EBUSY/i;
    P._hostNoteOpenError = function(record, view) {
        if (view.state === 'connecting') return false;
        const message = view.state === 'available' && view.lastError ? String(view.lastError) : null;
        if (message === (record.hostOpenError || null)) return false;
        record.hostOpenError = message;
        if (message) {
            const name = record.friendlyName || 'DWM V2';
            if (PORT_BUSY.test(message)) {
                this.appendOutput?.(`${name} ${this._hostPlace(record)} is in use by another program; the host computer keeps trying.`);
                this.announce?.(`${name} is in use by another program.`, { assertive: true });
            } else {
                this.appendOutput?.(`The host computer could not connect to ${name} ${this._hostPlace(record)}: ${message}`);
            }
        }
        return true;
    };

    // The card's status line for that, or null when the host has no such trouble with the meter.
    P._hostConnectProblem = function(record) {
        if (record && record.hostLinkDown) return record.hostLinkDown;
        const message = record && record.hostOpenError;
        if (!message) return null;
        if (PORT_BUSY.test(message)) return 'In use by another program. Close that program and the host computer connects by itself.';
        return record.hostReconnecting ? null : `The host computer could not connect and keeps trying: ${message}`;
    };

    // One meter as the host now describes it.
    P._hostApplyView = function(view, options = {}) {
        if (!view || typeof view.key !== 'string') return;
        const key = view.key;
        let record = this.meterRegistry.get(key);
        if (!record) {
            record = this._hostNewRecord(view);
            if (!options.deferBoard) this._hostDrawBoard();
        }

        const previous = record.hostView;
        record.hostView = view;
        record.portPath = view.portPath;
        record.lastSeenAt = Date.now();
        if (view.serialNumber) record.serialNumber = view.serialNumber;
        if (view.uid) record.apiUid = view.uid;
        if (view.demo && view.name) record.friendlyName = String(view.name).replace(/_/g, ' ');
        if (view.reading) record.hostReading = view.reading;

        const target = CARD_STATE[view.state] || 'available';
        const was = record.connectionState;
        const problemChanged = this._hostNoteOpenError(record, view);
        if (target === 'connected') {
            if (was !== 'connected') {
                this._hostConnected(record, view, options.history);
                return;
            }
            if (previous && previous.historyEpoch !== view.historyEpoch && record.state) record.state.history = [];
            if (factsKey(previous) !== factsKey(view)) this._hostRefreshFacts(key);
            return;
        }
        if (was === target) {
            if (problemChanged) this.updateMeterCardUI?.(key);
            return;
        }

        if (was === 'connected') {
            this.stopMeterMonitoring?.(key, true);
            this._hostCloseRawPort(record); // a raw-command port of this window's own goes with the connection
        }
        record.connectionState = target;
        record.hostReconnecting = false;
        if (target === 'disconnected') {
            record.hostReading = null;
            this.resetMeterReadings?.(key);
            this.appendOutput?.(record.remoteHost ? `Disconnected from ${record.friendlyName || 'DWM V2'} ${this._hostPlace(record)}` : `Disconnected from ${record.portPath}`);
            this.announce?.(`Disconnected from ${record.friendlyName || 'DWM V2'}`);
        } else if (target === 'available' && was === 'connected') {
            // The host lost the meter and is trying again by itself. Say so, as the window's
            // own watchdog used to: silence here would leave a screen reader user guessing.
            const name = record.friendlyName || 'DWM V2';
            record.hostReconnecting = true; // the card's status line says so until the meter is back or goes
            if (record.hostLinkDown) {
                this.appendOutput?.(`${name} ${this._hostPlace(record)} is out of reach: ${record.hostLinkDown}`);
                this.announce?.(`${name} is out of reach.`, { assertive: true });
            } else {
                this.appendOutput?.(`${name} ${this._hostPlace(record)} stopped responding; the host computer is reconnecting.`);
                this.announce?.(`${name} is not responding. Reconnecting.`, { assertive: true });
            }
        } else if (target === 'not-configured') {
            this.appendOutput?.(`Device ${this._hostPlace(record)} did not respond to API probe — not configured for API.`);
            this.announce?.(`${record.friendlyName || 'DWM V2'} is not configured for the API`, { assertive: true });
        }
        this._hostFixActive();
        this.updateMeterCardUI?.(key);
    };

    // The board declines to redraw while one of its controls is in use or a card's
    // dialog is open. Nothing else would redraw it later, so a redraw that was declined is tried again until every
    // meter has its card and no card is left over.
    P._hostBoardInStep = function() {
        try {
            if (!document.getElementById('meter-board')) return true; // nothing to draw on
            const cards = document.querySelectorAll('[id^="meter-card-"]');
            if (cards.length !== this.meterRegistry.size) return false;
            for (const key of this.meterRegistry.keys()) {
                if (!document.getElementById(`meter-card-${this.meterSafeId(key)}`)) return false;
            }
            return true;
        } catch (_) {
            return true; // nothing to draw on
        }
    };

    P._hostDrawBoard = function() {
        this.refreshMeterBoard?.();
        if (this._hostBoardTimer || this._hostBoardInStep()) return;
        this._hostBoardTimer = setInterval(() => {
            if (this._hostActive() && !this._hostBoardInStep()) this.refreshMeterBoard?.();
            if (!this._hostActive() || this._hostBoardInStep()) {
                clearInterval(this._hostBoardTimer);
                this._hostBoardTimer = null;
            }
        }, BOARD_RETRY_MS);
        this._hostBoardTimer.unref?.();
    };

    // A card the host no longer lists is kept only for an update this window is running
    // (or has just finished), so its progress and result stay on screen. A card that is
    // merely shown as updating because someone else started one goes with the host's list.
    P._hostHeldForUpdate = function(record) {
        const fw = record?.state?.fwUpdate;
        if (!fw || !fw.dfuSent) return false;
        if (this._fwIsRunning?.(record)) return true;
        return Boolean(fw.doneAt) && Date.now() - fw.doneAt < UPDATE_HOLD_MS;
    };

    // The whole list from one source: add what is new, drop what is gone. The source is
    // this window's own Meter Host (no remoteHost) or one paired Meter Host (its id); a
    // list from one never adds to or takes from another's Meters.
    P._hostSyncMeters = function(list, history = {}, remoteHost = null) {
        const views = (Array.isArray(list) ? list : []).filter(v => v && typeof v.key === 'string' && (v.host || null) === remoteHost);
        const seen = new Set(views.map(v => v.key));
        let changed = false;

        for (const [key, record] of [...this.meterRegistry]) {
            if ((record.remoteHost || null) !== remoteHost) continue;
            if (seen.has(key)) continue;
            if (this._hostHeldForUpdate(record)) continue;
            if (record.connectionState === 'connected') this.stopMeterMonitoring?.(key, true);
            this._hostCloseRawPort(record);
            this.meterRegistry.delete(key);
            changed = true;
            this.appendOutput?.(`Meter removed: ${remoteHost ? `${record.friendlyName || 'DWM V2'} ${this._hostPlace(record)}` : record.portPath}`);
        }

        // Cards first, then state: a card must exist before a meter can show as connected.
        for (const view of views) {
            if (this.meterRegistry.has(view.key)) continue;
            this._hostNewRecord(view);
            changed = true;
        }
        this._hostFixActive();
        // Only when the set of cards changed: redrawing the board disturbs whoever is using it.
        if (changed) this._hostDrawBoard();
        for (const view of views) {
            // A key another source already has stays that source's.
            if ((this.meterRegistry.get(view.key)?.remoteHost || null) !== remoteHost) continue;
            this._hostApplyView(view, { history: history[view.key], deferBoard: true });
        }
    };

    P._hostOnReading = function(key, reading) {
        const record = this.meterRegistry.get(key);
        if (!record || !reading) return;
        record.hostReading = reading;
        record._hostHeardAt = Date.now();
        if (record.connectionState !== 'connected' || !record.state?.monitorActive) return;
        this._hostRender(key);
    };

    P._hostRender = function(key) {
        return this.refreshPowerSnapshot(key, { quiet: true }).then(() => {
            const record = this.meterRegistry.get(key);
            if (!record?.state) return;
            this.setMeterStatus(key, `${record.state.pollIntervalMs}ms polling active. Snapshot data is updating live.`, 'active');
        }).catch(() => { /* refreshPowerSnapshot has shown it on the card */ });
    };

    P._hostShowRate = function() {
        const input = document.getElementById('global-timing-ms');
        if (input && document.activeElement !== input && Number.isFinite(this._hostRateMs)) input.value = String(this._hostRateMs);
    };

    P._hostApplyRate = function(ms) {
        if (!Number.isFinite(ms)) return;
        this._hostRateMs = ms;
        for (const record of this._hostRecords()) {
            if (record.state && !record.remoteHost) record.state.pollIntervalMs = ms;
        }
        // On the host computer the rate is this window's own setting, so it is kept.
        if (this.hostIsThisComputer && this.config && this.config.globalSampleIntervalMs !== ms) {
            this.config.globalTimingMs = ms;
            this.config.globalSampleIntervalMs = ms;
            this.saveConfig?.();
        }
        this._hostShowRate();
    };

    P._hostCloseRawPort = function(record) {
        if (!record || !record._hostRawOpen) return;
        record._hostRawOpen = false;
        if (record.state) record.state.serialBuffer = '';
        if (record.remoteHost) {
            try { Promise.resolve(api().pairedHostRawClose?.(record.key)).catch(() => {}); } catch (_) { /* already gone */ }
            return;
        }
        try { Promise.resolve(api().closeSerialPort?.(record.portPath)).catch(() => {}); } catch (_) { /* already gone */ }
    };

    // The host has answered: show its meters. Nothing is waited for until its list is on
    // screen, so no event can arrive half-way through and be lost or applied out of order.
    P._hostEnter = async function(snapshot) {
        const entering = !this._hostActive();
        clearTimeout(this._hostRetryTimer);
        this._hostRetryTimer = null;
        this._hostWaitReason = null;
        // Read before the host's rate is applied (which, on the host computer, saves it).
        const saved = Number.parseInt(this.config?.globalSampleIntervalMs, 10);
        this._hostFollowing = true;
        this._hostDemo = snapshot.demo === true;
        this._hostApplyRate(snapshot.rateMs);
        this._hostSyncMeters(snapshot.meters, snapshot.history || {});
        this._hostSyncedAt = Date.now();
        if (entering) this.appendOutput?.(this.hostIsThisComputer ? 'This computer is reading the meters.' : 'The host computer is reading the meters; this browser is watching.');

        // The host computer's own window carries its saved refresh rate across restarts.
        if (entering && this.hostIsThisComputer && Number.isFinite(saved) && saved >= 10 && saved <= 2000 && saved !== snapshot.rateMs) {
            try { await api().metersSetRate(saved); } catch (_) { /* keeps the host's rate */ }
        }
        // ...and its demo mode setting.
        const wantDemo = this.config?.demoMode === true;
        if (entering && this.hostIsThisComputer && wantDemo !== this._hostDemo && typeof api().metersSetDemo === 'function') {
            try { await api().metersSetDemo(wantDemo); } catch (_) { /* stays as the host has it */ }
        }
    };

    // Nothing to follow: the host has not answered, or says it has stopped reading the
    // meters. Its cards are taken away and it is asked again until it answers.
    P._hostWait = function(reason) {
        // Only this Meter Host's own: the Meters of paired Meter Hosts have their own links.
        const gone = this._hostRecords().filter(r => !r.remoteHost && !this._hostHeldForUpdate(r));
        for (const record of gone) {
            if (record.connectionState === 'connected') this.stopMeterMonitoring?.(record.key, true);
            this._hostCloseRawPort(record);
            this.meterRegistry.delete(record.key);
        }
        this._hostFollowing = false;
        this._hostRateMs = undefined;
        if (gone.length) {
            this._hostFixActive();
            this.refreshMeterBoard?.();
        }
        this._hostSyncSetting();
        // Said once, not on every attempt.
        if (this._hostWaitReason !== reason) {
            this._hostWaitReason = reason;
            this.appendOutput?.(`${reason} Meters will appear when it answers; trying again every ${RETRY_MS / 1000} seconds.`);
        }
        if (this._hostRetryTimer) return;
        this._hostRetryTimer = setTimeout(() => {
            this._hostRetryTimer = null;
            this._hostFollow();
        }, RETRY_MS);
        this._hostRetryTimer.unref?.();
    };

    // Ask the host for its meters, and keep asking until it answers. Resolves with
    // whether this first attempt succeeded.
    P._hostFollow = async function() {
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('no answer')), ANSWER_TIMEOUT_MS);
        });
        try {
            return await Promise.race([this._hostSubscribe(), timeout]);
        } catch (error) {
            if (!this._hostActive()) this._hostWait(`Could not reach the host computer: ${error.message}.`);
            return this._hostActive();
        } finally {
            clearTimeout(timer);
        }
    };

    // options.resync: a check that this window still agrees with the host (no history wanted).
    P._hostSubscribe = async function(options = {}) {
        const asked = this._hostAsked = (this._hostAsked || 0) + 1;
        let res;
        for (let attempt = 0; attempt < 5; attempt += 1) {
            // The host may start or stop while the answer is on its way; an answer older
            // than that news is asked for again rather than believed.
            const news = this._hostNews || 0;
            res = await api().metersSubscribe({ historyMs: options.resync ? 1 : BACKFILL_MS });
            if ((this._hostNews || 0) === news) break;
        }
        // An answer that took so long that a later question was answered first is old news.
        if (asked < (this._hostAnswered || 0)) return this._hostActive();
        if (!res || !res.success) throw new Error(res?.error || 'it did not accept the request');
        this._hostAnswered = asked;
        if (res.enabled) await this._hostEnter(res);
        else this._hostWait('The host computer is not reading its meters.');
        this._hostSyncSetting();
        return this._hostActive();
    };

    P._hostOnEvent = function(event) {
        if (!event || typeof event !== 'object') return;
        if (event.type === 'enabled') {
            this._hostNews = (this._hostNews || 0) + 1;
            if (event.enabled) this._hostFollow();
            else this._hostWait('The host computer is not reading its meters.');
            return;
        }
        if (!this._hostActive()) return;
        switch (event.type) {
            case 'meters': this._hostSyncMeters(event.meters); break;
            case 'meter': this._hostApplyView(event.meter); break;
            case 'reading': this._hostOnReading(event.key, event.reading); break;
            case 'rate': this._hostApplyRate(event.rateMs); break;
            case 'demo':
                this._hostDemo = event.demo === true;
                this._hostSyncSetting();
                break;
            default: break;
        }
    };

    P._hostCheckFresh = function(now = Date.now()) {
        if (!this._hostActive() || this._hostResyncing) return false;
        const quietMs = Math.max(FRESH_CHECK_MS, (this._hostRateMs || 0) * 5);
        const quiet = this._hostRecords().some(r => !r.remoteHost && r.connectionState === 'connected'
            && now - (r._hostHeardAt || this._hostSyncedAt || now) > quietMs);
        if (!quiet && now - (this._hostSyncedAt || now) < RESYNC_MS) return false;
        this._hostResyncing = true;
        this._hostSubscribe({ resync: true })
            .catch(() => {})
            .finally(() => { this._hostResyncing = false; this._hostSyncedAt = Date.now(); });
        return true;
    };

    // Called once at startup.
    P.setupHostPolling = function() {
        const a = api();
        this.hostIsThisComputer = a.isHostWindow?.() === true;
        a.onMetersEvent?.(event => this._hostOnEvent(event));
        // Events can be lost (a browser that was out of reach for a while). A meter that
        // should be reading and has gone quiet, or a minute without a check, means ask again.
        if (!this._hostFreshTimer) {
            this._hostFreshTimer = setInterval(() => this._hostCheckFresh(), FRESH_CHECK_MS);
            this._hostFreshTimer.unref?.();
        }
        return this._hostFollow();
    };

    // The Settings dialog is drawn before the host has answered, so it is brought up to
    // date here whenever the answer changes.
    P._hostSyncSetting = function() {
        const demoBox = document.getElementById('general-demo-mode');
        if (demoBox) {
            const mine = this.hostIsThisComputer === true;
            demoBox.checked = this._hostActive() ? this._hostDemo === true : mine && this.config?.demoMode === true;
            demoBox.disabled = !mine;
        }
        const rate = document.getElementById('global-timing-ms');
        if (rate && document.activeElement !== rate) rate.value = String(this._getGlobalTimingMs());
    };

    // ─── What the rest of the interface calls ─────────────────────────────────

    P.sendApiCommand = async function(key, command, fields = {}) {
        const record = this.meterRegistry.get(key);
        if (!record || record.connectionState !== 'connected' || !record.state) throw new Error('Device is not connected');
        return this._hostHandleCommand(record, command, fields);
    };

    P._hostAsk = async function(key, run) {
        try {
            const res = await run();
            if (!res || res.success !== true) {
                this.setMeterStatus(key, res?.error || 'The host did not accept the request.', 'warning');
                return;
            }
            if (res.meter) this._hostApplyView(res.meter);
        } catch (error) {
            this.setMeterStatus(key, error.message, 'error');
        }
    };

    // Settings › General: the demo meters are the host's, for every viewer, and only its
    // own window switches them.
    P.setDemoMode = function(on) {
        const want = on === true;
        if (this.hostIsThisComputer !== true) {
            this.appendOutput?.('Demo mode is set on the host computer.');
            this._hostSyncSetting();
            return false;
        }
        if (!this.config) this.config = {};
        this.config.demoMode = want;
        this.saveConfig?.();
        if (!this._hostActive()) return true; // carried to the host when it answers
        Promise.resolve()
            .then(() => api().metersSetDemo(want))
            .then(res => {
                if (res && res.success) this.announce?.(want ? 'Demo mode on' : 'Demo mode off');
                else this.appendOutput?.(res?.error || 'Could not change demo mode.');
            })
            .catch(error => this.appendOutput?.(`Could not change demo mode: ${error.message}`));
        return true;
    };

    // The refresh rate is the host's, one for every meter and viewer.
    P._applyGlobalTimingMs = function(ms) {
        if (!Number.isFinite(ms) || ms < 10 || ms > 2000) return;
        Promise.resolve()
            .then(() => api().metersSetRate(ms))
            .then(res => {
                if (res && res.success) return;
                this.appendOutput?.(`Refresh rate not changed: ${res?.error || 'the host did not accept it'}`);
                this._hostShowRate();
            })
            .catch(error => {
                this.appendOutput?.(`Refresh rate not changed: ${error.message}`);
                this._hostShowRate();
            });
    };

    // The host's rate, or this window's saved one until the host has answered.
    P._getGlobalTimingMs = function() {
        if (Number.isFinite(this._hostRateMs)) return this._hostRateMs;
        const cfg = this.config || {};
        for (const candidate of [cfg.globalTimingMs, cfg.globalSampleIntervalMs]) {
            const ms = Number.parseInt(candidate, 10);
            if (Number.isFinite(ms) && ms >= 50 && ms <= 2000) return ms;
        }
        return 60;
    };
})();
