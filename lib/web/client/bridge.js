// Browser bridge for DWM Control network access.
//
// In the desktop app, preload.js gives the page `window.electronAPI`. A browser on
// the network has no preload, so this file provides the same object, method for
// method, on top of the remote-access client (window.RemoteAccess, loaded just before
// this file). The page's own scripts run unchanged.
//
// What a browser cannot do the desktop way is done the browser way: files are chosen
// with a file picker and saved as downloads, and things that belong to the host
// computer (app updates, drivers, folder choices) say so instead of failing silently.
(function () {
  'use strict';

  if (window.electronAPI) return; // desktop app: the real bridge is already there
  var remote = window.RemoteAccess;
  if (!remote) return;

  var rpc = remote.rpc;
  var HOST_UPDATE_MESSAGE = 'App updates are installed on the host computer.';
  var MAX_FIRMWARE_BYTES = 4 * 1024 * 1024; // the host's own limit (lib/core/firmware-service.js)

  function hostOnly(what) {
    remote.notify(what + ' can only be changed on the host computer.', 'info');
  }

  function safeName(name, fallback) {
    var cleaned = String(name || '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim();
    return cleaned || fallback;
  }

  function selectHexFile() {
    return remote.pickFile('.hex').then(function (file) {
      if (!file) return { success: false };
      if (!/\.hex$/i.test(file.name)) {
        remote.notify('Choose a .hex firmware file.', 'warn');
        return { success: false };
      }
      // The host refuses anything larger; say so here instead of sending it first.
      if (file.size > MAX_FIRMWARE_BYTES) {
        remote.notify('That file is too large to be DWM V2 firmware.', 'warn');
        return { success: false };
      }
      return remote.upload('firmware', file);
    });
  }

  window.electronAPI = {
    // DFU functionality
    getDfuDevices: function () { return rpc('get-dfu-devices'); },
    uploadFirmware: function (data) { return rpc('upload-firmware', data); },
    selectHexFile: selectHexFile,
    getFileStats: function (filePath) { return rpc('get-file-stats', filePath); },
    downloadLatestFirmware: function () { return rpc('download-latest-firmware'); },
    getLatestFirmwareVersion: function () { return rpc('get-latest-firmware-version'); },
    checkWinUsbDriver: function () { return rpc('check-winusb-driver'); },
    installWinUsbDriver: function () {
      return Promise.resolve({ success: false, error: 'The USB driver has to be installed on the host computer.' });
    },

    // Serial port functionality
    getSerialPorts: function () { return rpc('get-serial-ports'); },
    openSerialPort: function (portPath, baudRate) { return rpc('open-serial-port', { portPath: portPath, baudRate: baudRate }); },
    closeSerialPort: function (portPath) { return rpc('close-serial-port', { portPath: portPath }); },
    writeSerial: function (portPath, data) { return rpc('write-serial', { portPath: portPath, data: data }); },
    onSerialData: function (callback) {
      return remote.on('serial-data', function (payload) { callback(payload.portPath, payload.data); });
    },

    // The host's own poller: subscribe, be sent events, ask for changes by name
    isHostWindow: function () { return false; },
    metersSetDemo: function () {
      return Promise.resolve({ success: false, hostOnly: true, error: 'Demo mode is set on the host computer.' });
    },
    metersSubscribe: function (opts) { return rpc('meters-subscribe', opts); },
    metersUnsubscribe: function () { return rpc('meters-unsubscribe'); },
    metersSetRate: function (rateMs) { return rpc('meters-set-rate', { rateMs: rateMs }); },
    meterRefresh: function (key) { return rpc('meter-refresh', { key: key }); },
    meterSetConfig: function (opts) { return rpc('meter-set-config', opts); },
    meterRename: function (key, name) { return rpc('meter-rename', { key: key, name: name }); },
    meterSave: function (key) { return rpc('meter-save', { key: key }); },
    meterIdentify: function (key) { return rpc('meter-identify', { key: key }); },
    meterRestart: function (key) { return rpc('meter-restart', { key: key }); },
    meterEnterDfu: function (key) { return rpc('meter-enter-dfu', { key: key }); },
    meterConnect: function (key) { return rpc('meter-connect', { key: key }); },
    meterDisconnect: function (key) { return rpc('meter-disconnect', { key: key }); },
    onMetersEvent: function (callback) {
      return remote.on('meters-event', function (payload) { callback(payload); });
    },

    // The Sites this Meter Host keeps for phones
    sitesList: function () { return rpc('sites-list'); },
    sitePut: function (site) { return rpc('site-put', { site: site }); },
    siteRemove: function (removal) { return rpc('site-remove', removal); },
    onSitesEvent: function (callback) {
      return remote.on('sites-event', function (payload) { callback(payload); });
    },

    // De-Embed functionality
    polynomialRegression: function (data) { return rpc('polynomial-regression', data); },

    // App updates belong to the host computer
    setUpdateChannel: function () { return Promise.resolve({ channel: null, allowPrerelease: false }); },
    getUpdateChannel: function () { return Promise.resolve({ channel: null, allowPrerelease: false, version: '' }); },
    checkForUpdates: function () { return Promise.resolve({ success: false, error: HOST_UPDATE_MESSAGE }); },
    downloadUpdate: function () { return Promise.resolve({ success: false, error: HOST_UPDATE_MESSAGE }); },
    installUpdate: function () { return Promise.resolve({ success: false, error: HOST_UPDATE_MESSAGE }); },
    getAppVersion: function () { return rpc('get-app-version'); },

    // Event listeners
    onUploadProgress: function (callback) {
      return remote.on('upload-progress', function (line) { callback({}, line); });
    },
    onUpdateAvailable: function () {},
    onUpdateNotAvailable: function () {},
    onUpdateError: function () {},
    onUpdateDownloadProgress: function () {},
    onUpdateDownloaded: function () {},

    // Site View file I/O
    svSaveFile: function (opts) {
      opts = opts || {};
      var name = safeName(opts.defaultName, 'site-view.' + (opts.ext || 'json'));
      remote.download(name, String(opts.content == null ? '' : opts.content), 'application/json');
      return Promise.resolve({ success: true, filePath: name });
    },
    svLoadFile: function (opts) {
      var ext = opts && opts.ext ? '.' + opts.ext : '';
      return remote.pickFile(ext).then(function (file) {
        if (!file) return { success: false };
        return remote.readText(file).then(function (content) {
          return { success: true, content: content, filePath: file.name };
        });
      });
    },
    svLoadRecentFile: function () {
      return Promise.resolve({ success: false, error: 'Recent files are kept on the host computer.' });
    },

    // Workspace browser
    svWsList: function () { return rpc('sv-ws-list'); },
    svWsSave: function (opts) { return rpc('sv-ws-save', opts); },
    svWsLoad: function (opts) { return rpc('sv-ws-load', opts); },
    svWsDelete: function (opts) { return rpc('sv-ws-delete', opts); },
    svWsRename: function (opts) { return rpc('sv-ws-rename', opts); },
    svWsDuplicate: function (opts) { return rpc('sv-ws-duplicate', opts); },
    svWsSetFolder: function () {
      hostOnly('The workspace folder');
      return Promise.resolve({ canceled: true });
    },
    svWsExportFile: function (opts) {
      opts = opts || {};
      return rpc('sv-ws-export-data', { id: opts.id }).then(function (result) {
        if (!result || !result.success) return result || { success: false };
        var name = safeName(opts.name, 'workspace') + '.svws';
        remote.download(name, result.content, 'application/json');
        return { success: true, filePath: name };
      });
    },
    svWsImportFile: function () {
      return remote.pickFile('.svws').then(function (file) {
        if (!file) return { canceled: true };
        return remote.readText(file).then(function (content) {
          return rpc('sv-ws-import-data', { content: content });
        });
      });
    },

    // Streaming data logger (written on the host computer)
    svLogGetDir: function () { return rpc('sv-log-get-dir'); },
    svLogSetDir: function () {
      hostOnly('The log folder');
      return Promise.resolve({ canceled: true });
    },
    svLogOpen: function (opts) { return rpc('sv-log-open', opts); },
    svLogRow: function (opts) { return rpc('sv-log-row', opts); },
    svLogClose: function () { return rpc('sv-log-close'); },

    // Accessibility support state (a browser cannot report the host's screen reader)
    getAccessibilitySupport: function () { return Promise.resolve(false); },
    onAccessibilitySupportChanged: function () { return function () {}; },

    // There is no native menu in a browser; every menu action also has a control in the page.
    onMenuAction: function () { return function () {}; },

    removeAllListeners: function (channel) { remote.off(channel); },

    // Network access, as seen from a remote connection
    networkGetState: function () {
      return remote.session().then(function (info) {
        info = info || {};
        return {
          remote: true,
          hostName: info.hostName || window.location.hostname,
          secure: Boolean(info.secure),
          permissions: info.permissions || remote.permissions() || {},
        };
      });
    },
    networkSignOut: remote.signOut,
    onRemotePermissionsChanged: remote.onPermissions,
  };

  remote.start();
  remote.installBadge('.titlebar-actions', 'update-btn');
})();
