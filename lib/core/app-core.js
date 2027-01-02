// The part of DWM Control that is not a window: meter ports, firmware updates,
// Site View storage and the De-Embed maths. Pure Node (no Electron), so the desktop
// app, the headless server and the tests all run the same code.
//
// Every operation is a named channel, the same names the desktop window has always
// used over IPC. Each call carries a context saying who is asking:
//
//   { clientId, remote, getPermissions(), send(channel, payload) }
//
// `remote` is true for a browser on the network. Remote calls go through
// CHANNELS[...].permission and stricter argument checks; the desktop window is
// trusted as before.

const os = require('os');
const path = require('path');
const { SerialHub } = require('./serial-hub');
const { SiteViewStore } = require('./site-view-store');
const { SharedSites } = require('./shared-sites');
const { SiteSchematics } = require('./site-schematics');
const { FirmwareService } = require('./firmware-service');
const { MeterService, CONFIG_KEYS } = require('./meter-service');
const { polynomialRegression } = require('./deembed');
const { isAllowed, refusalMessage, effectivePermissions } = require('./command-policy');

// permission: category a remote connection needs (null = reading, always allowed).
// refuse: how a refusal is reported, matching what the renderer expects from that channel.
const CHANNELS = {
  'get-serial-ports':            { permission: null },
  'open-serial-port':            { permission: null },
  'close-serial-port':           { permission: null },
  'write-serial':                { permission: null }, // checked per frame by the hub
  'get-dfu-devices':             { permission: 'firmware', refuse: 'result' },
  'upload-firmware':             { permission: 'firmware', refuse: 'result' },
  'get-file-stats':              { permission: null },
  'download-latest-firmware':    { permission: 'firmware', refuse: 'throw' },
  'get-latest-firmware-version': { permission: null },
  'check-winusb-driver':         { permission: null },
  'polynomial-regression':       { permission: null },
  'sv-ws-list':                  { permission: null },
  'sv-ws-load':                  { permission: null },
  'sv-ws-save':                  { permission: 'files', refuse: 'throw' },
  'sv-ws-delete':                { permission: 'files', refuse: 'result' },
  'sv-ws-rename':                { permission: 'files', refuse: 'result' },
  'sv-ws-duplicate':             { permission: 'files', refuse: 'result' },
  'sv-ws-export-data':           { permission: null },
  'sv-ws-import-data':           { permission: 'files', refuse: 'result' },
  'sv-log-get-dir':              { permission: null },
  'sv-log-open':                 { permission: 'files', refuse: 'result' },
  'sv-log-row':                  { permission: 'files', refuse: 'result' },
  'sv-log-close':                { permission: 'files', refuse: 'result' },
  'get-app-version':             { permission: null },
  // The Meter Host's own poller (lib/core/meter-service.js). A viewer subscribes, is
  // sent 'meters-event' messages, and asks for changes by name instead of writing frames.
  'meters-subscribe':            { permission: null },
  'meters-unsubscribe':          { permission: null },
  'meter-refresh':               { permission: null },
  'meter-set-config':            { permission: 'meterSettings', refuse: 'result' },
  'meter-rename':                { permission: 'meterSettings', refuse: 'result' },
  'meter-save':                  { permission: 'meterSettings', refuse: 'result' },
  'meter-identify':              { permission: 'meterSettings', refuse: 'result' },
  'meter-connect':               { permission: 'meterSettings', refuse: 'result' },
  'meter-disconnect':            { permission: 'meterSettings', refuse: 'result' },
  'meters-set-rate':             { permission: 'meterSettings', refuse: 'result' },
  'meter-restart':               { permission: 'meterRestart', refuse: 'result' },
  'meter-enter-dfu':             { permission: 'firmware', refuse: 'result' },
  // The Sites this Meter Host keeps for the phones paired with it (lib/core/shared-sites.js).
  // Whoever subscribed with 'meters-subscribe' is sent 'sites-event' when they change.
  'sites-list':                  { permission: null },
  'site-put':                    { permission: 'sites', refuse: 'result' },
  'site-remove':                 { permission: 'sites', refuse: 'result' },
  // The schematic of a Site, kept beside it (lib/core/site-schematics.js, docs/adr/0007).
  // A change is told in 'sites-event' as { type: 'schematics', schematics: [{ site, rev, at }] }.
  'site-schematics-list':        { permission: null },
  'site-schematic-get':          { permission: null },
  'site-schematic-put':          { permission: 'sites', refuse: 'result' },
};

const METERS_EVENT = 'meters-event';
const SITES_EVENT = 'sites-event';
const DEFAULT_VIEWER_HISTORY_MS = 30000;
const CONFIG_VALUE_RE = /^[A-Za-z0-9._-]{1,32}$/;

// A meter key as a viewer sends it back: one of the keys the service handed out.
function meterKeyOf(arg) {
  const key = asObject(arg).key;
  return typeof key === 'string' && key.length > 0 && key.length <= 256 ? key : null;
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

class AppCore {
  // options: { dwmCore, userDataDir, documentsDir, homeDir, appDir, appVersion,
  //            getDfuUtilPath, platform, onRecentChanged, log, hubOptions }
  constructor(options = {}) {
    const dwmCore = options.dwmCore;
    if (!dwmCore) throw new Error('AppCore needs dwmCore');
    this.dwmCore = dwmCore;
    this.appVersion = options.appVersion || '0.0.0';
    this.platform = options.platform || process.platform;
    this.log = options.log || (() => {});
    const homeDir = options.homeDir || os.homedir();

    this.serialManager = options.serialManager || new dwmCore.SerialManager();
    this.hub = new SerialHub({
      serialManager: this.serialManager,
      listPorts: options.listPorts || dwmCore.listPorts,
      isMeterPort: dwmCore.isDwmPort,
      log: this.log,
      ...(options.hubOptions || {}),
    });

    this.siteView = new SiteViewStore({
      userDataDir: options.userDataDir,
      documentsDir: options.documentsDir || path.join(homeDir, 'Documents'),
      onRecentChanged: options.onRecentChanged,
    });

    this.sharedSites = new SharedSites({ userDataDir: options.userDataDir, log: this.log });
    this.siteSchematics = new SiteSchematics({ userDataDir: options.userDataDir, log: this.log });

    this.firmware = new FirmwareService({
      dwmCore,
      getDfuUtilPath: options.getDfuUtilPath,
      homeDir,
      appDir: options.appDir,
      platform: this.platform,
      log: this.log,
    });

    // Started by whoever runs this core (main.js, lib/web/headless.js): setHostPolling(true).
    this.meters = new MeterService({
      hub: this.hub,
      dwmCore,
      log: this.log,
      ...(options.meterOptions || {}),
    });
    this.viewers = new Map(); // clientId -> send, for everyone who subscribed
    this.meters.on('meters', (meters) => this._publish({ type: 'meters', meters }));
    this.meters.on('meter', (meter) => this._publish({ type: 'meter', meter }));
    this.meters.on('reading', ({ key, reading }) => this._publish({ type: 'reading', key, reading }));
    this.meters.on('rate', (rateMs) => this._publish({ type: 'rate', rateMs }));
    this.meters.on('demo', (demo) => this._publish({ type: 'demo', demo }));

    this.handlers = this._buildHandlers();
  }

  // ─── Host polling ──────────────────────────────────────────────────────────

  get hostPolling() {
    return this.meters.running;
  }

  // Turn the host's own poller on or off. Viewers are told, so they can switch.
  async setHostPolling(on) {
    const want = on === true;
    if (want === this.meters.running) return want;
    if (want) await this.meters.start();
    else await this.meters.stop();
    this._publish({ type: 'enabled', enabled: want });
    return want;
  }

  // Demo mode on the host: two pretend meters every viewer sees.
  setHostDemo(on) {
    return this.meters.setDemo(on === true);
  }

  _publish(event, channel = METERS_EVENT) {
    for (const [clientId, send] of this.viewers) {
      try {
        send(channel, event);
      } catch (error) {
        this.log(`Could not deliver an event to ${clientId}: ${error && error.message}`);
      }
    }
  }

  // Run one request against the poller and report it the way the other channels do.
  async _meterCall(fn) {
    if (!this.meters.running) return { success: false, error: 'The host is not polling meters', code: 'NOT_RUNNING' };
    try {
      const value = await fn();
      return value === undefined ? { success: true } : { success: true, ...value };
    } catch (error) {
      const result = { success: false, error: error && error.message ? error.message : String(error) };
      if (error && error.code) result.code = error.code;
      return result;
    }
  }

  // Keep or remove a Site and tell everyone who is watching. The answer never throws:
  // a file that cannot be written is reported like any other request that failed.
  _siteCall(run) {
    try {
      const { changed, ...result } = run();
      if (changed) {
        this._publish({ type: 'sites', sites: this.sharedSites.list() }, SITES_EVENT);
        // A schematic goes with its Site.
        try {
          if (this.siteSchematics.prune(this._liveSiteIds())) this._publish({ type: 'schematics', schematics: this.siteSchematics.list() }, SITES_EVENT);
        } catch (error) { this.log(`Could not drop a removed site's schematic: ${error && error.message}`); }
        if (typeof this.onSitesChanged === 'function') this.onSitesChanged();
      }
      return result;
    } catch (error) {
      this.log(`Could not keep the shared sites: ${error && error.message}`);
      return { success: false, error: 'The Meter Host could not save the site', code: 'NOT_SAVED' };
    }
  }

  // The Sites kept here, for the desktop app's own window (lib/core/site-exchange.js):
  // it reads them, and hands over its own, like one more phone that needs no switch.
  keptSites() {
    return this.sharedSites.list();
  }

  keepSite(entry) {
    return this._siteCall(() => (entry && entry.removed ? this.sharedSites.remove(entry) : this.sharedSites.put(entry)));
  }

  _liveSiteIds() {
    return this.sharedSites.list().filter((site) => !site.removed).map((site) => site.id);
  }

  // The schematics of those Sites: which are kept, one of them, and keeping one. Only
  // for a Site that is kept here. The answer never throws.
  keptSchematics() {
    return this.siteSchematics.list();
  }

  keptSchematic(site) {
    return this.siteSchematics.get(site);
  }

  keepSchematic(input) {
    try {
      const live = new Set(this._liveSiteIds());
      const { changed, ...result } = this.siteSchematics.put(input, { known: (site) => live.has(site) });
      if (changed) {
        this._publish({ type: 'schematics', schematics: this.siteSchematics.list() }, SITES_EVENT);
        if (typeof this.onSchematicsChanged === 'function') this.onSchematicsChanged();
      }
      return result;
    } catch (error) {
      this.log(`Could not keep the site schematic: ${error && error.message}`);
      return { success: false, error: 'The Meter Host could not save the schematic', code: 'NOT_SAVED' };
    }
  }

  // ─── Clients ───────────────────────────────────────────────────────────────

  attachClient(clientId, client) {
    return this.hub.attachClient(clientId, client);
  }

  async detachClient(clientId) {
    this.viewers.delete(clientId);
    this.siteView.releaseClient(clientId);
    await this.hub.detachClient(clientId);
  }

  // ─── Calls ─────────────────────────────────────────────────────────────────

  hasChannel(channel) {
    return Object.prototype.hasOwnProperty.call(CHANNELS, channel);
  }

  // ctx: { clientId, remote, getPermissions, send }
  async invoke(channel, ctx, ...args) {
    if (!this.hasChannel(channel)) throw new Error(`Unknown channel: ${channel}`);
    const policy = CHANNELS[channel];

    if (ctx.remote && policy.permission && !isAllowed(ctx.getPermissions(), policy.permission)) {
      const message = refusalMessage(policy.permission);
      if (policy.refuse === 'throw') {
        const error = new Error(message);
        error.code = 'NOT_ALLOWED';
        throw error;
      }
      return { success: false, error: message, output: '', notAllowed: true };
    }

    return this.handlers[channel](ctx, ...args);
  }

  _buildHandlers() {
    const { hub, siteView, firmware, dwmCore, meters } = this;

    return {
      // ── Meter ports ──────────────────────────────────────────────────────
      'get-serial-ports': async (ctx) => {
        try {
          const ports = await hub.listPorts();
          // A remote connection is shown the meters, not the host's other serial devices.
          return { success: true, ports: ctx.remote ? ports.filter((p) => dwmCore.isDwmPort(p)) : ports };
        } catch (error) {
          return { success: false, error: error.message };
        }
      },

      'open-serial-port': async (ctx, arg) => {
        const { portPath, baudRate } = asObject(arg);
        try {
          await hub.open(ctx.clientId, portPath, baudRate || 115200);
          return { success: true };
        } catch (error) {
          this.log(`Error opening serial port: ${error.message}`);
          return { success: false, error: error.message };
        }
      },

      'close-serial-port': async (ctx, arg) => {
        const { portPath } = asObject(arg);
        try {
          await hub.close(ctx.clientId, typeof portPath === 'string' ? portPath : undefined);
          return { success: true };
        } catch (error) {
          this.log(`Error closing serial port: ${error.message}`);
          return { success: false, error: error.message };
        }
      },

      'write-serial': async (ctx, arg) => {
        const { portPath, data } = asObject(arg);
        try {
          await hub.write(ctx.clientId, portPath, data);
          return { success: true };
        } catch (error) {
          const result = { success: false, error: error.message };
          if (error.code === 'NOT_ALLOWED') result.notAllowed = true;
          return result;
        }
      },

      // ── Firmware ─────────────────────────────────────────────────────────
      'get-dfu-devices': async () => firmware.getDfuDevices(),

      'upload-firmware': async (ctx, arg) => {
        const { hexFilePath, deviceInfo } = asObject(arg);
        return firmware.uploadFirmware({ hexFilePath, deviceInfo: asObject(deviceInfo) }, {
          remote: ctx.remote === true,
          onLine: (line) => {
            if (typeof ctx.send === 'function') ctx.send('upload-progress', line);
          },
        });
      },

      'get-file-stats': async (ctx, filePath) => firmware.getFileStats(filePath, { remote: ctx.remote === true }),
      'download-latest-firmware': async () => firmware.downloadLatestFirmware(),
      'get-latest-firmware-version': async () => firmware.getLatestFirmwareVersion(),
      'check-winusb-driver': async () => dwmCore.checkWinUsbDriver(),

      // ── De-Embed ─────────────────────────────────────────────────────────
      'polynomial-regression': async (_ctx, arg) => polynomialRegression(asObject(arg)),

      // ── Site View workspaces ─────────────────────────────────────────────
      'sv-ws-list': async () => siteView.listWorkspaces(),
      'sv-ws-load': async (_ctx, arg) => siteView.loadWorkspace(asObject(arg)),
      'sv-ws-save': async (_ctx, arg) => siteView.saveWorkspace(asObject(arg)),
      'sv-ws-delete': async (_ctx, arg) => siteView.deleteWorkspace(asObject(arg)),
      'sv-ws-rename': async (_ctx, arg) => siteView.renameWorkspace(asObject(arg)),
      'sv-ws-duplicate': async (_ctx, arg) => siteView.duplicateWorkspace(asObject(arg)),
      'sv-ws-export-data': async (_ctx, arg) => {
        try {
          return { success: true, content: JSON.stringify(siteView.readWorkspaceDocument(asObject(arg))) };
        } catch (e) {
          return { success: false, error: e.message };
        }
      },
      'sv-ws-import-data': async (_ctx, arg) => siteView.importWorkspaceText(asObject(arg).content),

      // ── Streaming data logger ────────────────────────────────────────────
      'sv-log-get-dir': async () => ({ logsDir: siteView.getLogsDir() }),
      'sv-log-open': async (ctx, arg) => siteView.openLog(ctx.clientId, asObject(arg)),
      'sv-log-row': async (ctx, arg) => siteView.writeLogRow(ctx.clientId, asObject(arg)),
      'sv-log-close': async (ctx) => siteView.closeLog(ctx.clientId),

      // ── The host's own poller ────────────────────────────────────────────
      'meters-subscribe': async (ctx, arg) => {
        if (typeof ctx.send === 'function') this.viewers.set(ctx.clientId, ctx.send);
        const asked = Number(asObject(arg).historyMs);
        const historyMs = Number.isFinite(asked) && asked > 0 ? asked : DEFAULT_VIEWER_HISTORY_MS;
        if (!meters.running) return { success: true, enabled: false, rateMs: meters.rateMs, demo: meters.demo, meters: [], history: {} };
        const { rateMs, demo, meters: list, history } = meters.snapshot({ historyMs });
        return { success: true, enabled: true, rateMs, demo, meters: list, history };
      },

      'meters-unsubscribe': async (ctx) => {
        this.viewers.delete(ctx.clientId);
        return { success: true };
      },

      'meter-refresh': async (_ctx, arg) => {
        const key = meterKeyOf(arg);
        if (!key) return { success: false, error: 'A meter is required', code: 'BAD_REQUEST' };
        return this._meterCall(async () => ({ meter: await meters.refresh(key) }));
      },

      'meter-set-config': async (_ctx, arg) => {
        const key = meterKeyOf(arg);
        const { name, value, element } = asObject(arg);
        const valueOk = (typeof value === 'number' && Number.isFinite(value))
          || (typeof value === 'string' && CONFIG_VALUE_RE.test(value));
        const elementOk = element === undefined || element === null || (Number.isInteger(element) && element >= 1 && element <= 8);
        if (!key || !CONFIG_KEYS.includes(name) || !valueOk || !elementOk) {
          return { success: false, error: 'Not a meter setting', code: 'BAD_REQUEST' };
        }
        return this._meterCall(async () => {
          const applied = await meters.setConfig(key, name, value, element == null ? {} : { element });
          return { value: applied, meter: meters.get(key) };
        });
      },

      'meter-rename': async (_ctx, arg) => {
        const key = meterKeyOf(arg);
        const { name } = asObject(arg);
        if (!key || typeof name !== 'string' || !name || name.length > 64) {
          return { success: false, error: 'A name is required', code: 'BAD_REQUEST' };
        }
        return this._meterCall(async () => {
          const applied = await meters.rename(key, name);
          return { name: applied, meter: meters.get(key) };
        });
      },

      'meters-set-rate': async (_ctx, arg) => {
        const rateMs = Number(asObject(arg).rateMs);
        if (!Number.isFinite(rateMs)) return { success: false, error: 'A rate in milliseconds is required', code: 'BAD_REQUEST' };
        return this._meterCall(async () => ({ rateMs: meters.setRate(rateMs) }));
      },

      ...Object.fromEntries([
        ['meter-save', (key) => meters.save(key)],
        ['meter-identify', (key) => meters.identify(key)],
        ['meter-restart', (key) => meters.restart(key)],
        ['meter-enter-dfu', async (key) => ({ meter: await meters.enterDfu(key) })],
        ['meter-connect', async (key) => ({ meter: await meters.connect(key) })],
        ['meter-disconnect', async (key) => ({ meter: await meters.disconnect(key) })],
      ].map(([channel, run]) => [channel, async (_ctx, arg) => {
        const key = meterKeyOf(arg);
        if (!key) return { success: false, error: 'A meter is required', code: 'BAD_REQUEST' };
        return this._meterCall(() => run(key));
      }])),

      // ── Sites kept for phones ────────────────────────────────────────────
      'sites-list': async () => ({ success: true, sites: this.sharedSites.list() }),
      'site-put': async (_ctx, arg) => this._siteCall(() => this.sharedSites.put(asObject(arg).site)),
      'site-remove': async (_ctx, arg) => this._siteCall(() => this.sharedSites.remove(arg)),
      'site-schematics-list': async () => ({ success: true, schematics: this.keptSchematics() }),
      'site-schematic-get': async (_ctx, arg) => ({ success: true, schematic: this.keptSchematic(asObject(arg).site) }),
      'site-schematic-put': async (_ctx, arg) => this.keepSchematic(asObject(arg).schematic),

      // ── App ──────────────────────────────────────────────────────────────
      'get-app-version': async () => this.appVersion,
    };
  }

  async dispose() {
    this.viewers.clear();
    await this.meters.stop();
    this.siteView.closeAllLogs();
    this.firmware.cleanup();
    await this.hub.dispose();
  }
}

module.exports = { AppCore, CHANNELS, effectivePermissions };
