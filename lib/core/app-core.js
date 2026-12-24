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
const { FirmwareService } = require('./firmware-service');
const { polynomialRegression, sampleVoltage } = require('./deembed');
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
  'sample-voltage':              { permission: null },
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
};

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

    this.firmware = new FirmwareService({
      dwmCore,
      getDfuUtilPath: options.getDfuUtilPath,
      homeDir,
      appDir: options.appDir,
      platform: this.platform,
      log: this.log,
    });

    this.handlers = this._buildHandlers();
  }

  // ─── Clients ───────────────────────────────────────────────────────────────

  attachClient(clientId, client) {
    return this.hub.attachClient(clientId, client);
  }

  async detachClient(clientId) {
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
    const { hub, siteView, firmware, dwmCore } = this;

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
      'sample-voltage': async () => sampleVoltage(),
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

      // ── App ──────────────────────────────────────────────────────────────
      'get-app-version': async () => this.appVersion,
    };
  }

  async dispose() {
    this.siteView.closeAllLogs();
    this.firmware.cleanup();
    await this.hub.dispose();
  }
}

module.exports = { AppCore, CHANNELS, effectivePermissions };
