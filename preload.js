const { contextBridge, ipcRenderer } = require('electron');

// Expose protected methods that allow the renderer process to use
// the ipcRenderer without exposing the entire object
contextBridge.exposeInMainWorld('electronAPI', {
  // DFU functionality
  getDfuDevices: () => ipcRenderer.invoke('get-dfu-devices'),
  uploadFirmware: (data) => ipcRenderer.invoke('upload-firmware', data),
  selectHexFile: () => ipcRenderer.invoke('select-hex-file'),
  getFileStats: (filePath) => ipcRenderer.invoke('get-file-stats', filePath),
  downloadLatestFirmware: () => ipcRenderer.invoke('download-latest-firmware'),
  getLatestFirmwareVersion: () => ipcRenderer.invoke('get-latest-firmware-version'),
  checkWinUsbDriver: () => ipcRenderer.invoke('check-winusb-driver'),
  installWinUsbDriver: () => ipcRenderer.invoke('install-winusb-driver'),
  
  // Serial port functionality
  getSerialPorts: () => ipcRenderer.invoke('get-serial-ports'),
  openSerialPort: (portPath, baudRate) => ipcRenderer.invoke('open-serial-port', { portPath, baudRate }),
  closeSerialPort: (portPath) => ipcRenderer.invoke('close-serial-port', { portPath }),
  writeSerial: (portPath, data) => ipcRenderer.invoke('write-serial', { portPath, data }),
  onSerialData: (callback) => {
    const listener = (_event, payload) => callback(payload.portPath, payload.data);
    ipcRenderer.on('serial-data', listener);
    return () => ipcRenderer.removeListener('serial-data', listener);
  },
  
  // The host's own poller: subscribe, be sent events, ask for changes by name
  isHostWindow: () => true, // the browser bridge says false: only this window sets the rate and demo mode
  metersSetDemo: (on) => ipcRenderer.invoke('meters-set-demo', on === true),
  metersSubscribe: (opts) => ipcRenderer.invoke('meters-subscribe', opts),
  metersUnsubscribe: () => ipcRenderer.invoke('meters-unsubscribe'),
  metersSetRate: (rateMs) => ipcRenderer.invoke('meters-set-rate', { rateMs }),
  meterRefresh: (key) => ipcRenderer.invoke('meter-refresh', { key }),
  meterSetConfig: (opts) => ipcRenderer.invoke('meter-set-config', opts),
  meterRename: (key, name) => ipcRenderer.invoke('meter-rename', { key, name }),
  meterSave: (key) => ipcRenderer.invoke('meter-save', { key }),
  meterIdentify: (key) => ipcRenderer.invoke('meter-identify', { key }),
  meterRestart: (key) => ipcRenderer.invoke('meter-restart', { key }),
  meterEnterDfu: (key) => ipcRenderer.invoke('meter-enter-dfu', { key }),
  meterConnect: (key) => ipcRenderer.invoke('meter-connect', { key }),
  meterDisconnect: (key) => ipcRenderer.invoke('meter-disconnect', { key }),
  onMetersEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('meters-event', listener);
    return () => ipcRenderer.removeListener('meters-event', listener);
  },

  // The Sites this Meter Host keeps for phones
  sitesList: () => ipcRenderer.invoke('sites-list'),
  sitePut: (site) => ipcRenderer.invoke('site-put', { site }),
  siteRemove: (removal) => ipcRenderer.invoke('site-remove', removal),
  onSitesEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('sites-event', listener);
    return () => ipcRenderer.removeListener('sites-event', listener);
  },

  // De-Embed functionality
  polynomialRegression: (data) => ipcRenderer.invoke('polynomial-regression', data),
  
  // Auto-updater APIs
  setUpdateChannel: (channel) => ipcRenderer.invoke('set-update-channel', channel),
  getUpdateChannel: () => ipcRenderer.invoke('get-update-channel'),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  downloadUpdate: () => ipcRenderer.invoke('download-update'),
  installUpdate: () => ipcRenderer.invoke('install-update'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  
  // Event listeners
  onUploadProgress: (callback) => {
    ipcRenderer.on('upload-progress', callback);
    return () => ipcRenderer.removeListener('upload-progress', callback);
  },
  
  // Auto-updater event listeners
  onUpdateAvailable: (callback) => ipcRenderer.on('update-available', callback),
  onUpdateNotAvailable: (callback) => ipcRenderer.on('update-not-available', callback),
  onUpdateError: (callback) => ipcRenderer.on('update-error', callback),
  onUpdateDownloadProgress: (callback) => ipcRenderer.on('update-download-progress', callback),
  onUpdateDownloaded: (callback) => ipcRenderer.on('update-downloaded', callback),
  
  // Site View file I/O
  svSaveFile: (opts) => ipcRenderer.invoke('sv-save-file', opts),
  svLoadFile: (opts) => ipcRenderer.invoke('sv-load-file', opts),
  svLoadRecentFile: (filePath) => ipcRenderer.invoke('sv-load-recent-file', filePath),

  // Workspace browser
  svWsList:        ()       => ipcRenderer.invoke('sv-ws-list'),
  svWsSave:        (opts)   => ipcRenderer.invoke('sv-ws-save', opts),
  svWsLoad:        (opts)   => ipcRenderer.invoke('sv-ws-load', opts),
  svWsDelete:      (opts)   => ipcRenderer.invoke('sv-ws-delete', opts),
  svWsRename:      (opts)   => ipcRenderer.invoke('sv-ws-rename', opts),
  svWsDuplicate:   (opts)   => ipcRenderer.invoke('sv-ws-duplicate', opts),
  svWsSetFolder:   ()       => ipcRenderer.invoke('sv-ws-set-folder'),
  svWsExportFile:  (opts)   => ipcRenderer.invoke('sv-ws-export-file', opts),
  svWsImportFile:  ()       => ipcRenderer.invoke('sv-ws-import-file'),

  // Streaming data logger
  svLogGetDir: ()       => ipcRenderer.invoke('sv-log-get-dir'),
  svLogSetDir: ()       => ipcRenderer.invoke('sv-log-set-dir'),
  svLogOpen:   (opts)   => ipcRenderer.invoke('sv-log-open', opts),
  svLogRow:    (opts)   => ipcRenderer.invoke('sv-log-row', opts),
  svLogClose:  ()       => ipcRenderer.invoke('sv-log-close'),

  // Accessibility support state
  getAccessibilitySupport: () => ipcRenderer.invoke('get-accessibility-support'),
  onAccessibilitySupportChanged: (callback) => {
    const l = (_e, enabled) => callback(Boolean(enabled));
    ipcRenderer.on('accessibility-support-changed', l);
    return () => ipcRenderer.removeListener('accessibility-support-changed', l);
  },

  // Network access (Settings > Network). Only this window can change these settings.
  networkGetState: () => ipcRenderer.invoke('network-get-state'),
  networkUpdate: (patch) => ipcRenderer.invoke('network-update', patch),
  networkSetPassword: (password) => ipcRenderer.invoke('network-set-password', password),
  networkSignOutAll: () => ipcRenderer.invoke('network-sign-out-all'),

  // Other Meter Hosts this computer is paired with (docs/adr/0006). This window only:
  // the browser bridge has none of these.
  pairedHostsList: () => ipcRenderer.invoke('paired-hosts-list'),
  pairedHostReadCode: (code) => ipcRenderer.invoke('paired-host-read-code', { code }),
  pairedHostLookAt: (address, port) => ipcRenderer.invoke('paired-host-look-at', { address, port }),
  pairedHostAdd: (code, password) => ipcRenderer.invoke('paired-host-add', { code, password }),
  pairedHostSetPassword: (id, password) => ipcRenderer.invoke('paired-host-set-password', { id, password }),
  pairedHostRename: (id, name) => ipcRenderer.invoke('paired-host-rename', { id, name }),
  pairedHostTryAgain: (id) => ipcRenderer.invoke('paired-host-try-again', { id }),
  pairedHostForget: (id) => ipcRenderer.invoke('paired-host-forget', { id }),
  pairedHostsSubscribe: (opts) => ipcRenderer.invoke('paired-hosts-subscribe', opts),
  pairedHostRawWrite: (key, data) => ipcRenderer.invoke('paired-host-raw-write', { key, data }),
  pairedHostRawClose: (key) => ipcRenderer.invoke('paired-host-raw-close', { key }),
  pairedHostFwDownload: (key) => ipcRenderer.invoke('paired-host-fw-download', { key }),
  pairedHostFwDevices: (key) => ipcRenderer.invoke('paired-host-fw-devices', { key }),
  pairedHostFwUpload: (key, device) => ipcRenderer.invoke('paired-host-fw-upload', { key, device }),
  pairedHostsSites: () => ipcRenderer.invoke('paired-hosts-sites', {}),
  pairedHostsSiteSchematic: (site) => ipcRenderer.invoke('paired-hosts-site-schematic', { site }),
  pairedHostsSetSiteSchematic: (site, nodes, connections) => ipcRenderer.invoke('paired-hosts-set-site-schematic', { site, nodes, connections }),
  pairedHostSetSite: (id, site) => ipcRenderer.invoke('paired-host-set-site', { id, site }),
  pairedHostsSetSiteItem: (site, item) => ipcRenderer.invoke('paired-hosts-set-site-item', { site, item }),
  pairedHostsRemoveSiteItem: (site, item) => ipcRenderer.invoke('paired-hosts-remove-site-item', { site, item }),
  pairedHostsRemoveSite: (id) => ipcRenderer.invoke('paired-hosts-remove-site', { id }),
  pairedHostsRenameSite: (id, name) => ipcRenderer.invoke('paired-hosts-rename-site', { id, name }),
  onPairedHostsEvent: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('paired-hosts-event', listener);
    return () => ipcRenderer.removeListener('paired-hosts-event', listener);
  },

  // Native menu action relay
  onMenuAction: (channel, callback) => {
    const MENU_CHANNELS = [
      'menu-sv-save', 'menu-sv-new-ws', 'menu-sv-workspaces',
      'menu-sv-import-ws', 'menu-sv-export-ws',
      'menu-sv-undo', 'menu-sv-redo', 'menu-sv-fit',
      'menu-sv-zoom-in', 'menu-sv-zoom-out',
      'menu-sv-delete', 'menu-sv-clear', 'menu-sv-lock',
      'menu-sv-log-toggle', 'menu-sv-log-folder',
      'menu-check-updates', 'menu-settings-open', 'menu-add-swr-card',
      'menu-a11y-speech-toggle', 'menu-a11y-tone-toggle', 'menu-a11y-speak-now', 'menu-a11y-describe-meter', 'menu-a11y-peak-hold',
      'menu-a11y-range-cycle', 'menu-a11y-metric-cycle', 'menu-a11y-meter-next', 'menu-a11y-meter-prev', 'menu-a11y-meter-select',
    ];
    if (!MENU_CHANNELS.includes(channel)) return;
    const listener = (_event, ...args) => callback(...args);
    ipcRenderer.on(channel, listener);
    return () => ipcRenderer.removeListener(channel, listener);
  },

  // Remove listeners — restricted to known safe channels
  removeAllListeners: (channel) => {
    const ALLOWED_CHANNELS = [
      'serial-data', 'meters-event', 'paired-hosts-event', 'sites-event', 'upload-progress', 'update-available', 'update-not-available',
      'update-error', 'update-download-progress', 'update-downloaded',
      'menu-sv-save', 'menu-sv-new-ws', 'menu-sv-workspaces',
      'menu-sv-import-ws', 'menu-sv-export-ws',
      'menu-sv-undo', 'menu-sv-redo', 'menu-sv-fit',
      'menu-sv-zoom-in', 'menu-sv-zoom-out',
      'menu-sv-delete', 'menu-sv-clear', 'menu-sv-lock',
      'menu-sv-log-toggle', 'menu-sv-log-folder',
      'menu-check-updates', 'menu-settings-open', 'menu-add-swr-card',
      'menu-a11y-speech-toggle', 'menu-a11y-tone-toggle', 'menu-a11y-speak-now', 'menu-a11y-describe-meter', 'menu-a11y-peak-hold',
      'menu-a11y-range-cycle', 'menu-a11y-metric-cycle', 'menu-a11y-meter-next', 'menu-a11y-meter-prev', 'menu-a11y-meter-select',
      'accessibility-support-changed',
    ];
    if (ALLOWED_CHANNELS.includes(channel)) {
      ipcRenderer.removeAllListeners(channel);
    }
  }
});
