// Host polling: when the Meter Host polls its meters itself (lib/core/meter-service.js),
// this window stops talking to meters and watches the host instead.
//
// A meter the host polls is a record with `isHosted: true`. Like a demo meter it never
// touches a serial port: sendApiCommand answers reads from what the host last told us
// and turns writes into named requests to the host, so the cards, gauges, history,
// settings and accessibility code run unchanged. Readings arrive as events; nothing
// here runs a polling timer.
//
// hostPollingMode: 'pending' until the host has said who polls, then 'local' (this
// window polls, as before) or 'host'.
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
    const ANSWER_TIMEOUT_MS = 5000;      // how long start-up waits to hear who polls before polling itself
    const CARD_STATE = {
        connected: 'connected',
        available: 'available',
        connecting: 'available',
        'not-configured': 'not-configured',
        disconnected: 'disconnected',
        released: 'updating',
    };

    const api = () => window.electronAPI || {};
    // A demo meter's name reads as words on its card, as the window's own demo meters do.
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
            default: throw apiError('ERR_UNKNOWN_CMD', `${cmd} is not available while the host polls meters`);
        }
    };

    // Called by sendApiCommand for a hosted record.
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
        return this.hostPollingMode === 'host';
    };

    P._hostRecords = function() {
        return [...this.meterRegistry.values()].filter(r => r.isHosted);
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
            if (!record?.isHosted || record.connectionState !== 'connected') return;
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
        if (Number.isFinite(this._hostRateMs)) record.state.pollIntervalMs = this._hostRateMs;
        record.state.consecutiveFailures = 0;
        record.connectionState = 'connected';
        if (!this.activeMeterKey) this.activeMeterKey = key;
        this.isConnected = true;
        if (history) this._hostBackfill(record, history, view.maxPowerW || 0);

        this.appendOutput?.(`Connected to ${record.portPath}`);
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
        record.isHosted = true;
        record.isHostedDemo = view.demo === true;
        record.connectionState = 'available';
        return record;
    };

    // One meter as the host now describes it.
    P._hostApplyView = function(view, options = {}) {
        if (!view || typeof view.key !== 'string') return;
        const key = view.key;
        let record = this.meterRegistry.get(key);
        if (record && !record.isHosted) return; // not ours to change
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
        if (target === 'connected') {
            if (was !== 'connected') {
                this._hostConnected(record, view, options.history);
                return;
            }
            if (previous && previous.historyEpoch !== view.historyEpoch && record.state) record.state.history = [];
            if (factsKey(previous) !== factsKey(view)) this._hostRefreshFacts(key);
            return;
        }
        if (was === target) return;

        if (was === 'connected') {
            this.stopMeterMonitoring?.(key, true);
            this._hostCloseRawPort(record); // a raw-command port of this window's own goes with the connection
        }
        record.connectionState = target;
        if (target === 'disconnected') {
            record.hostReading = null;
            this.resetMeterReadings?.(key);
            this.appendOutput?.(`Disconnected from ${record.portPath}`);
            this.announce?.(`Disconnected from ${record.friendlyName || 'DWM V2'}`);
        } else if (target === 'not-configured') {
            this.appendOutput?.(`Device at ${record.portPath} did not respond to API probe — not configured for API.`);
            this.announce?.(`${record.friendlyName || 'DWM V2'} is not configured for the API`, { assertive: true });
        }
        this._hostFixActive();
        this.updateMeterCardUI?.(key);
    };

    // The board declines to redraw while one of its controls is in use or a card's
    // dialog is open. When this window polls for itself the next USB scan redraws anyway;
    // here nothing would, so a redraw that was declined is tried again until every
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

    // The whole list: add what is new, drop what is gone.
    P._hostSyncMeters = function(list, history = {}) {
        const views = (Array.isArray(list) ? list : []).filter(v => v && typeof v.key === 'string');
        const seen = new Set(views.map(v => v.key));
        let changed = false;

        for (const [key, record] of [...this.meterRegistry]) {
            if (!record.isHosted || seen.has(key)) continue;
            if (this._hostHeldForUpdate(record)) continue;
            if (record.connectionState === 'connected') this.stopMeterMonitoring?.(key, true);
            this._hostCloseRawPort(record);
            this.meterRegistry.delete(key);
            changed = true;
            this.appendOutput?.(`Meter removed: ${record.portPath}`);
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
        for (const view of views) this._hostApplyView(view, { history: history[view.key], deferBoard: true });
    };

    P._hostOnReading = function(key, reading) {
        const record = this.meterRegistry.get(key);
        if (!record?.isHosted || !reading) return;
        record.hostReading = reading;
        record._hostHeardAt = Date.now();
        if (record.connectionState !== 'connected' || !record.state?.monitorActive) return;
        this._hostRender(key);
    };

    P._hostRender = function(key) {
        return this.refreshPowerSnapshot(key, { quiet: true }).then(() => {
            const record = this.meterRegistry.get(key);
            if (!record?.state) return;
            record.state.consecutiveFailures = 0;
            record.state.lastSuccessfulPoll = Date.now();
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
            if (record.state) record.state.pollIntervalMs = ms;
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
        try { Promise.resolve(api().closeSerialPort?.(record.portPath)).catch(() => {}); } catch (_) { /* already gone */ }
    };

    // The host polls: let go of any meter this window had opened itself, then show the host's.
    // Nothing is waited for until the host's list is on screen, so no event from the host
    // can arrive half-way through and be lost or applied out of order.
    P._hostEnter = async function(snapshot) {
        const entering = this.hostPollingMode !== 'host';
        // Read before the host's rate is applied (which, on the host computer, saves it).
        const saved = Number.parseInt(this.config?.globalSampleIntervalMs, 10);
        this.hostPollingMode = 'host';
        for (const [key, record] of [...this.meterRegistry]) {
            if (record.isDemo || record.isHosted) continue;
            this.stopMeterMonitoring?.(key, true);
            if (record.connectionState === 'connected') this._hostCloseOwnPort(record.portPath);
            this.meterRegistry.delete(key);
        }
        // Demo meters belong to the host in this mode; this window's own are put away.
        this._demoStop?.();
        this._hostDemo = snapshot.demo === true;
        this._hostApplyRate(snapshot.rateMs);
        this._hostSyncMeters(snapshot.meters, snapshot.history || {});
        this._hostSyncedAt = Date.now();
        if (entering) this.appendOutput?.('Meters are polled by the host computer; this window is watching.');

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

    P._hostCloseOwnPort = function(portPath) {
        try { Promise.resolve(api().closeSerialPort?.(portPath)).catch(() => {}); } catch (_) { /* already closed */ }
    };

    // This window polls, as it always has.
    P._hostLeave = function() {
        const was = this.hostPollingMode;
        const hosted = this._hostRecords();
        for (const record of hosted) {
            if (record.connectionState === 'connected') this.stopMeterMonitoring?.(record.key, true);
            this._hostCloseRawPort(record);
            this.meterRegistry.delete(record.key);
        }
        this.hostPollingMode = 'local';
        this._hostRateMs = undefined;
        this._hostDemo = false;
        // Back to this window's own demo meters, if it had them on.
        if (this.config?.demoMode === true) this._demoStart?.();
        if (hosted.length) {
            this._hostFixActive();
            this.refreshMeterBoard?.();
        }
        this._hostSyncSetting();
        if (was === 'host') this.appendOutput?.('The host computer stopped polling; this window polls the meters itself.');
        if (was !== 'local') this.scanAndSyncMeters?.({ allowAutoConnect: true });
    };

    // options.resync: a check that this window still agrees with the host (no history wanted).
    P._hostSubscribe = async function(options = {}) {
        let res;
        for (let attempt = 0; attempt < 5; attempt += 1) {
            // The host may switch polling on or off while the answer is on its way; an
            // answer older than that news is asked for again rather than believed.
            const news = this._hostNews || 0;
            res = await api().metersSubscribe({ historyMs: options.resync ? 1 : BACKFILL_MS });
            if ((this._hostNews || 0) === news) break;
        }
        if (res && res.success && res.enabled) await this._hostEnter(res);
        else if (!options.resync || this._hostActive()) this._hostLeave();
        this._hostSyncSetting();
        return this._hostActive();
    };

    P._hostOnEvent = function(event) {
        if (!event || typeof event !== 'object') return;
        if (event.type === 'enabled') {
            this._hostNews = (this._hostNews || 0) + 1;
            if (event.enabled) this._hostSubscribe().catch(error => this.appendOutput?.(`Could not follow the host: ${error.message}`));
            else this._hostLeave();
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
        const quiet = this._hostRecords().some(r => r.connectionState === 'connected'
            && now - (r._hostHeardAt || this._hostSyncedAt || now) > quietMs);
        if (!quiet && now - (this._hostSyncedAt || now) < RESYNC_MS) return false;
        this._hostResyncing = true;
        this._hostSubscribe({ resync: true })
            .catch(() => {})
            .finally(() => { this._hostResyncing = false; this._hostSyncedAt = Date.now(); });
        return true;
    };

    // Called once at startup, before meter discovery starts.
    P.setupHostPolling = function() {
        const a = api();
        if (typeof a.metersSubscribe !== 'function') {
            this.hostPollingMode = 'local';
            return Promise.resolve(false);
        }
        this.hostPollingMode = 'pending';
        if (typeof a.onMetersEvent === 'function') a.onMetersEvent(event => this._hostOnEvent(event));

        // Only the host computer's own window can say who polls; a browser is told.
        const want = this.config?.hostPolling !== false; // on unless it was switched off
        const decide = typeof a.metersSetEnabled === 'function'
            ? Promise.resolve().then(() => a.metersSetEnabled(want)).catch(() => null)
            : Promise.resolve(null);
        // Discovery waits for this answer, so it must not be able to wait for ever.
        let timer = null;
        const timeout = new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('no answer')), ANSWER_TIMEOUT_MS);
        });
        const answer = decide.then(res => {
            this.hostIsThisComputer = Boolean(res && res.success);
            return this._hostSubscribe();
        });
        // Events can be lost (a browser that was out of reach for a while). A meter that
        // should be reading and has gone quiet, or a minute without a check, means ask again.
        if (!this._hostFreshTimer) {
            this._hostFreshTimer = setInterval(() => this._hostCheckFresh(), FRESH_CHECK_MS);
            this._hostFreshTimer.unref?.();
        }
        this._hostReady = Promise.race([answer, timeout])
            .finally(() => clearTimeout(timer))
            .catch(error => {
                this.appendOutput?.(`Could not ask the host who polls the meters: ${error.message}`);
                this._hostLeave();
                return false;
            });
        return this._hostReady;
    };

    // The Settings switch (host computer only).
    P.setHostPolling = async function(on) {
        const want = on === true;
        if (!this.config) this.config = {};
        const a = api();
        if (typeof a.metersSetEnabled !== 'function') return false;
        // Changing who polls rebuilds every card, which would lose a running update's progress.
        const updating = this.isUploading === true || [...this.meterRegistry.values()].some(r => this._fwIsRunning?.(r));
        if (updating) {
            this.appendOutput?.('A firmware update is running. Change who polls the meters when it has finished.');
            this._hostSyncSetting();
            return false;
        }
        const res = await a.metersSetEnabled(want);
        if (!res || !res.success) {
            this.appendOutput?.(res?.error || 'Could not change who polls the meters.');
            return false;
        }
        this.config.hostPolling = want;
        this.saveConfig?.();
        this.announce?.(want ? 'This computer now polls the meters' : 'This window now polls the meters');
        return true;
    };

    // The Settings dialog is drawn before the host has answered, so its switch is
    // brought up to date here whenever the answer changes.
    P._hostSettingHelp = function() {
        if (this.hostIsThisComputer === true) {
            return 'This computer reads each meter once and every window or browser watches, so more viewers do not add traffic to a meter. Switch it off to have each window poll the meters itself, as before.';
        }
        return `Set on the host computer. It is ${this._hostActive() ? 'on' : 'off'}.`;
    };

    P._hostSyncSetting = function() {
        const box = document.getElementById('control-host-polling');
        if (box) {
            box.checked = this._hostActive();
            box.disabled = this.hostIsThisComputer !== true;
        }
        // Demo mode: the host's in this mode (only its own window changes it), this window's own otherwise.
        const demoBox = document.getElementById('general-demo-mode');
        if (demoBox) {
            demoBox.checked = this._hostActive() ? this._hostDemo === true : this.config?.demoMode === true;
            demoBox.disabled = this._hostActive() && this.hostIsThisComputer !== true;
        }
        const help = document.getElementById('control-host-polling-help');
        if (help) help.textContent = this._hostSettingHelp();
        const rate = document.getElementById('global-timing-ms');
        if (rate && document.activeElement !== rate) rate.value = String(this._getGlobalTimingMs());
    };

    // ─── Wrap the entry points that would otherwise reach for a serial port ───

    const origSend = P.sendApiCommand;
    P.sendApiCommand = async function(key, command, fields = {}, options = {}) {
        const record = this.meterRegistry.get(key);
        if (!record?.isHosted) return origSend.call(this, key, command, fields, options);
        if (record.connectionState !== 'connected' || !record.state) throw new Error('Device is not connected');
        return this._hostHandleCommand(record, command, fields);
    };

    const origScan = P.scanAndSyncMeters;
    P.scanAndSyncMeters = async function(options) {
        if (this.hostPollingMode === 'pending' || this.hostPollingMode === 'host') return undefined;
        return origScan.call(this, options);
    };

    const origStart = P.startMeterMonitoring;
    P.startMeterMonitoring = async function(key) {
        const record = this.meterRegistry.get(key);
        if (!record?.isHosted) return origStart.call(this, key);
        if (!record.state || record.state.monitorActive || record.connectionState !== 'connected') return undefined;
        record.state.monitorActive = true;
        this.updateMeterCardUI(key);
        if (record.hostReading) this._hostRender(key);
        return undefined;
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

    const origConnect = P.connectMeter;
    P.connectMeter = async function(key, options) {
        const record = this.meterRegistry.get(key);
        if (!record?.isHosted) {
            const result = await origConnect.call(this, key, options);
            // The host took over the polling while this connect was under way: the port it
            // opened is not wanted any more.
            if (record && !record.isDemo && this._hostActive() && this.meterRegistry.get(key) !== record) {
                this._hostCloseOwnPort(record.portPath);
            }
            return result;
        }
        if (options?.autoConnect) return undefined; // the host connects by itself
        return this._hostAsk(key, () => api().meterConnect(key));
    };

    const origDisconnect = P.disconnectMeter;
    P.disconnectMeter = async function(key) {
        if (!this.meterRegistry.get(key)?.isHosted) return origDisconnect.call(this, key);
        return this._hostAsk(key, () => api().meterDisconnect(key));
    };

    const origWatchdog = P._triggerMeterWatchdogReconnect;
    P._triggerMeterWatchdogReconnect = async function(key) {
        const record = this.meterRegistry.get(key);
        if (record?.isHosted) {
            if (record.state) record.state.consecutiveFailures = 0;
            return undefined; // the host reconnects
        }
        return origWatchdog.call(this, key);
    };

    // A raw command still goes to the port as typed (and, from a browser, still needs
    // the "send raw commands" switch): this window opens the port alongside the host.
    const origRaw = P.sendRawMeterCommand;
    P.sendRawMeterCommand = async function(key) {
        const record = this.meterRegistry.get(key);
        if (record?.isHostedDemo) {
            this.setMeterStatus(key, 'Raw commands are not available on the host\'s demo meters.', 'warning');
            return undefined;
        }
        if (record?.isHosted && record.connectionState === 'connected' && !record._hostRawOpen) {
            const opened = await api().openSerialPort(record.portPath, 115200);
            if (!opened || !opened.success) {
                this.setMeterStatus(key, `Raw send failed: ${opened?.error || 'could not open the port'}`, 'error');
                return undefined;
            }
            record._hostRawOpen = true;
        }
        return origRaw.call(this, key);
    };

    // Demo mode: while the host polls, the demo meters are the host's, for every viewer.
    const origSetupDemo = P.setupDemoMode;
    P.setupDemoMode = function() {
        if (this.hostPollingMode === 'pending' || this.hostPollingMode === 'host') return undefined; // decided once the host has answered
        return origSetupDemo.call(this);
    };

    const origSetDemo = P.setDemoMode;
    P.setDemoMode = function(on) {
        if (!this._hostActive()) return origSetDemo.call(this, on);
        const want = on === true;
        if (this.hostIsThisComputer !== true || typeof api().metersSetDemo !== 'function') {
            this.appendOutput?.('Demo mode is set on the host computer while it polls the meters.');
            this._hostSyncSetting();
            return false;
        }
        if (!this.config) this.config = {};
        this.config.demoMode = want;
        this.saveConfig?.();
        Promise.resolve()
            .then(() => api().metersSetDemo(want))
            .then(res => {
                if (res && res.success) this.announce?.(want ? 'Demo mode on' : 'Demo mode off');
                else this.appendOutput?.(res?.error || 'Could not change demo mode.');
            })
            .catch(error => this.appendOutput?.(`Could not change demo mode: ${error.message}`));
        return true;
    };

    // Firmware update from a card: the steps stay here (download, wait for the update-mode
    // device, upload, wait for the meter to return); only the first one differs, because
    // the host holds the port. A refusal stops the update instead of being waited out.
    const origEnterDfu = P._fwEnterDfu;
    P._fwEnterDfu = async function(key) {
        const record = this.meterRegistry.get(key);
        if (!record?.isHosted) return origEnterDfu.call(this, key);
        if (typeof api().meterEnterDfu !== 'function') throw new Error('This host cannot start a firmware update from here.');
        const res = await api().meterEnterDfu(key);
        if (!res || !res.success) throw new Error(res?.error || 'The host could not put the meter into update mode.');
        if (record.state?.fwUpdate) record.state.fwUpdate.dfuSent = true;
        record.connectionState = 'updating';
        this._hostFixActive();
        this.updateMeterCardUI?.(key);
        return undefined;
    };

    // "Enter DFU mode" by hand (for the Firmware tab). The window's own versions send the
    // command without waiting and then close the port themselves; here the host does
    // both, so its answer is waited for and a refusal is shown.
    const hostedDfuByHand = (orig, toFirmwareTab) => async function(key) {
        const record = this.meterRegistry.get(key);
        if (!record?.isHosted) return orig.call(this, key);
        const next = toFirmwareTab ? 'You will then be taken to the Firmware Upload tab.' : 'Switch to the Firmware tab to upload.';
        if (!window.confirm(`Enter DFU mode on ${record.friendlyName || record.portPath}?\n\nThe device will reboot into firmware update mode. ${next}`)) return undefined;
        const statusEl = document.getElementById(`meter-${this.meterSafeId(key)}-sys-status`);
        // So the Firmware tab can tell when this meter is back after the upload.
        this._dfuMeterIdentity = { key, serialNumber: record.serialNumber || null };
        try {
            await this.sendApiCommand(key, 'sys.dfu');
            if (statusEl) statusEl.textContent = 'DFU command sent — device is rebooting into update mode.';
            this.setMeterStatus(key, toFirmwareTab ? 'sys.dfu sent. Switching to Firmware tab…' : 'sys.dfu sent. Switch to the Firmware tab.', 'warning');
            if (toFirmwareTab) document.querySelector('[data-tab="firmware"]')?.click();
        } catch (error) {
            this._dfuMeterIdentity = null;
            if (statusEl) statusEl.textContent = `DFU failed: ${error.message}`;
            this.setMeterStatus(key, `DFU failed: ${error.message}`, 'error');
        }
        return undefined;
    };
    P.systemDfu = hostedDfuByHand(P.systemDfu, false);
    P.enterDfuForUpdate = hostedDfuByHand(P.enterDfuForUpdate, true);

    // After an upload: which card is the meter that was flashed? The window's own way
    // scans USB and connects; here the host does that, so this only watches the cards.
    const origWaitReturn = P._fwWaitForMeterReturn;
    P._fwWaitForMeterReturn = function(identity, ...rest) {
        this._hostUpdateWaitFrom = Date.now();
        return origWaitReturn.call(this, identity, ...rest);
    };

    const origFindReturned = P._fwFindReturnedMeter;
    P._fwFindReturnedMeter = async function(identity = {}) {
        if (!this._hostActive()) return origFindReturned.call(this, identity);
        const same = (a, b) => Boolean(a && b) && String(a).toLowerCase() === String(b).toLowerCase();
        const live = this._hostRecords().filter(r => r.connectionState === 'connected' && !r.isHostedDemo);
        const known = live.find(r => (identity.key && r.key === identity.key) || same(identity.serialNumber, r.serialNumber));
        if (known) return known;
        // Not recognisable (no identity, or a new key on Linux): the meter that connected
        // since the wait began, unless it is plainly a different one.
        const since = this._hostUpdateWaitFrom || Infinity;
        return live.find(r => (r._hostConnectedAt || 0) >= since
            && !(identity.serialNumber && r.serialNumber && !same(identity.serialNumber, r.serialNumber))) || null;
    };

    const origTiming = P._applyGlobalTimingMs;
    P._applyGlobalTimingMs = function(ms, options = {}) {
        if (!this._hostActive()) return origTiming.call(this, ms, options);
        if (!Number.isFinite(ms) || ms < 10 || ms > 2000) return undefined;
        if (options.persist === false) return undefined; // start-up replay of this window's own setting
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
        return undefined;
    };

    const origGetTiming = P._getGlobalTimingMs;
    P._getGlobalTimingMs = function() {
        if (this._hostActive() && Number.isFinite(this._hostRateMs)) return this._hostRateMs;
        return origGetTiming.call(this);
    };
})();
