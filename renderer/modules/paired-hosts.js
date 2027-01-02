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
    const NEW_SITE = '+new';
    const MAX_SITE_CARDS = 32;  // comparisons drawn from Sites, however many the Sites list
    // The cards that compare two Meters, and where each keeps what a Site's item says: a
    // card of each kind is a token "<kind>:<id>" on the board and an entry in config[list].
    const COMPARISONS = [
        { kind: 'swr', list: 'swrCards', first: 'fwdKey', second: 'refKey', defaults: { fwdMetric: 'avg', refMetric: 'avg' }, remove: 'removeSwrCard' },
        { kind: 'gain', list: 'gainCards', first: 'inKey', second: 'outKey', defaults: { metric: 'avg' }, remove: 'removeGainCard' },
    ];
    const isComparison = (token) => COMPARISONS.some(({ kind }) => token.startsWith(`${kind}:`));
    const REMEMBERED_GONE = 32; // places kept for a paired Meter Host's Meters that are away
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
        // Its firmware switch decides whether its Meters' cards offer an update.
        const allowed = (h) => Boolean(h && h.permissions && h.permissions.firmware);
        if (before && allowed(before) !== allowed(host)) {
            // The board keeps a card it has drawn: take these away so they are drawn again,
            // with or without the update button.
            for (const record of this._pairedRecords(host.id)) {
                if (this._fwIsRunning?.(record)) continue;
                try { document.getElementById(`meter-card-${this.meterSafeId(record.key)}`)?.remove(); } catch (_) { /* nothing drawn */ }
            }
        }
        if (!before || before.name !== host.name || before.state !== host.state || before.error !== host.error || allowed(before) !== allowed(host)) this._hostDrawBoard();
        if (!before || before.state !== host.state) {
            this.appendOutput?.(`Meter Host ${host.name}: ${host.state === 'connected' ? 'connected' : (host.error || STATE_TEXT[host.state] || host.state)}`);
        }
        this._pairedRenderList();
    };

    // Whether a Meter Host has one of its Remote-control switches on, as it last said. Only
    // for what to offer: that Meter Host decides each request itself.
    P._pairedHostAllows = function(id, name) {
        const host = this.pairedHosts?.get(id);
        return Boolean(host && host.permissions && host.permissions[name] === true);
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
        let gone = false;
        for (const id of [...this.pairedHosts.keys()]) {
            if (wanted.has(id)) continue;
            this.pairedHosts.delete(id);
            // Forgotten: nothing of it stays, not even a card held for an update it was doing.
            for (const record of this._pairedRecords(id)) if (record.state?.fwUpdate) record.state.fwUpdate = { stage: 'idle' };
            if (this._fwRemoteProgress?.host === id) this._fwRemoteProgress = null;
            this._hostSyncMeters([], {}, id);
            this._pairedPruneOrder(id, 0); // forgotten: nothing of it is remembered
            gone = true;
        }
        for (const host of res.hosts) {
            const { meters, history, ...view } = host;
            this._pairedApplyHost(view);
            if (view.state === 'connected') this._pairedSyncMeters(view.id, meters, history);
        }
        if (gone) this._hostDrawBoard(); // its heading goes too
        await this._pairedLoadSites();
        return true;
    };

    // The saved order of cards remembers every Meter it has held, so that one which comes
    // back keeps its place. For another Meter Host's Meters that memory is kept short,
    // and is dropped with the Meter Host: what another computer says must not be able to
    // fill this one's settings.
    P._pairedPruneOrder = function(id, keep = REMEMBERED_GONE) {
        const config = this.config || {};
        const prefix = `host:${id}|`;
        let changed = false;
        const prune = (list, lead) => {
            if (!Array.isArray(list)) return list;
            const gone = list.filter(entry => typeof entry === 'string' && entry.startsWith(lead + prefix) && !this.meterRegistry.has(entry.slice(lead.length)));
            if (gone.length <= keep) return list;
            const drop = new Set(gone.slice(0, gone.length - keep));
            changed = true;
            return list.filter(entry => !drop.has(entry));
        };
        config.meterCardOrder = prune(config.meterCardOrder, '');
        config.boardCardOrder = prune(config.boardCardOrder, 'meter:');
        if (config.meterCards && typeof config.meterCards === 'object') {
            const live = new Set([...(config.meterCardOrder || [])]);
            for (const key of Object.keys(config.meterCards)) {
                if (key.startsWith(prefix) && !live.has(key) && !this.meterRegistry.has(key)) { delete config.meterCards[key]; changed = true; }
            }
        }
        if (changed) this.saveConfig?.();
    };

    P._pairedSyncMeters = function(id, meters, history) {
        for (const record of this._pairedRecords(id)) record.hostLinkDown = null;
        this._hostSyncMeters(meters, history || {}, id);
        this._pairedPruneOrder(id);
        this._pairedRenderList(); // its count of meters
    };

    P._pairedOnEvent = function(event) {
        if (!event || typeof event !== 'object' || !this.pairedHosts) return;
        if (event.type === 'hosts') { this._pairedSubscribe(); return; }
        // A Site changed somewhere else: on a phone, or on another computer.
        // Nothing is redrawn for news that changes nothing: a redraw empties what is being typed.
        if (event.type === 'sites') {
            const self = event.self && typeof event.self.id === 'string' ? event.self : null;
            if (Array.isArray(event.sites) && JSON.stringify([event.sites, self]) !== JSON.stringify([this._sites, this._selfHost])) this._pairedTakeSites(event);
            return;
        }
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
            // A meter's answer to a raw command typed on its card.
            case 'raw': {
                const record = this.meterRegistry.get(event.key);
                if (record && record.remoteHost === id && record._hostRawOpen) this._controlSerialChunk?.(record, event.data);
                break;
            }
            case 'fw-progress': {
                const watching = this._fwRemoteProgress;
                if (watching && watching.host === id && typeof event.line === 'string') watching.onLine(event.line);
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
        this._sectionBind();
        return this._pairedSubscribe();
    };

    // ─── Settings › Network: Other Meter Hosts ────────────────────────────────

    P._renderPairedHosts = function() {
        if (!this._pairedAvailable()) return '';
        return `<div class="settings-group" id="paired-hosts">
                        <div class="settings-row settings-row-center">
                            <div class="settings-group-title settings-row-grow">Other Meter Hosts</div>
                            <button type="button" class="btn btn-secondary btn-small" id="paired-host-open-add">Add a Meter Host</button>
                        </div>
                        <p class="settings-help" id="paired-hosts-help">Computers whose meters show on this window's Control tab. What this computer may change there is set on that computer.</p>
                        <ul class="paired-hosts-list" id="paired-hosts-list" aria-label="Paired Meter Hosts"></ul>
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

    // The choice of Site for one Meter Host: none, one that exists, or a new one.
    P._pairedSiteChoice = function(hostId, hostName) {
        const esc = (value) => this.escapeHtml(value);
        const sites = this._sites || [];
        const current = sites.find(site => site.hosts.some(h => h.k === hostId));
        const naming = this._pairedNamingSiteFor === hostId;
        const options = [`<option value=""${current || naming ? '' : ' selected'}>No site</option>`]
            .concat(sites.map(site => `<option value="${esc(site.id)}"${!naming && current && current.id === site.id ? ' selected' : ''}>${esc(site.name)}</option>`))
            .concat(`<option value="${NEW_SITE}"${naming ? ' selected' : ''}>New site…</option>`);
        return `<div class="network-inline paired-host-site">
                                <label>Site <select class="form-select form-select-sm" data-paired-site aria-label="Site for ${esc(hostName)}">${options.join('')}</select></label>${naming ? `
                                <input type="text" class="sv-props-input" data-paired-site-name maxlength="48" placeholder="Name of the new site" aria-label="Name of the new site for ${esc(hostName)}">
                                <button type="button" class="btn btn-secondary btn-small" data-paired-action="new-site">Create</button>` : ''}
                            </div>`;
    };

    P._pairedRenderList = function() {
        const list = document.getElementById('paired-hosts-list');
        if (!list) return;
        const esc = (value) => this.escapeHtml(value);
        const saved = this._pairedSaved || [];
        const self = this._selfHost;
        const own = self ? `<li class="paired-host paired-host-self" data-paired-host="${esc(self.id)}">
                            <div class="paired-host-line">
                                <span class="paired-host-name">This computer</span>
                                <span class="paired-host-state">A Meter Host named ${esc(self.name)}</span>
                            </div>${this._pairedSiteChoice(self.id, 'this computer')}
                        </li>` : '';
        const sites = (this._sites || []).map(site => `<li class="paired-host paired-site" data-paired-site-id="${esc(site.id)}">
                            <div class="network-inline">
                                <label>Site name <input type="text" class="sv-props-input" data-paired-site-rename maxlength="48" value="${esc(site.name)}"></label>
                                <button type="button" class="btn btn-secondary btn-small" data-paired-action="rename-site" aria-label="Rename the site ${esc(site.name)}">Rename</button>
                                <button type="button" class="btn btn-secondary btn-small" data-paired-action="remove-site" aria-label="Remove the site ${esc(site.name)}">Remove</button>
                            </div>
                        </li>`).join('');
        // Meter Hosts a Site names that this computer is not paired with. They came with
        // the Site, from another device, so nothing here asks for their password: pairing
        // is done with the pairing code the Meter Host itself shows.
        const known = new Set(saved.map(host => host.id));
        const named = [];
        for (const site of this._sites || []) {
            for (const host of site.hosts) {
                if (known.has(host.k) || (self && self.id === host.k)) continue;
                known.add(host.k);
                named.push(`<li class="paired-host paired-host-named" data-paired-host="${esc(host.k)}">
                            <div class="paired-host-line">
                                <span class="paired-host-name">${esc(host.n)}</span>
                                <span class="paired-host-state">Not paired on this computer</span>
                            </div>
                            <p class="paired-host-note">The site ${esc(site.name)} names this Meter Host (${esc(host.a.join(', '))}). To see its meters, pair it above with the pairing code it shows under Settings › Network.</p>${this._pairedSiteChoice(host.k, host.n)}
                        </li>`);
            }
        }
        list.innerHTML = own + (saved.length ? saved.map((host) => {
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
                            </div>` : ''}${this._pairedSiteChoice(host.id, host.name)}
                        </li>`;
        }).join('') : '<li class="paired-host-none">None yet.</li>') + named.join('') + sites;
    };

    // The Sites, and whether this computer is itself set to be a Meter Host.
    P._pairedLoadSites = async function() {
        if (typeof api().pairedHostsSites !== 'function') return;
        let res;
        try { res = await api().pairedHostsSites(); } catch (_) { return; }
        this._pairedTakeSites(res);
    };

    P._pairedTakeSites = function(res) {
        if (!res || !Array.isArray(res.sites)) return;
        const before = JSON.stringify([this._sites, this._selfHost]);
        this._sites = res.sites;
        this._selfHost = res.self && typeof res.self.id === 'string' ? res.self : null;
        this._siteItemsApply();
        if (before !== JSON.stringify([this._sites, this._selfHost])) this._hostDrawBoard();
        this._pairedRenderList();
    };

    P._pairedSetSite = async function(hostId, site) {
        let res;
        try { res = await api().pairedHostSetSite(hostId, site); } catch (error) { res = { success: false, error: error.message }; }
        this._pairedNamingSiteFor = null;
        this._pairedSay(res && res.success ? '' : this._pairedFailureText(res));
        this._pairedTakeSites(res);
        this._pairedRenderList();
    };

    P._pairedListChange = function(event) {
        const select = event.target?.closest?.('[data-paired-site]');
        const row = select?.closest?.('[data-paired-host]');
        if (!select || !row) return;
        const hostId = row.getAttribute('data-paired-host');
        if (select.value === NEW_SITE) {
            this._pairedNamingSiteFor = hostId;
            this._pairedRenderList();
            return;
        }
        this._pairedSetSite(hostId, select.value ? { id: select.value } : null);
    };

    // ─── The Control tab, grouped by Site and Meter Host ──────────────────────

    // The headings of the board, in order, or null when there is nothing to group: no
    // paired Meter Host and no Site, which is the board as it always was.
    P._boardSections = function() {
        const paired = this.pairedHosts ? [...this.pairedHosts.values()] : [];
        const sites = this._sites || [];
        if (!paired.length && !sites.length) return null;
        const self = this._selfHost || null;
        const records = [...this.meterRegistry.values()];
        const count = (hostId) => {
            const n = records.filter(r => (r.remoteHost || null) === hostId).length;
            return `${n} ${n === 1 ? 'meter' : 'meters'}`;
        };
        const section = (keyPin) => {
            if (self && keyPin === self.id) return { id: 'host:self', kind: 'host', host: null, title: 'This computer', remote: false, detail: count(null), menu: true };
            const link = this.pairedHosts?.get(keyPin);
            // A Meter Host a Site names that this computer is not paired with is not on
            // the board: nothing can be done with it here. It is listed in Settings ›
            // Network › Other Meter Hosts, which is where it is paired.
            if (!link) return null;
            const state = link.state === 'connected' ? count(keyPin) : (link.error || STATE_TEXT[link.state] || link.state);
            // What puts it right is offered beside its name, and only while something is wrong.
            const fix = link.state === 'needs-password' ? { action: 'password', label: 'Type password' }
                : (link.state === 'unreachable' || link.state === 'wrong-key' || link.state === 'too-old') ? { action: 'retry', label: 'Try again' }
                : null;
            return { id: `host:${keyPin}`, kind: 'host', host: keyPin, title: link.name, remote: true, detail: state, menu: true, ...(fix ? { fix } : {}) };
        };
        const out = [];
        const placed = new Set();
        for (const site of sites) {
            const members = site.hosts.map(h => section(h.k)).filter(Boolean);
            if (!members.length) continue;
            out.push({ id: `site:${site.id}`, kind: 'site', title: site.name, menu: true });
            for (const member of members) { out.push(member); placed.add(member.id); }
        }
        const rest = [];
        if (!placed.has('host:self')) {
            // This computer is a Meter Host when it is set to be one, with or without meters.
            if (self) rest.push(section(self.id));
            else if (records.some(r => !r.remoteHost)) rest.push({ id: 'host:self', kind: 'host', host: null, title: 'This computer', remote: false, detail: count(null) });
        }
        for (const link of paired) if (!placed.has(`host:${link.id}`)) rest.push(section(link.id));
        // Only Sites of Meter Hosts that are not paired here: the board as it always was.
        if (!out.length && !paired.length) return null;
        if (rest.length && out.length) out.push({ id: 'site:none', kind: 'site', title: 'Not in a site' });
        const all = out.concat(rest);
        // One Site and nothing outside it: its name over the whole board says nothing,
        // so the Meter Hosts are shown without it.
        const siteHeadings = all.filter(s => s.kind === 'site');
        if (siteHeadings.length === 1) return all.filter(s => s.kind !== 'site');
        // One site at a time (Settings › Meters and board): a row of the Sites to pick
        // from, and only the chosen one's Meter Hosts under it.
        if (this.config && this.config.boardSites === 'one' && siteHeadings.length > 1) {
            const chosen = siteHeadings.find(s => s.id === this.config.boardSite) || siteHeadings[0];
            const from = all.indexOf(chosen) + 1;
            const next = all.findIndex((s, index) => index >= from && s.kind === 'site');
            const hosts = all.slice(from, next === -1 ? all.length : next);
            const one = [{
                id: 'switch', kind: 'switch', site: chosen.id, title: chosen.title, menu: Boolean(chosen.menu),
                choices: siteHeadings.map(s => ({ id: s.id, title: s.title, current: s === chosen })),
            }].concat(hosts);
            one.only = chosen.id;
            return one;
        }
        return all;
    };

    P._boardShowSite = function(id) {
        if (!this.config || this.config.boardSite === id) return;
        this.config.boardSite = id;
        this.saveConfig?.();
        this._hostDrawBoard();
        this._repaintAllCanvases?.(); // cards that were out of sight have no size yet
    };

    // ─── Comparisons kept in a Site ─────────────────────────────────────────────
    //
    // An SWR or Gain card whose first Meter (forward, or input) belongs to a Meter Host
    // that is in a Site is kept in that Site as an item (docs/phone-api.md "Sites"), so it
    // is there on every device the Site is shared with. What a person chose for their own
    // eyes (metric, view, history range) stays in this window's settings. A card of Meters
    // that no Site can name (this computer's, while it is not a Meter Host) stays a local
    // card.

    // A Meter as a Site names it: its Meter Host's key and its key there.
    P._siteRefFor = function(key) {
        const record = typeof key === 'string' ? this.meterRegistry.get(key) : null;
        if (!record) return null;
        if (record.remoteHost) {
            const prefix = `host:${record.remoteHost}|`;
            return key.startsWith(prefix) ? { k: record.remoteHost, m: key.slice(prefix.length) } : null;
        }
        return this._selfHost ? { k: this._selfHost.id, m: key } : null;
    };

    // And back: the key this window knows that Meter by.
    P._siteKeyFor = function(ref) {
        return this._selfHost && ref.k === this._selfHost.id ? ref.m : `host:${ref.k}|${ref.m}`;
    };

    // After the user chose a card's Meters: keep it in the Site, move it, or take it out.
    P._siteItemSave = async function(cfg, kind = 'swr') {
        const type = COMPARISONS.find(entry => entry.kind === kind);
        if (!cfg || !type || typeof api().pairedHostsSetSiteItem !== 'function' || !Array.isArray(this._sites)) return;
        const first = this._siteRefFor(cfg[type.first]);
        const second = this._siteRefFor(cfg[type.second]);
        const site = first && second ? this._sites.find(entry => entry.hosts.some(host => host.k === first.k)) : null;
        const before = cfg.item || null;
        let res = null;
        try {
            if (before && (!site || site.id !== before.site)) {
                delete cfg.item;
                res = await api().pairedHostsRemoveSiteItem(before.site, before.id);
            }
            if (site) {
                const keep = before && before.site === site.id ? before.id : undefined;
                res = await api().pairedHostsSetSiteItem(site.id, { id: keep, kind, first, second });
                if (res && res.success && typeof res.item === 'string') cfg.item = { site: site.id, id: res.item };
                else if (res && !res.success) this.appendOutput?.(`This comparison is not kept in the site ${site.name}: ${res.error || 'it could not be saved'}`);
            }
        } catch (_) { res = null; }
        this.saveConfig?.();
        if (res) this._pairedTakeSites(res);
        this._boardRedrawWhenFree(); // it is drawn in its Site now, or no longer
    };

    // The board is not redrawn while one of its lists is being used, which is just when a
    // card's Meters are chosen: try again until it was.
    P._boardRedrawWhenFree = function(tries = 20) {
        clearTimeout(this._boardFreeTimer);
        this.refreshMeterBoard?.();
        if (tries <= 0 || Date.now() >= (Number(this._boardInteractionLockUntil) || 0)) return;
        this._boardFreeTimer = setTimeout(() => this._boardRedrawWhenFree(tries - 1), 500);
        this._boardFreeTimer.unref?.();
    };

    // The user removed a card that a Site keeps: it leaves the Site, for everyone.
    P._siteItemForget = async function(cfg) {
        if (!cfg || !cfg.item || typeof api().pairedHostsRemoveSiteItem !== 'function') return;
        let res = null;
        try { res = await api().pairedHostsRemoveSiteItem(cfg.item.site, cfg.item.id); } catch (_) { res = null; }
        if (res) this._pairedTakeSites(res);
    };

    // Brings the cards in step with what the Sites keep: a card for each comparison a
    // Site has, its Meters as the Site says, and none for one that was removed elsewhere.
    // A card this window made for a comparison a Site keeps, not one the user added here.
    const madeFromSite = (kind, cfg) => typeof cfg.id === 'string' && cfg.id.startsWith(`${kind}-site-`);

    P._siteItemsApply = function() {
        if (!Array.isArray(this._sites) || !this.config) return;
        for (const { list } of COMPARISONS) if (!Array.isArray(this.config[list])) this.config[list] = [];
        const seen = new Set(); // "<kind>:<item id>"
        const reachable = (keyPin) => Boolean((this._selfHost && this._selfHost.id === keyPin) || this.pairedHosts?.has(keyPin));
        let changed = false;
        // One limit for all kinds together: a Site cannot fill the board with either.
        let fromSites = COMPARISONS.reduce((n, { kind, list }) => n + this.config[list].filter(cfg => cfg.item || madeFromSite(kind, cfg)).length, 0);
        for (const site of this._sites) {
            for (const item of site.items || []) {
                const type = COMPARISONS.find(entry => entry.kind === item.kind);
                if (!type || !item.second) continue; // a kind this window does not draw is left alone
                seen.add(`${type.kind}:${item.id}`);
                const cards = this.config[type.list];
                const firstKey = this._siteKeyFor(item.first);
                const secondKey = this._siteKeyFor(item.second);
                const cfg = cards.find(entry => entry.item && entry.item.id === item.id);
                if (!cfg) {
                    // No card for Meters of a Meter Host that is not paired here: it would
                    // have nothing to show. It is made once that Meter Host is paired (the
                    // window reads the Sites again whenever its list of Meter Hosts changes).
                    if (!reachable(item.first.k) || !reachable(item.second.k)) continue;
                    if (fromSites >= MAX_SITE_CARDS) continue;
                    fromSites += 1;
                    const id = `${type.kind}-site-${item.id}`;
                    cards.push({ id, [type.first]: firstKey, [type.second]: secondKey, ...type.defaults, item: { site: site.id, id: item.id } });
                    if (!Array.isArray(this.config.boardCardOrder)) this.config.boardCardOrder = [];
                    if (!this.config.boardCardOrder.includes(`${type.kind}:${id}`)) this.config.boardCardOrder.push(`${type.kind}:${id}`);
                    changed = true;
                } else if (cfg[type.first] !== firstKey || cfg[type.second] !== secondKey || cfg.item.site !== site.id) {
                    cfg[type.first] = firstKey;
                    cfg[type.second] = secondKey;
                    cfg.item.site = site.id;
                    // An SWR card's record repeats its Meters; a Gain card reads them from cfg.
                    const rec = type.kind === 'swr' ? this._getSwrRegistry?.().get(cfg.id) : null;
                    if (rec) { rec.fwdKey = firstKey; rec.refKey = secondKey; }
                    changed = true;
                }
            }
        }
        for (const type of COMPARISONS) {
            for (const cfg of [...this.config[type.list]]) {
                if (!cfg.item || seen.has(`${type.kind}:${cfg.item.id}`)) continue;
                // Its Site still has the first Meter's Meter Host: the comparison was removed
                // there, so the card goes too. Otherwise the Site or the Meter Host's place in
                // it is gone, and the card stays as this window's own.
                // A card a Site made here goes with it whatever else: it was never this
                // window's own, so no Site can leave cards behind by coming and going.
                const ref = this._siteRefFor(cfg[type.first]);
                const site = this._sites.find(entry => entry.id === cfg.item.site);
                if (madeFromSite(type.kind, cfg) || (site && ref && site.hosts.some(host => host.k === ref.k))) this[type.remove](cfg.id, { fromSite: true });
                else delete cfg.item;
                changed = true;
            }
        }
        if (!changed) return;
        this.saveConfig?.();
        this._hostDrawBoard?.();
        this._refreshSwrMeterSelects?.();
    };

    // The board's cards under those headings: each Meter under its Meter Host, in the
    // user's own order, then whatever compares Meters.
    P._boardSequence = function(sections, boardOrder) {
        const meterOf = (token) => (token.startsWith('meter:') ? this.meterRegistry.get(token.slice(6)) : null);
        const used = new Set();
        const sequence = [];
        // A comparison a Site keeps is drawn in that Site, after its Meter Hosts.
        const inSite = new Map();
        for (const { kind, list } of COMPARISONS) {
            for (const cfg of this.config[list] || []) {
                const token = `${kind}:${cfg.id}`;
                if (!cfg.item || !boardOrder.includes(token)) continue;
                if (!inSite.has(cfg.item.site)) inSite.set(cfg.item.site, []);
                inSite.get(cfg.item.site).push(token);
            }
        }
        let current = null;
        const closeSite = () => {
            for (const token of (current && inSite.get(current)) || []) { used.add(token); sequence.push({ token }); }
            current = null;
        };
        for (const section of sections) {
            if (section.kind === 'site') { closeSite(); current = section.id.startsWith('site:') ? section.id.slice(5) : null; }
            sequence.push({ section });
            if (section.kind !== 'host') continue;
            for (const token of boardOrder) {
                const record = meterOf(token);
                if (!record || used.has(token) || (record.remoteHost || null) !== section.host) continue;
                used.add(token);
                sequence.push({ token });
            }
        }
        closeSite();
        // One site at a time: of what is left, only what compares this Site's Meters. A
        // comparison no Site keeps is shown with the Meter Host of its first Meter.
        if (sections.only) {
            const shown = new Set(sections.filter(section => section.kind === 'host').map(section => section.host));
            const here = (token) => {
                const type = COMPARISONS.find(({ kind }) => token.startsWith(`${kind}:`));
                const cfg = type && (this.config[type.list] || []).find(entry => `${type.kind}:${entry.id}` === token);
                if (!cfg) return false;
                if (cfg.item) return `site:${cfg.item.site}` === sections.only;
                const first = cfg[type.first] ? this.meterRegistry.get(cfg[type.first]) : null;
                return !first || shown.has(first.remoteHost || null);
            };
            const compared = boardOrder.filter(token => !used.has(token) && here(token));
            if (compared.length) {
                sequence.push({ section: { id: 'site:comparisons', kind: 'site', title: 'Comparisons' } });
                for (const token of compared) sequence.push({ token });
            }
            return sequence;
        }
        const rest = boardOrder.filter(token => !used.has(token) && (isComparison(token) || meterOf(token)));
        if (rest.length) {
            sequence.push({ section: { id: 'site:comparisons', kind: 'site', title: 'Comparisons' } });
            for (const token of rest) sequence.push({ token });
        }
        return sequence;
    };

    P._boardSectionHtml = function(section) {
        const esc = (value) => this.escapeHtml(value);
        const remote = section.remote ? '<span class="meter-remote-badge">Remote</span>' : '';
        const detail = section.detail ? `<span class="board-section-detail">${esc(section.detail)}</span>` : '';
        const fix = section.fix ? `<button type="button" class="btn btn-secondary btn-small board-section-fix" data-section-action="${esc(section.fix.action)}" aria-label="${esc(section.fix.label)}, ${esc(section.title)}">${esc(section.fix.label)}</button>` : '';
        const more = section.menu ? `<button type="button" class="board-section-more" data-section-action="menu" aria-haspopup="menu" aria-expanded="false" aria-label="More for ${esc(section.title)}" title="More"><span aria-hidden="true">⋯</span></button>` : '';
        const actions = fix || more ? `<span class="board-section-actions">${fix}${more}</span>` : '';
        if (section.kind === 'switch') {
            const tabs = (section.choices || []).map(choice => `<button type="button" class="board-site-tab" data-section-action="show-site" data-site="${esc(choice.id)}" aria-pressed="${choice.current ? 'true' : 'false'}">${esc(choice.title)}</button>`).join('');
            return `<div class="board-section board-section-switch" data-section-id="switch" role="group" aria-label="Site">${tabs}${actions}</div>`;
        }
        return `<div class="board-section board-section-${section.kind === 'site' ? 'site' : 'host'}${section.remote ? ' board-section-remote' : ''}" data-section-id="${esc(section.id)}"><span class="board-section-head" role="heading" aria-level="2"><span class="board-section-title">${esc(section.title)}</span>${remote}${detail}</span>${actions}</div>`;
    };

    // ─── What a heading offers: a fix while something is wrong, and a menu ────

    // The menu of a heading, by what it is a heading of.
    P._sectionMenu = function(section) {
        if (!section || !section.menu) return [];
        if (section.kind === 'site' || section.kind === 'switch') return [{ id: 'rename-site', label: 'Rename…' }, { id: 'remove-site', label: 'Remove…' }];
        if (!section.host) return [{ id: 'site', label: 'Move to a site…' }];
        return [{ id: 'rename', label: 'Rename…' }, { id: 'site', label: 'Move to a site…' }, { id: 'forget', label: 'Forget…' }];
    };

    P._sectionFor = function(id) {
        return (this._boardSections() || []).find(section => section.id === id) || null;
    };

    P._sectionMenuButton = function(id) {
        const head = [...document.querySelectorAll('.board-section')].find(el => el.dataset && el.dataset.sectionId === id);
        return head ? head.querySelector('[data-section-action="menu"]') : null;
    };

    P._boardMenuClose = function(refocus) {
        const menu = document.getElementById('board-menu');
        const id = this._boardMenuFor;
        if (!menu || !id) return;
        this._boardMenuFor = null;
        menu.hidden = true;
        menu.textContent = '';
        const button = this._sectionMenuButton(id);
        if (!button) return;
        button.setAttribute('aria-expanded', 'false');
        if (refocus) { try { button.focus(); } catch (_) { /* not on screen */ } }
    };

    P._boardMenuOpen = function(button, id) {
        const menu = document.getElementById('board-menu');
        if (!menu) return;
        if (this._boardMenuFor === id) { this._boardMenuClose(true); return; }
        this._boardMenuClose(false);
        const section = this._sectionFor(id);
        const items = this._sectionMenu(section);
        if (!items.length) return;
        menu.textContent = '';
        for (const item of items) {
            const el = document.createElement('button');
            el.type = 'button';
            el.className = 'board-menu-item';
            el.setAttribute('role', 'menuitem');
            el.setAttribute('data-menu-item', item.id);
            el.tabIndex = -1;
            el.textContent = item.label;
            menu.appendChild(el);
        }
        menu.setAttribute('aria-label', `More for ${section.title}`);
        menu.hidden = false;
        const at = button.getBoundingClientRect();
        menu.style.top = `${Math.round(at.bottom + 4)}px`;
        menu.style.left = `${Math.round(Math.max(8, Math.min(at.left, window.innerWidth - menu.offsetWidth - 8)))}px`;
        button.setAttribute('aria-expanded', 'true');
        this._boardMenuFor = id;
        try { menu.firstElementChild.focus(); } catch (_) { /* not on screen */ }
    };

    P._boardMenuKey = function(event) {
        const menu = document.getElementById('board-menu');
        if (!menu || menu.hidden) return;
        const items = [...menu.querySelectorAll('[data-menu-item]')];
        const at = items.indexOf(document.activeElement);
        const go = (index) => { event.preventDefault(); try { items[(index + items.length) % items.length].focus(); } catch (_) { /* gone */ } };
        if (event.key === 'ArrowDown') go(at + 1);
        else if (event.key === 'ArrowUp') go(at - 1);
        else if (event.key === 'Home') go(0);
        else if (event.key === 'End') go(items.length - 1);
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); this._boardMenuClose(true); }
        else if (event.key === 'Tab') this._boardMenuClose(false);
    };

    // One listener for every heading: the board draws its headings again and again.
    P._sectionBind = function() {
        if (this._sectionBound || typeof document.addEventListener !== 'function') return;
        this._sectionBound = true;
        document.addEventListener('click', (event) => {
            const item = event.target?.closest?.('#board-menu [data-menu-item]');
            if (item) {
                const id = this._boardMenuFor;
                this._boardMenuClose(true);
                if (id) this._sectionDo(id, item.getAttribute('data-menu-item'));
                return;
            }
            const button = event.target?.closest?.('[data-section-action]');
            const head = button?.closest?.('[data-section-id]');
            if (!button || !head) { this._boardMenuClose(false); return; }
            const id = head.getAttribute('data-section-id');
            const action = button.getAttribute('data-section-action');
            if (action === 'menu') this._boardMenuOpen(button, id);
            else if (action === 'show-site') { this._boardMenuClose(false); this._boardShowSite(button.getAttribute('data-site')); }
            else { this._boardMenuClose(false); this._sectionDo(id, action); }
        });
        document.getElementById('board-menu')?.addEventListener('keydown', (event) => this._boardMenuKey(event));
        window.addEventListener?.('resize', () => this._boardMenuClose(false));
        document.addEventListener('scroll', () => this._boardMenuClose(false), true);
    };

    // What a heading's button or menu line does. Every change is asked of the main
    // process, which decides; what is drawn here follows its answer.
    P._sectionDo = async function(id, action) {
        const section = this._sectionFor(id);
        if (!section) return;
        const ask = async (call) => { try { return await call(); } catch (error) { return { success: false, error: error.message }; } };
        const problem = (res) => (res && res.success ? null : this._pairedFailureText(res));
        if (section.kind === 'site' || section.kind === 'switch') {
            const siteId = (section.kind === 'switch' ? section.site : id).slice(5);
            if (action === 'rename-site') {
                this._boardAsk({
                    title: 'Rename the site', ok: 'Rename',
                    about: 'The name changes for everyone the site is shared with.',
                    text: { label: 'Name of the site', value: section.title, maxlength: 48 },
                    submit: async ({ text }) => {
                        if (!text.trim()) return 'Type a name for the site.';
                        const res = await ask(() => api().pairedHostsRenameSite(siteId, text));
                        this._pairedTakeSites(res);
                        return problem(res);
                    },
                });
            } else if (action === 'remove-site') {
                if (!window.confirm(`Remove the site ${section.title}?\n\nIts Meter Hosts stay paired and are then in no site. The site is removed for everyone it is shared with.`)) return;
                const res = await ask(() => api().pairedHostsRemoveSite(siteId));
                if (!(res && res.success)) this.appendOutput?.(`The site ${section.title} was not removed: ${this._pairedFailureText(res)}`);
                this._pairedTakeSites(res);
            }
            return;
        }
        const hostId = section.host || (this._selfHost && this._selfHost.id);
        if (!hostId) return;
        const name = section.title;
        if (action === 'retry') {
            const res = await ask(() => api().pairedHostTryAgain(hostId));
            if (!(res && res.success)) this.appendOutput?.(`${name}: ${this._pairedFailureText(res)}`);
        } else if (action === 'password') {
            this._boardAsk({
                title: `Password for ${name}`, ok: 'Connect',
                about: 'Type the network password that is set on that computer. It is sent only to that computer.',
                text: { label: 'Network password', type: 'password', maxlength: 1024 },
                submit: async ({ text }) => {
                    if (!text) return 'Type the password first.';
                    const res = await ask(() => api().pairedHostSetPassword(hostId, text));
                    if (res && res.success) this._refreshPairedHosts();
                    return problem(res);
                },
            });
        } else if (action === 'rename') {
            this._boardAsk({
                title: `Rename ${name}`, ok: 'Rename',
                about: 'The name is for this computer only. It does not change on the Meter Host.',
                text: { label: 'Name', value: name, maxlength: 48 },
                submit: async ({ text }) => {
                    if (!text.trim()) return 'Type a name.';
                    const res = await ask(() => api().pairedHostRename(hostId, text));
                    if (res && res.success) this._refreshPairedHosts();
                    return problem(res);
                },
            });
        } else if (action === 'site') {
            const sites = this._sites || [];
            const current = sites.find(site => site.hosts.some(h => h.k === hostId));
            this._boardAsk({
                title: `Site for ${name}`, ok: 'Move',
                about: 'A site groups Meter Hosts that belong together. It is shared with every Meter Host in it that allows sites.',
                choice: {
                    label: 'Site', value: current ? current.id : '',
                    options: [{ value: '', text: 'No site' }].concat(sites.map(site => ({ value: site.id, text: site.name })), { value: NEW_SITE, text: 'New site…' }),
                },
                text: { label: 'Name of the new site', maxlength: 48, when: (choice) => choice === NEW_SITE },
                submit: async ({ choice, text }) => {
                    if (choice === NEW_SITE && !String(text || '').trim()) return 'Type a name for the new site.';
                    const res = await ask(() => api().pairedHostSetSite(hostId, choice === NEW_SITE ? { name: text } : (choice ? { id: choice } : null)));
                    this._pairedTakeSites(res);
                    return problem(res);
                },
            });
        } else if (action === 'forget' && section.host) {
            if (!window.confirm(`Forget ${name}?\n\nIts meters leave this window and its password is deleted from this computer. A site that names it still does.`)) return;
            const res = await ask(() => api().pairedHostForget(hostId));
            if (!(res && res.success)) this.appendOutput?.(`${name} was not forgotten: ${this._pairedFailureText(res)}`);
            this._refreshPairedHosts();
        }
    };

    // ─── One small question (index.html #board-ask-dialog) ────────────────────
    //
    // A name, a password or a choice of Site, asked over the board. spec: title, about,
    // ok, choice { label, value, options }, text { label, type, value, maxlength, when },
    // and submit(values), which answers with what went wrong or nothing. It stays open
    // until submit has nothing to say, and what was typed never stays in the page.

    const ASK_IDS = ['dialog', 'title', 'close', 'about', 'choice-field', 'choice-label', 'choice', 'text-field', 'text-label', 'text', 'cancel', 'ok', 'status'];

    P._boardAskEls = function() {
        const els = {};
        for (const id of ASK_IDS) els[id] = document.getElementById(`board-ask-${id}`);
        return els.dialog && els.text && els.choice && els.ok ? els : null;
    };

    P._boardAskShow = function() {
        const els = this._boardAskEls();
        const spec = this._boardAskSpec;
        if (!els || !spec) return;
        const wanted = Boolean(spec.text) && (typeof spec.text.when !== 'function' || spec.text.when(els.choice.value));
        if (els['text-field']) els['text-field'].hidden = !wanted;
    };

    P._boardAskClose = function() {
        const els = this._boardAskEls();
        if (!els) return;
        els.text.value = '';
        this._boardAskSpec = null;
        this._boardAskBusy = false;
        try { if (els.dialog.open && typeof els.dialog.close === 'function') els.dialog.close(); } catch (_) { /* not open */ }
    };

    P._boardAskSubmit = async function() {
        const els = this._boardAskEls();
        const spec = this._boardAskSpec;
        if (!els || !spec || this._boardAskBusy) return;
        const shown = !(els['text-field'] && els['text-field'].hidden);
        const values = { choice: spec.choice ? els.choice.value : null, text: spec.text && shown ? els.text.value : '' };
        this._boardAskBusy = true;
        els.ok.disabled = true;
        let problem;
        try { problem = await spec.submit(values); } catch (_) { problem = 'That did not work.'; }
        if (this._boardAskSpec !== spec) return; // closed meanwhile
        this._boardAskBusy = false;
        els.ok.disabled = false;
        if (problem) {
            if (els.status) els.status.textContent = problem;
            if (spec.text && spec.text.type === 'password') els.text.value = '';
            return;
        }
        this._boardAskClose();
    };

    P._boardAsk = function(spec) {
        const els = this._boardAskEls();
        if (!els || !spec || typeof spec.submit !== 'function') return false;
        if (!this._boardAskBound) {
            this._boardAskBound = true;
            els.ok.addEventListener('click', () => this._boardAskSubmit());
            els.cancel?.addEventListener('click', () => this._boardAskClose());
            els.close?.addEventListener('click', () => this._boardAskClose());
            els.choice.addEventListener('change', () => { this._boardAskShow(); if (els['text-field'] && !els['text-field'].hidden) { try { els.text.focus(); } catch (_) { /* not on screen */ } } });
            els.text.addEventListener('keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); this._boardAskSubmit(); } });
            // Escape, or anything else that closes it: nothing typed stays in the page.
            els.dialog.addEventListener('close', () => { els.text.value = ''; this._boardAskSpec = null; this._boardAskBusy = false; });
        }
        this._boardAskSpec = spec;
        this._boardAskBusy = false;
        els.ok.disabled = false;
        els.ok.textContent = spec.ok || 'OK';
        if (els.title) els.title.textContent = spec.title || '';
        if (els.about) els.about.textContent = spec.about || '';
        if (els.status) els.status.textContent = '';
        if (els['choice-field']) els['choice-field'].hidden = !spec.choice;
        els.choice.textContent = '';
        if (spec.choice) {
            if (els['choice-label']) els['choice-label'].textContent = spec.choice.label || '';
            for (const entry of spec.choice.options || []) {
                const option = document.createElement('option');
                option.value = entry.value;
                option.textContent = entry.text;
                els.choice.appendChild(option);
            }
            els.choice.value = spec.choice.value || '';
        }
        const text = spec.text || {};
        els.text.type = text.type === 'password' ? 'password' : 'text';
        els.text.value = text.value || '';
        els.text.maxLength = Number.isFinite(text.maxlength) ? text.maxlength : 256;
        if (els['text-label']) els['text-label'].textContent = text.label || '';
        this._boardAskShow();
        try {
            if (!els.dialog.open && typeof els.dialog.showModal === 'function') els.dialog.showModal();
        } catch (_) { /* already open */ }
        const first = spec.choice ? els.choice : els.text;
        try { first.focus(); if (first === els.text && typeof first.select === 'function') first.select(); } catch (_) { /* not on screen */ }
        return true;
    };

    P._refreshPairedHosts = async function() {
        if (!this._pairedAvailable() || !document.getElementById('paired-hosts')) return null;
        let res;
        try { res = await api().pairedHostsList(); } catch (_) { return null; }
        if (!res || res.success !== true) return null;
        this._pairedSaved = Array.isArray(res.hosts) ? res.hosts : [];
        this._pairedRenderList();
        return res;
    };

    P._pairedListClick = async function(event) {
        const button = event.target?.closest?.('[data-paired-action]');
        if (button?.getAttribute('data-paired-action') === 'rename-site') {
            const siteRow = button.closest('[data-paired-site-id]');
            const name = siteRow?.querySelector('[data-paired-site-rename]')?.value || '';
            let res;
            try { res = await api().pairedHostsRenameSite(siteRow.getAttribute('data-paired-site-id'), name); } catch (error) { res = { success: false, error: error.message }; }
            this._pairedSay(res && res.success ? 'Site renamed.' : this._pairedFailureText(res));
            this._pairedTakeSites(res);
            return;
        }
        if (button?.getAttribute('data-paired-action') === 'remove-site') {
            const siteRow = button.closest('[data-paired-site-id]');
            const siteId = siteRow.getAttribute('data-paired-site-id');
            const site = (this._sites || []).find(entry => entry.id === siteId);
            if (!window.confirm(`Remove the site ${site ? site.name : ''}?\n\nIts Meter Hosts stay paired and are then in no site. The site is removed for everyone it is shared with.`)) return;
            let res;
            try { res = await api().pairedHostsRemoveSite(siteId); } catch (error) { res = { success: false, error: error.message }; }
            this._pairedSay(res && res.success ? 'Site removed.' : this._pairedFailureText(res));
            this._pairedTakeSites(res);
            return;
        }
        const row = button?.closest?.('[data-paired-host]');
        if (!button || !row) return;
        const id = row.getAttribute('data-paired-host');
        if (button.getAttribute('data-paired-action') === 'new-site') {
            const name = row.querySelector('[data-paired-site-name]')?.value || '';
            if (!name.trim()) { this._pairedSay('Type a name for the new site.'); return; }
            await this._pairedSetSite(id, { name });
            return;
        }
        const host = (this._pairedSaved || []).find(h => h.id === id);
        if (!host) return;
        if (button.getAttribute('data-paired-action') === 'forget') {
            if (!window.confirm(`Forget ${host.name}?\n\nIts meters leave this window and its password is deleted from this computer. A site that names it still does.`)) return;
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
        document.getElementById('paired-host-open-add')?.addEventListener('click', () => this.openAddHost());
        document.getElementById('paired-hosts-list')?.addEventListener('click', (event) => this._pairedListClick(event));
        document.getElementById('paired-hosts-list')?.addEventListener('change', (event) => this._pairedListChange(event));
    };

    // ─── Add a Meter Host: the dialog (index.html #add-host-dialog) ───────────
    //
    // Opened from the Control tab, where the meters are, and from Settings › Network.
    // Two steps: the pairing code, which says whose it is without anything being sent,
    // then that computer's password. Nothing is remembered until the password is
    // accepted by the computer that shows the code's key (lib/core/paired-hosts.js).

    const ADD_HOST_IDS = ['dialog', 'title', 'close', 'step-code', 'code', 'use-code', 'step-password', 'about', 'password', 'keep', 'back', 'connect', 'status',
        'address', 'port', 'find', 'step-check', 'check-about', 'fingerprint', 'no-match', 'match'];
    const ADD_HOST_STEPS = ['code', 'check', 'password'];
    const FINGERPRINT_RE = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;

    P._addHostEls = function() {
        const els = {};
        for (const id of ADD_HOST_IDS) els[id] = document.getElementById(id === 'dialog' ? 'add-host-dialog' : `add-host-${id}`);
        return els.dialog && els.code && els.password ? els : null;
    };

    P._addHostSay = function(text) {
        const el = document.getElementById('add-host-status');
        if (el) el.textContent = text || '';
    };

    // Which step is on show: 'code' (the pairing code, or an address where there is
    // none), 'check' after an address, and 'password' last. focusOn names another field.
    P._addHostStep = function(step, focusOn) {
        const els = this._addHostEls();
        if (!els) return;
        for (const name of ADD_HOST_STEPS) {
            const el = els[`step-${name}`];
            if (el) el.hidden = name !== step;
        }
        if (els.title) {
            els.title.textContent = step === 'password' && this._addHost ? `Connect to ${this._addHost.name}`
                : step === 'check' ? 'Check it is the right computer'
                : 'Add a Meter Host';
        }
        const focus = (focusOn && els[focusOn]) || { code: els.code, check: els['no-match'], password: els.password }[step];
        try { focus?.focus(); } catch (_) { /* not on screen */ }
    };

    P._addHostBind = function() {
        if (this._addHostBound) return;
        const els = this._addHostEls();
        if (!els) return;
        this._addHostBound = true;
        const on = (el, type, handler) => el && el.addEventListener(type, handler);
        on(els['use-code'], 'click', () => this._addHostUseCode());
        on(els.connect, 'click', () => this._addHostConnect());
        on(els.back, 'click', () => { this._addHostForget(); this._addHostSay(''); this._addHostStep('code'); });
        on(els.find, 'click', () => this._addHostFind());
        on(els.match, 'click', () => this._addHostMatch());
        on(els['no-match'], 'click', () => this._addHostNoMatch());
        for (const field of [els.address, els.port]) {
            on(field, 'keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); this._addHostFind(); } });
        }
        on(els.close, 'click', () => this.closeAddHost());
        on(els.code, 'keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); this._addHostUseCode(); } });
        on(els.password, 'keydown', (event) => { if (event.key === 'Enter') { event.preventDefault(); this._addHostConnect(); } });
        // Escape, or anything else that closes it: the password does not stay in the page.
        on(els.dialog, 'close', () => this._addHostForget());
    };

    // The password, and whose code was read, are dropped. The code stays for another try.
    P._addHostForget = function() {
        const password = document.getElementById('add-host-password');
        if (password) password.value = '';
        this._addHost = null;
        this._addHostSeen = null;
    };

    P.openAddHost = function() {
        if (!this._pairedAvailable()) return false;
        const els = this._addHostEls();
        if (!els) return false;
        this._addHostBind();
        this._addHostForget();
        els.code.value = '';
        if (els.address) els.address.value = '';
        if (els.port) els.port.value = '8380';
        this._addHostSay('');
        try {
            if (!els.dialog.open && typeof els.dialog.showModal === 'function') els.dialog.showModal();
        } catch (_) { /* already open */ }
        this._addHostStep('code');
        return true;
    };

    P.closeAddHost = function() {
        const dialog = document.getElementById('add-host-dialog');
        this._addHostForget();
        try { if (dialog && dialog.open && typeof dialog.close === 'function') dialog.close(); } catch (_) { /* not open */ }
    };

    // Step one: whose code is this? Nothing is sent to that computer yet.
    P._addHostUseCode = async function() {
        const els = this._addHostEls();
        if (!els || this._addHostBusy) return;
        const code = els.code.value.trim();
        if (!code) { this._addHostSay('Paste the pairing code from the other computer.'); return; }
        this._addHostBusy = true;
        let res;
        try { res = await api().pairedHostReadCode(code); } catch (error) { res = { success: false, error: error.message }; }
        this._addHostBusy = false;
        if (!res || res.success !== true || typeof res.name !== 'string') { this._addHostSay(this._pairedFailureText(res)); return; }
        await this._addHostAskPassword({ code, name: res.name, known: Boolean(res.known) }, res.known
            ? `${res.name} is already paired with this computer. Type its network password to connect to it again.`
            : `Type the network password that was set on ${res.name}. It is sent only to the computer this code belongs to.`);
    };

    // The last step, from either way in: whose password, and where it will be kept.
    P._addHostAskPassword = async function(pending, about) {
        const els = this._addHostEls();
        if (!els) return;
        this._addHost = pending;
        if (els.about) els.about.textContent = about;
        if (els.connect) els.connect.textContent = `Connect to ${pending.name}`;
        this._addHostSay('');
        this._addHostStep('password');
        if (els.keep) {
            els.keep.textContent = '';
            let list = null;
            try { list = await api().pairedHostsList(); } catch (_) { list = null; }
            if (list && list.success === true && this._addHost) {
                els.keep.textContent = list.canKeepPasswords
                    ? 'It is asked for once and kept in this computer\'s keychain.'
                    : 'This computer has no keychain, so the password is kept only until the app closes and is asked for again.';
            }
        }
    };

    // Without a code, step one: which computer answers at this address? Only a
    // handshake goes to it. What comes back proves nothing until the user has compared
    // the fingerprint with the one on that computer's own screen.
    P._addHostFind = async function() {
        const els = this._addHostEls();
        if (!els || !els.address || this._addHostBusy) return;
        const address = String(els.address.value || '').trim();
        if (!address) { this._addHostSay('Type the address of the other computer.'); return; }
        this._addHostBusy = true;
        if (els.find) els.find.disabled = true;
        this._addHostSay('Looking for a Meter Host at that address…');
        let res;
        try { res = await api().pairedHostLookAt(address, Number(els.port ? els.port.value : 8380)); } catch (error) { res = { success: false, error: error.message }; }
        this._addHostBusy = false;
        if (els.find) els.find.disabled = false;
        const good = res && res.success === true && typeof res.code === 'string' && typeof res.address === 'string'
            && typeof res.fingerprint === 'string' && FINGERPRINT_RE.test(res.fingerprint);
        if (!good) { this._addHostSay(res && res.success === true ? 'That did not work.' : this._pairedFailureText(res)); return; }
        const name = typeof res.name === 'string' && res.name ? res.name : res.address;
        this._addHostSeen = { code: res.code, name, known: Boolean(res.known) };
        if (els['check-about']) {
            els['check-about'].textContent = `A computer answered at ${res.address}, port ${res.port}. Nothing has been sent to it. This is the fingerprint of its certificate:`;
        }
        // Two lines of sixteen pairs, so a place is easy to keep while comparing.
        if (els.fingerprint) els.fingerprint.textContent = `${res.fingerprint.slice(0, 47)}\n${res.fingerprint.slice(48)}`;
        this._addHostSay('');
        this._addHostStep('check');
    };

    // Step two: the user says the fingerprint is the one that computer shows.
    P._addHostMatch = async function() {
        const seen = this._addHostSeen;
        if (!seen || this._addHostBusy) return;
        this._addHostSeen = null;
        await this._addHostAskPassword(seen, seen.known
            ? `${seen.name} is already paired with this computer. Type its network password to connect to it again.`
            : `Type the network password that was set on that computer. It is sent only to the computer whose fingerprint you checked.`);
    };

    P._addHostNoMatch = function() {
        this._addHostForget();
        this._addHostStep('code', 'address');
        this._addHostSay('Nothing was sent. Something else answered at that address: check the address, or use a pairing code.');
    };

    // The password, to that computer only.
    P._addHostConnect = async function() {
        const els = this._addHostEls();
        const pending = this._addHost;
        if (!els || !pending || this._addHostBusy) return;
        const password = els.password.value;
        if (!password) { this._addHostSay('Type that computer\'s network password.'); return; }
        this._addHostBusy = true;
        if (els.connect) els.connect.disabled = true;
        this._addHostSay(`Connecting to ${pending.name}…`);
        let res;
        try { res = await api().pairedHostAdd(pending.code, password); } catch (error) { res = { success: false, error: error.message }; }
        this._addHostBusy = false;
        if (els.connect) els.connect.disabled = false;
        els.password.value = ''; // not kept in the page, whatever the outcome
        if (res && res.success) {
            const name = res.host?.name || pending.name;
            this.closeAddHost();
            this.appendOutput?.(` Connected to ${name}. Its meters appear on the Control tab.`);
            this.announce?.(`Connected to ${name}.`);
        } else {
            this._addHostSay(this._pairedFailureText(res));
            try { els.password.focus(); } catch (_) { /* not on screen */ }
        }
        await this._refreshPairedHosts();
    };
})();
