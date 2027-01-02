const { app, BrowserWindow, ipcMain, dialog, shell, Menu, safeStorage } = require('electron');
const { autoUpdater } = require('electron-updater');
const path = require('path');
const { execFile } = require('child_process');
const fs = require('fs');
const dwmCore = require('dwm-core');
const os = require('os');
const { resolveDfuUtilPath } = require('./lib/dfu-path');
const { normalizeUpdateChannel, resolveAllowPrerelease } = require('./lib/update-channel');
const { describeInstallError, describeDebFailure } = require('./lib/update-install-error');
const { installDeb } = require('./lib/linux-deb-install');
const { AppCore } = require('./lib/core/app-core');
const { RemoteAccessService } = require('./lib/remote-access');
const { createRemoteApp, DEFAULT_PORT: NETWORK_DEFAULT_PORT } = require('./lib/web/remote-app');

// Disable GPU acceleration IMMEDIATELY when requested.
// This must be done before app.whenReady().
const shouldDisableGpu =
  process.argv.includes('--safe-mode') ||
  process.argv.includes('--disable-gpu') ||
  process.env.DWM_DISABLE_GPU === '1';

if (shouldDisableGpu) {
  console.log('GPU acceleration disabled by startup configuration');
  app.disableHardwareAcceleration();
  // Also set additional Chromium flags for complete GPU disable
  app.commandLine.appendSwitch('--disable-gpu');
  app.commandLine.appendSwitch('--disable-gpu-compositing');
  app.commandLine.appendSwitch('--disable-gpu-rasterization');
  app.commandLine.appendSwitch('--disable-gpu-sandbox');
  app.commandLine.appendSwitch('--disable-software-rasterizer');
}

// Add additional GPU-related safeguards for Windows builds
if (process.platform === 'win32') {
  // Disable problematic GPU features that might cause missing DLL issues
  app.commandLine.appendSwitch('--disable-gpu-sandbox');
  app.commandLine.appendSwitch('--disable-software-rasterizer');
  app.commandLine.appendSwitch('--ignore-gpu-blacklist');
  app.commandLine.appendSwitch('--disable-gpu-compositing');
}

// Keep a global reference of the window object
let mainWindow;

let updateCheckStarted = false;
let updateInstallInProgress = false;
// Set while install-update is inside quitAndInstall(): an error then belongs to that
// install and is answered there, not reported as a failed update check.
let installErrorSink = null;
let updateDownloadedReady = false;

function isMacAppInstalledInApplications() {
  if (process.platform !== 'darwin') return true;

  const execPath = process.execPath || '';
  const homeApps = path.join(os.homedir(), 'Applications') + path.sep;
  return execPath.startsWith('/Applications/') || execPath.startsWith(homeApps);
}

function getMacCodeSignatureStatus() {
  return new Promise((resolve) => {
    if (process.platform !== 'darwin') {
      resolve({ valid: true, reason: 'not-macos' });
      return;
    }

    // app.getPath('exe') resolves to .../DWM Control.app/Contents/MacOS/DWM Control
    const exePath = app.getPath('exe');
    const appBundlePath = path.resolve(exePath, '..', '..', '..');

    execFile('codesign', ['-dv', '--verbose=4', appBundlePath], (error, stdout, stderr) => {
      if (error) {
        resolve({
          valid: false,
          reason: 'codesign-command-failed',
          details: (stderr || stdout || error.message || '').trim()
        });
        return;
      }

      // `codesign -dv` writes metadata to stderr on success.
      const details = String(stderr || stdout || '').trim();
      const hasSignatureMetadata = /Authority=|TeamIdentifier=|Identifier=/.test(details);

      if (!hasSignatureMetadata) {
        resolve({ valid: false, reason: 'signature-metadata-missing', details });
        return;
      }

      resolve({ valid: true, reason: 'ok', details });
    });
  });
}

// Configure auto-updater (only check in production)
if (app.isPackaged && process.env.NODE_ENV !== 'development') {
  // Manual UI flow handles update download/install actions.
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = false;
}

// Auto-updater event handlers
// Update channel preference (null = stable only; betas require an explicit opt-in).
let updateChannel = null;
function applyUpdateChannel(channel) {
  updateChannel = normalizeUpdateChannel(channel);
  try {
    autoUpdater.allowPrerelease = resolveAllowPrerelease(updateChannel, app.getVersion());
  } catch (err) {
    console.warn('Could not apply update channel:', err?.message || err);
  }
}
// electron-updater defaults allowPrerelease to true on a pre-release install; apply the
// stable-only default now so a check that runs before the renderer pushes its saved
// preference never offers a beta.
applyUpdateChannel(null);

autoUpdater.on('checking-for-update', () => {
  console.log('Checking for update...');
});

autoUpdater.on('update-available', (info) => {
  console.log('Update available.');
  // Send to renderer process
  if (mainWindow) {
    mainWindow.webContents.send('update-available', info);
  }
});

autoUpdater.on('update-not-available', (info) => {
  console.log('Update not available.');
  updateDownloadedReady = false;
  if (mainWindow) {
    mainWindow.webContents.send('update-not-available');
  }
});

autoUpdater.on('error', (err) => {
  console.log('Error in auto-updater. ' + err);
  if (installErrorSink) {
    installErrorSink(err);
    return;
  }
  const msg = err?.message || String(err || 'Unknown updater error');

  if (msg.includes('Could not get code signature for running application')) {
    updateInstallInProgress = false;
    updateDownloadedReady = false;
  }

  if (mainWindow) {
    // Handle the case where no update metadata is available (normal when up-to-date)
    if (msg.includes('latest-mac.yml') || msg.includes('latest.yml')) {
      // Don't send an error for this case - it means no updates are available
      mainWindow.webContents.send('update-not-available');
      return;
    }
    
    // Handle actual errors
    let userMessage = 'Update check failed';
    
    if (msg.includes('Could not get code signature for running application')) {
      userMessage = 'Install failed: this app build is not signed for macOS auto-update. Install a signed release build and try again.';
    } else if (msg.includes('404') || msg.includes('HttpError')) {
      userMessage = 'Update server not available';
    } else if (msg.includes('network') || msg.includes('ENOTFOUND')) {
      userMessage = 'Network error - check internet connection';
    } else if (msg.includes('rate limit')) {
      userMessage = 'Too many requests - try again later';
    }
    
    mainWindow.webContents.send('update-error', userMessage);
  }
});

autoUpdater.on('download-progress', (progressObj) => {
  let log_message = "Download speed: " + progressObj.bytesPerSecond;
  log_message = log_message + ' - Downloaded ' + progressObj.percent + '%';
  log_message = log_message + ' (' + progressObj.transferred + "/" + progressObj.total + ')';
  console.log(log_message);
  
  if (mainWindow) {
    mainWindow.webContents.send('update-download-progress', progressObj);
  }
});

autoUpdater.on('update-downloaded', (info) => {
  console.log('Update downloaded');
  updateDownloadedReady = true;
  if (mainWindow) {
    mainWindow.webContents.send('update-downloaded');
  }
});

autoUpdater.on('before-quit-for-update', () => {
  console.log('Updater is quitting to install update...');
  updateInstallInProgress = true;
});

function createWindow() {
  // Create the browser window with modern styling
  mainWindow = new BrowserWindow({
    width: 2400,
    height: 1000,
    minWidth: 280,
    minHeight: 200,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      enableRemoteModule: false,
      preload: path.join(__dirname, 'preload.js'),
      // Additional security and compatibility settings
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false
    },
    icon: path.join(__dirname, 'assets', 'icon.png'),
    titleBarStyle: 'default',
    show: false // Don't show until ready
  });

  // Load the index.html file
  mainWindow.loadFile('index.html');

  // Show window when ready to prevent visual flash
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
    
    // Bring to front on macOS
    if (process.platform === 'darwin') {
      mainWindow.moveTop();
    }
    
    // Check for updates once after startup (skip in development)
    if (!updateCheckStarted) {
      updateCheckStarted = true;
      // The renderer sends its update channel preference during init, well inside this 3 s.
      setTimeout(() => {
        if (process.env.NODE_ENV !== 'development' && app.isPackaged) {
          autoUpdater.checkForUpdates().catch((err) => {
            console.warn('Startup update check failed:', err?.message || err);
          });
        }
      }, 3000);
    }
  });

  // Handle window closed
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Keep DevTools opt-in to avoid noisy Chromium protocol warnings in normal runs.
  if (process.env.DWM_OPEN_DEVTOOLS === '1') {
    mainWindow.webContents.openDevTools();
  }
  
  // Handle any renderer process crashes gracefully
  mainWindow.webContents.on('crashed', (event, killed) => {
    console.error('Renderer process crashed:', { killed });
    // Optionally restart the window or show an error dialog
    dialog.showMessageBox(mainWindow, {
      type: 'error',
      title: 'Application Error',
      message: 'The application has crashed. Please restart the application.',
      buttons: ['OK']
    });
  });
}

// ─── Shared core ────────────────────────────────────────────────────────────
// Meter ports, firmware updates, Site View storage and the De-Embed maths live in
// lib/core so the desktop window and browsers on the network (lib/web) run the same
// code. This window is one client of that core, named LOCAL_CLIENT.

const LOCAL_CLIENT = 'local';
let core = null;
let network = null;

function sendToWindow(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getCore() {
  if (!core) {
    core = new AppCore({
      dwmCore,
      userDataDir: app.getPath('userData'),
      documentsDir: app.getPath('documents'),
      homeDir: os.homedir(),
      appDir: __dirname,
      appVersion: app.getVersion(),
      getDfuUtilPath,
      onRecentChanged: () => buildAppMenu(), // refresh menu
      log: (message) => console.log(message),
    });
    core.attachClient(LOCAL_CLIENT, { isLocal: true, send: sendToWindow });
  }
  return core;
}

// The desktop window is trusted: no remote permission checks apply to it.
const localContext = {
  clientId: LOCAL_CLIENT,
  remote: false,
  getPermissions: () => null,
  send: sendToWindow,
};

// This computer reads its own meters, whether or not a window or browser is watching.
function startHostPolling() {
  getCore().setHostPolling(true).catch((error) => console.error('Could not start reading the meters:', error));
}

// Demo mode belongs to the host computer: only this window can change it.
ipcMain.handle('meters-set-demo', async (_event, on) => {
  try {
    return { success: true, demo: getCore().setHostDemo(on === true) };
  } catch (error) {
    return { success: false, error: error.message };
  }
});

// Channels the window shares with network clients; lib/core/app-core.js implements them.
const SHARED_CHANNELS = [
  'check-winusb-driver', 'get-dfu-devices', 'upload-firmware', 'get-file-stats',
  'download-latest-firmware', 'get-latest-firmware-version',
  'get-serial-ports', 'open-serial-port', 'close-serial-port', 'write-serial',
  'polynomial-regression',
  'sv-ws-list', 'sv-ws-save', 'sv-ws-load', 'sv-ws-delete', 'sv-ws-rename', 'sv-ws-duplicate',
  'sv-log-get-dir', 'sv-log-open', 'sv-log-row', 'sv-log-close',
  'get-app-version',
  'meters-subscribe', 'meters-unsubscribe', 'meters-set-rate', 'meter-refresh', 'meter-set-config',
  'meter-rename', 'meter-save', 'meter-identify', 'meter-restart', 'meter-enter-dfu', 'meter-connect', 'meter-disconnect',
  'sites-list', 'site-put', 'site-remove',
];
for (const channel of SHARED_CHANNELS) {
  ipcMain.handle(channel, (_event, ...args) => {
    // A request that names a Meter of another Meter Host goes to that Meter Host
    // (lib/core/host-links.js). Only this window's requests are looked at here: a browser
    // or phone reaches the core directly, and so only this computer's own Meters.
    if (hostLinks && hostLinks.handles(channel, args[0])) return hostLinks.request(channel, args[0]);
    return getCore().invoke(channel, localContext, ...args);
  });
}

// This method will be called when Electron has finished initialization
function buildAppMenu() {
  const isMac = process.platform === 'darwin';

  const sendToFocusedWindow = (channel, ...args) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    if (win) win.webContents.send(channel, ...args);
  };

  const template = [
    // ── macOS application menu ────────────────────────────────────────────
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Settings…',
          accelerator: 'CmdOrCtrl+,',
          click() { sendToFocusedWindow('menu-settings-open'); },
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),

    // ── File ──────────────────────────────────────────────────────────────
    {
      label: 'File',
      submenu: [
        ...(!isMac ? [{
          label: 'Settings…',
          accelerator: 'CmdOrCtrl+,',
          click() { sendToFocusedWindow('menu-settings-open'); },
        }, { type: 'separator' }] : []),
        {
          label: 'New Workspace',
          accelerator: 'CmdOrCtrl+N',
          click() { sendToFocusedWindow('menu-sv-new-ws'); },
        },
        {
          label: 'Open Workspaces…',
          accelerator: 'CmdOrCtrl+Shift+O',
          click() { sendToFocusedWindow('menu-sv-workspaces'); },
        },
        {
          label: 'Save Workspace',
          accelerator: 'CmdOrCtrl+S',
          click() { sendToFocusedWindow('menu-sv-save'); },
        },
        { type: 'separator' },
        {
          label: 'Import Workspace from File…',
          click() { sendToFocusedWindow('menu-sv-import-ws'); },
        },
        {
          label: 'Export Workspace to File…',
          click() { sendToFocusedWindow('menu-sv-export-ws'); },
        },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit' },
      ],
    },

    // ── Edit ──────────────────────────────────────────────────────────────
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' },
        { type: 'separator' },
        {
          label: 'Delete Selected',
          click() { sendToFocusedWindow('menu-sv-delete'); },
        },
        {
          label: 'Clear All',
          click() { sendToFocusedWindow('menu-sv-clear'); },
        },
        { type: 'separator' },
        {
          label: 'Lock Workspace',
          click() { sendToFocusedWindow('menu-sv-lock'); },
        },
        { type: 'separator' },
        {
          label: 'Add SWR / Return Loss Card',
          accelerator: 'CmdOrCtrl+Shift+W',
          click() { sendToFocusedWindow('menu-add-swr-card'); },
        },
      ],
    },

    // ── View ──────────────────────────────────────────────────────────────
    {
      label: 'View',
      submenu: [
        {
          label: 'Fit to Screen',
          accelerator: 'CmdOrCtrl+Shift+F',
          click() { sendToFocusedWindow('menu-sv-fit'); },
        },
        {
          label: 'Zoom In',
          accelerator: 'CmdOrCtrl+=',
          click() { sendToFocusedWindow('menu-sv-zoom-in'); },
        },
        {
          label: 'Zoom Out',
          accelerator: 'CmdOrCtrl+-',
          click() { sendToFocusedWindow('menu-sv-zoom-out'); },
        },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },

    // ── Logging ───────────────────────────────────────────────────────────
    {
      label: 'Logging',
      submenu: [
        {
          label: 'Toggle Data Logging',
          accelerator: 'CmdOrCtrl+Shift+L',
          click() { sendToFocusedWindow('menu-sv-log-toggle'); },
        },
        { type: 'separator' },
        {
          label: 'Change Log Save Folder…',
          click() { sendToFocusedWindow('menu-sv-log-folder'); },
        },
      ],
    },

    // ── Accessibility ─────────────────────────────────────────────────────
    {
      label: 'Accessibility',
      submenu: [
        {
          label: 'Toggle Spoken Readouts',
          accelerator: 'CmdOrCtrl+Shift+S',
          click() { sendToFocusedWindow('menu-a11y-speech-toggle'); },
        },
        {
          label: 'Toggle Tuning Tone',
          accelerator: 'CmdOrCtrl+Shift+T',
          click() { sendToFocusedWindow('menu-a11y-tone-toggle'); },
        },
        {
          label: 'Speak Reading Now',
          accelerator: 'CmdOrCtrl+Shift+R',
          click() { sendToFocusedWindow('menu-a11y-speak-now'); },
        },
        {
          label: 'Describe Focused Meter',
          accelerator: 'CmdOrCtrl+Shift+D',
          click() { sendToFocusedWindow('menu-a11y-describe-meter'); },
        },
        {
          label: 'Toggle Peak Hold',
          accelerator: 'CmdOrCtrl+Shift+P',
          click() { sendToFocusedWindow('menu-a11y-peak-hold'); },
        },
        {
          label: 'Cycle Range (1x / 2x / 4x)',
          accelerator: 'CmdOrCtrl+Shift+M',
          click() { sendToFocusedWindow('menu-a11y-range-cycle'); },
        },
        {
          label: 'Cycle Readout Metric',
          accelerator: 'CmdOrCtrl+Shift+A',
          click() { sendToFocusedWindow('menu-a11y-metric-cycle'); },
        },
        { type: 'separator' },
        {
          label: 'Next Meter',
          accelerator: 'CmdOrCtrl+Shift+Right',
          click() { sendToFocusedWindow('menu-a11y-meter-next'); },
        },
        {
          label: 'Previous Meter',
          accelerator: 'CmdOrCtrl+Shift+Left',
          click() { sendToFocusedWindow('menu-a11y-meter-prev'); },
        },
        {
          label: 'Select Meter',
          submenu: [
            {
              label: 'Meter 1',
              accelerator: 'CmdOrCtrl+Shift+1',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 1); },
            },
            {
              label: 'Meter 2',
              accelerator: 'CmdOrCtrl+Shift+2',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 2); },
            },
            {
              label: 'Meter 3',
              accelerator: 'CmdOrCtrl+Shift+3',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 3); },
            },
            {
              label: 'Meter 4',
              accelerator: 'CmdOrCtrl+Shift+4',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 4); },
            },
            {
              label: 'Meter 5',
              accelerator: 'CmdOrCtrl+Shift+5',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 5); },
            },
            {
              label: 'Meter 6',
              accelerator: 'CmdOrCtrl+Shift+6',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 6); },
            },
            {
              label: 'Meter 7',
              accelerator: 'CmdOrCtrl+Shift+7',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 7); },
            },
            {
              label: 'Meter 8',
              accelerator: 'CmdOrCtrl+Shift+8',
              click() { sendToFocusedWindow('menu-a11y-meter-select', 8); },
            },
          ],
        },
      ],
    },

    // ── Window ────────────────────────────────────────────────────────────
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        isMac ? { role: 'zoom' } : { role: 'maximize' },
        ...(isMac ? [
          { type: 'separator' },
          { role: 'front' },
        ] : []),
      ],
    },

    // ── Help ──────────────────────────────────────────────────────────────
    {
      role: 'help',
      submenu: [
        {
          label: 'Check for Updates',
          click() { sendToFocusedWindow('menu-check-updates'); },
        },
        { type: 'separator' },
        {
          label: 'DWM Control on GitHub',
          click() { shell.openExternal('https://github.com/SteamingCoax/DWM-Control'); },
        },
      ],
    },
  ];

  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('accessibility-support-changed', (_event, enabled) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('accessibility-support-changed', enabled);
  }
});

app.whenReady().then(() => {
  getCore().siteView.getRecent();
  buildAppMenu();
  startHostPolling();
  startNetworkAccess();
  startHostLinks();
  try {
    createWindow();
  } catch (error) {
    console.error('Failed to create window:', error);
    // Try to create a minimal window as fallback
    try {
      app.disableHardwareAcceleration();
      createWindow();
    } catch (fallbackError) {
      console.error('Fallback window creation also failed:', fallbackError);
      app.quit();
    }
  }
  
  app.on('activate', () => {
    // On macOS, re-create a window when the dock icon is clicked
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Handle app-level errors
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
});

// Quit when all windows are closed
app.on('window-all-closed', () => {
  // Single-window app: closing the window quits on every platform, including macOS,
  // so serial ports are released and the dock icon does not linger.
  app.quit();
});

// Security: Prevent new window creation
app.on('web-contents-created', (event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

// WinUSB driver installation for DFU devices (Windows only)
// Uses pnputil + an unsigned USBDevice-class INF — no catalog/signature required on Win10 1903+
const DFU_VID = '0483';
const DFU_PID = 'DF11';
const DFU_HARDWARE_ID = `USB\\VID_${DFU_VID}&PID_${DFU_PID}`;

ipcMain.handle('install-winusb-driver', async () => {
  if (process.platform !== 'win32') return { success: false, error: 'Not Windows' };

  const zadigPath = path.join(path.dirname(process.execPath), 'zadig.exe');

  if (!fs.existsSync(zadigPath)) {
    return { success: false, error: `Zadig not found at ${zadigPath}. Please reinstall DWM Control.` };
  }

  try {
    const err = await shell.openPath(zadigPath);
    if (err) return { success: false, error: err };
    return { success: true, launched: true };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// File selection dialog
ipcMain.handle('select-hex-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Select Firmware (.hex) File',
    filters: [
      { name: 'Intel Hex Files', extensions: ['hex'] },
      { name: 'All Files', extensions: ['*'] }
    ],
    properties: ['openFile']
  });
  
  if (!result.canceled && result.filePaths.length > 0) {
    return { success: true, filePath: result.filePaths[0] };
  }
  
  return { success: false };
});

// ─── Site View file I/O (routed through main to avoid macOS XPC view-bridge errors) ───

ipcMain.handle('sv-save-file', async (_event, { defaultName, content, filterName, ext }) => {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Schematic',
    defaultPath: path.join(os.homedir(), defaultName),
    filters: [{ name: filterName, extensions: [ext] }],
  });
  if (result.canceled || !result.filePath) return { success: false };
  try {
    fs.writeFileSync(result.filePath, content, 'utf8');
    getCore().siteView.addRecent(result.filePath);
    return { success: true, filePath: result.filePath };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('sv-load-file', async (_event, { filterName, ext }) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Load Schematic',
    filters: [{ name: filterName, extensions: [ext] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths.length) return { success: false };
  try {
    const filePath = result.filePaths[0];
    const content = fs.readFileSync(filePath, 'utf8');
    getCore().siteView.addRecent(filePath);
    return { success: true, content, filePath };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('sv-load-recent-file', async (_event, filePath) => {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    getCore().siteView.addRecent(filePath);
    return { success: true, content, filePath };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// ─── Workspace Browser and data logger ────────────────────────────────────
// Storage is in lib/core/site-view-store.js (shared channels above). The handlers
// here are the ones that open a native dialog on this computer.

// Change workspace folder
ipcMain.handle('sv-ws-set-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose Workspace Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return { canceled: true };
  const newDir = getCore().siteView.setWorkspacesDir(result.filePaths[0]);
  return { success: true, workspacesDir: newDir };
});

// Export a specific workspace to an arbitrary file path
ipcMain.handle('sv-ws-export-file', async (_event, { id, name }) => {
  try {
    const data = getCore().siteView.readWorkspaceDocument({ id });
    const result = await dialog.showSaveDialog(mainWindow, {
      title: 'Export Workspace',
      defaultPath: path.join(os.homedir(), (name || 'workspace') + '.svws'),
      filters: [{ name: 'Schematic Workspace', extensions: ['svws'] }],
    });
    if (result.canceled || !result.filePath) return { canceled: true };
    fs.writeFileSync(result.filePath, JSON.stringify(data), 'utf8');
    return { success: true, filePath: result.filePath };
  } catch (e) {
    return { success: false, error: e.message };
  }
});

// Import a workspace from an arbitrary file path into the workspace folder
ipcMain.handle('sv-ws-import-file', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Workspace',
    filters: [{ name: 'Schematic Workspace', extensions: ['svws'] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths.length) return { canceled: true };
  try {
    return getCore().siteView.importWorkspaceText(fs.readFileSync(result.filePaths[0], 'utf8'));
  } catch (e) {
    return { success: false, error: e.message };
  }
});

ipcMain.handle('sv-log-set-dir', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose Log Save Folder',
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || !result.filePaths.length) return { canceled: true };
  const newDir = getCore().siteView.setLogsDir(result.filePaths[0]);
  return { success: true, logsDir: newDir };
});

// Close open logs and stop serving the network on app quit so nothing is lost
app.on('before-quit', () => {
  if (core) core.siteView.closeAllLogs();
  if (network) network.dispose().catch(() => {});
  if (hostLinks) hostLinks.stop();
  if (siteExchange) siteExchange.stop();
  if (schematicExchange) schematicExchange.stop();
  if (core) core.firmware.cleanup();
});

// ─── Network access (Settings > Network) ──────────────────────────────────
// Off until the owner turns it on. The remote-access module (lib/remote-access) serves
// this same interface to browsers on the local network; lib/web/remote-app.js tells it
// about DWM Control. These handlers are only reachable from this window.

function startNetworkAccess() {
  network = new RemoteAccessService({
    app: createRemoteApp(getCore(), { staticRoot: __dirname, version: app.getVersion() }),
    dataDir: app.getPath('userData'),
    defaultPort: NETWORK_DEFAULT_PORT,
    log: (message) => console.log(message),
  });
  network.init().then(settleSites).catch((error) => console.error('Network access failed to start:', error));
}

ipcMain.handle('network-get-state', async () => (network ? network.getState() : null));
// Either can make this computer a Meter Host, or stop it being one: its Sites follow.
const thenSettleSites = async (work) => { const answer = await work; settleSites(); return answer; };
ipcMain.handle('network-update', async (_event, patch) => (network ? thenSettleSites(network.update(patch || {})) : null));
ipcMain.handle('network-set-password', async (_event, password) => (network ? thenSettleSites(network.setPassword(password)) : null));
ipcMain.handle('network-sign-out-all', async () => (network ? network.signOutAll() : null));

// ─── Paired Meter Hosts (docs/adr/0006) ───────────────────────────────────
// The other Meter Hosts this computer has been paired with. Only this window can pair,
// rename or forget one: none of these channels is in the core, so no browser or phone
// reaches them, and none of them answers with a password.

// Passwords are sealed by the operating system's keychain. On Linux without a keyring
// Electron falls back to a fixed key ('basic_text'), which protects nothing, so there the
// password is kept in memory until the app closes.
const keychain = {
  canKeep() {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      return !(process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text');
    } catch (_) {
      return false;
    }
  },
  seal: (text) => safeStorage.encryptString(text),
  open: (sealed) => safeStorage.decryptString(sealed),
};

let pairedHosts = null;
function getPairedHosts() {
  if (!pairedHosts) {
    const { PairedHosts } = require('./lib/core/paired-hosts'); // loaded when first asked for
    pairedHosts = new PairedHosts({
      dataDir: app.getPath('userData'),
      secrets: keychain,
      ownKeyPin: () => {
        const state = network ? network.getState() : null;
        const certificate = state && state.status && state.status.certificate;
        return certificate ? certificate.keyPin || null : null;
      },
    });
  }
  return pairedHosts;
}

function pairedHostsAnswer(work) {
  return async (_event, arg) => {
    try {
      return await work(getPairedHosts(), arg && typeof arg === 'object' ? arg : {});
    } catch (error) {
      console.error('Paired Meter Hosts:', error && error.message);
      return { success: false, code: 'FAILED', error: 'That did not work.' };
    }
  };
}

// This computer's connections to them (lib/core/host-links.js): made when there is a
// paired Meter Host to connect to, so a computer that has none loads none of this.
let hostLinks = null;
function getHostLinks() {
  if (!hostLinks) {
    const { HostLinks } = require('./lib/core/host-links');
    hostLinks = new HostLinks({ paired: getPairedHosts() });
    hostLinks.on('event', (payload) => sendToWindow('paired-hosts-event', payload));
    // The Sites they keep, and when one can be written to or is gone (lib/core/site-exchange.js).
    hostLinks.on('sites', (said) => getSiteExchange().hear(said.host, said.sites));
    hostLinks.on('schematics', () => settleSchematics());
    const writable = new Map(); // Meter Host id -> whether it could be handed a Site when last seen
    const reached = new Map();  // Meter Host id -> whether it was connected when last seen
    hostLinks.on('event', (payload) => {
      const exchange = getSiteExchange();
      if (payload.type === 'hosts') exchange.lostExcept(payload.hosts.map((host) => host.id));
      if (payload.type !== 'host' || !payload.host) return;
      const { id, state, permissions } = payload.host;
      const can = state === 'connected' && Boolean(permissions && permissions.sites);
      if (state !== 'connected') exchange.lost(id);
      // Only when it becomes writable: a Meter Host says many things that change nothing here.
      if (can && !writable.get(id)) settleSites();
      else if (state === 'connected' && !reached.get(id)) settleSchematics(); // one that may only be read
      writable.set(id, can);
      reached.set(id, state === 'connected');
    });
    hostLinks.start();
  }
  return hostLinks;
}

function startHostLinks() {
  try {
    if (getPairedHosts().list().hosts.length) getHostLinks();
  } catch (error) {
    console.error('Paired Meter Hosts:', error && error.message);
  }
}

// After the list or a password changed: connect, reconnect or let go.
function pairedHostsChanged(answer, retry = null) {
  if (answer && answer.success) getHostLinks().sync({ retry });
  return answer;
}

ipcMain.handle('paired-hosts-list', pairedHostsAnswer((hosts) => hosts.list()));
ipcMain.handle('paired-host-read-code', pairedHostsAnswer((hosts, { code }) => hosts.readCode(code)));
ipcMain.handle('paired-host-look-at', pairedHostsAnswer((hosts, { address, port }) => hosts.lookAtAddress(address, port)));
ipcMain.handle('paired-host-add', pairedHostsAnswer(async (hosts, { code, password }) => {
  const answer = await hosts.pair(code, password);
  return pairedHostsChanged(answer, answer.success ? answer.host.id : null);
}));
ipcMain.handle('paired-host-set-password', pairedHostsAnswer(async (hosts, { id, password }) => pairedHostsChanged(await hosts.setPassword(id, password), id)));
ipcMain.handle('paired-host-rename', pairedHostsAnswer((hosts, { id, name }) => pairedHostsChanged(hosts.rename(id, name))));
// Try again now: the button on a Meter Host's heading while it is out of reach.
ipcMain.handle('paired-host-try-again', pairedHostsAnswer((hosts, { id }) => (hosts.list().hosts.some((host) => host.id === id) ? getHostLinks().tryAgain(id) : { success: false, code: 'NO_HOST', error: 'That Meter Host is not paired.' })));
// Forgetting is about this computer only: a Site that names the Meter Host still does,
// for everyone it is shared with, and shows it here as not paired.
ipcMain.handle('paired-host-forget', pairedHostsAnswer((hosts, { id }) => pairedHostsChanged(hosts.forget(id))));

// A raw command and the steps of a firmware update for a Meter of another Meter Host
// (ACTIONS in lib/core/host-links.js). The key says which Meter Host; its own switches decide.
const hostAction = (action) => pairedHostsAnswer((_hosts, arg) => (hostLinks ? hostLinks.act(action, arg) : { success: false, code: 'NO_HOST', error: 'That Meter Host is not paired.' }));
ipcMain.handle('paired-host-raw-write', hostAction('raw-write'));
ipcMain.handle('paired-host-raw-close', hostAction('raw-close'));
ipcMain.handle('paired-host-fw-download', hostAction('fw-download'));
ipcMain.handle('paired-host-fw-devices', hostAction('fw-devices'));
ipcMain.handle('paired-host-fw-upload', hostAction('fw-upload'));

// The Sites this window groups Meter Hosts into (lib/core/local-sites.js): a local file,
// kept in step with the Meter Hosts the Sites name.
let localSites = null;
function getLocalSites() {
  if (!localSites) {
    const { LocalSites } = require('./lib/core/local-sites');
    localSites = new LocalSites({ userDataDir: app.getPath('userData') });
  }
  return localSites;
}

// Keeps those Sites in step with the Meter Hosts they name: the paired ones, and this
// computer's own record for phones while it is a Meter Host (docs/adr/0005).
let siteExchange = null;
function getSiteExchange() {
  if (!siteExchange) {
    const { SiteExchange } = require('./lib/core/site-exchange');
    siteExchange = new SiteExchange({
      local: getLocalSites(),
      peers: () => (hostLinks ? hostLinks.sitePeers() : []),
      self: () => {
        const own = thisMeterHost();
        if (!own) return null;
        // What a phone put there is checked like anything another Meter Host says.
        const { sites: checked } = require('./lib/core/host-data');
        return {
          id: own.k,
          list: () => checked(getCore().keptSites()),
          send: async (entry) => {
            const answer = getCore().keepSite(entry);
            const [site] = checked([answer.site]);
            return answer.success ? { success: true } : { success: false, ...(site ? { site } : {}) };
          },
        };
      },
    });
    siteExchange.on('changed', () => {
      sendToWindow('paired-hosts-event', { type: 'sites', ...sitesAnswer({ success: true }) });
      settleSchematics(); // a Site that came or went takes its schematic with it
    });
    getCore().onSitesChanged = settleSites; // a phone changed a Site kept on this computer
  }
  return siteExchange;
}

function settleSites() {
  try {
    getSiteExchange().settle().then(settleSchematics, (error) => console.error('Sites:', error && error.message));
  } catch (error) {
    console.error('Sites:', error && error.message);
  }
}

// The schematic of each Site (lib/core/site-schematics.js): this window's copies, kept
// in step with the Meter Hosts the Site names by lib/core/schematic-exchange.js.
let localSchematics = null;
function getLocalSchematics() {
  if (!localSchematics) {
    const { SiteSchematics } = require('./lib/core/site-schematics');
    localSchematics = new SiteSchematics({ userDataDir: app.getPath('userData'), fileName: 'site-schematics.json', local: true });
  }
  return localSchematics;
}

let schematicExchange = null;
function getSchematicExchange() {
  if (!schematicExchange) {
    const { SchematicExchange } = require('./lib/core/schematic-exchange');
    const checked = require('./lib/core/host-data');
    schematicExchange = new SchematicExchange({
      local: getLocalSchematics(),
      sites: () => getLocalSites().list(),
      peers: () => {
        const peers = hostLinks ? hostLinks.schematicPeers() : [];
        const own = thisMeterHost();
        // This computer's own record: what a phone put there is checked like anything another Meter Host says.
        if (own) {
          peers.push({
            id: own.k,
            list: async () => checked.schematicVersions(getCore().keptSchematics()),
            get: async (site) => checked.schematic(getCore().keptSchematic(site)),
            send: async (schematic) => getCore().keepSchematic(schematic),
          });
        }
        return peers;
      },
    });
    schematicExchange.on('changed', ({ site }) => sendToWindow('paired-hosts-event', { type: 'schematic', site }));
    getCore().onSchematicsChanged = settleSchematics; // a phone changed one kept on this computer
  }
  return schematicExchange;
}

function settleSchematics() {
  try {
    getSchematicExchange().settle().catch((error) => console.error('Site schematics:', error && error.message));
  } catch (error) {
    console.error('Site schematics:', error && error.message);
  }
}

// This computer as a Meter Host, as its own pairing code describes it; null while it is
// not set to be one (network access off, or not encrypted).
function thisMeterHost() {
  const state = network ? network.getState() : null;
  const pairing = state && state.status && state.status.pairing;
  if (!pairing || !pairing.code) return null;
  try {
    const { parsePairingCode } = require('./lib/host-client');
    const code = parsePairingCode(pairing.code, { scheme: 'dwmcontrol', fallbackName: 'This computer' });
    return { k: code.keyPin, p: code.port, a: code.addresses, n: code.name };
  } catch (_) {
    return null;
  }
}

// One of the Meter Hosts this window knows, as a Site names it: this computer, a paired
// one, or one that a Site already names (so that it can be taken out again).
function meterHostFor(hosts, id) {
  const own = thisMeterHost();
  if (own && own.k === id) return own;
  const paired = typeof id === 'string' ? hosts.get(id) : null;
  if (paired) return { k: paired.keyPin, p: paired.port, a: paired.addresses, n: paired.name };
  return getLocalSites().list().flatMap((site) => site.hosts).find((host) => host.k === id) || null;
}

const sitesAnswer = (answer) => {
  const own = thisMeterHost();
  return { ...answer, sites: getLocalSites().list(), self: own ? { id: own.k, name: own.n } : null };
};
ipcMain.handle('paired-hosts-sites', pairedHostsAnswer(() => sitesAnswer({ success: true })));
ipcMain.handle('paired-host-set-site', pairedHostsAnswer((hosts, { id, site }) => {
  const host = meterHostFor(hosts, id);
  if (!host) return { success: false, code: 'NO_HOST', error: 'That Meter Host is not paired.' };
  const target = site && typeof site === 'object' ? (typeof site.id === 'string' ? { id: site.id } : { name: site.name }) : null;
  const answer = sitesAnswer(getLocalSites().place(host, target));
  settleSites();
  return answer;
}));
ipcMain.handle('paired-hosts-rename-site', pairedHostsAnswer((_hosts, { id, name }) => {
  const answer = sitesAnswer(getLocalSites().rename(id, name));
  settleSites();
  return answer;
}));
// What compares two Meters, kept in a Site so that it is the same on every device.
ipcMain.handle('paired-hosts-set-site-item', pairedHostsAnswer((hosts, { site, item }) => {
  const src = item && typeof item === 'object' ? item : {};
  if (src.kind !== 'swr' && src.kind !== 'gain') return { success: false, code: 'BAD_REQUEST', error: 'Not a comparison.' };
  const answer = getLocalSites().putItem(site, src, (k) => meterHostFor(hosts, k));
  settleSites();
  return { ...sitesAnswer(answer), ...(answer.item ? { item: answer.item } : {}) };
}));
ipcMain.handle('paired-hosts-remove-site-item', pairedHostsAnswer((_hosts, { site, item }) => {
  const answer = sitesAnswer(getLocalSites().removeItem(site, item));
  settleSites();
  return answer;
}));
// The schematic of a Site, for the Schematic tab: read, and replaced by what this window drew.
const liveSite = (id) => (typeof id === 'string' ? getLocalSites().list().find((site) => site.id === id.toUpperCase()) : null) || null;
ipcMain.handle('paired-hosts-site-schematic', pairedHostsAnswer((_hosts, { site }) => {
  const kept = liveSite(site);
  if (!kept) return { success: false, code: 'NO_SITE', error: 'That site is no longer there.' };
  return { success: true, schematic: getLocalSchematics().get(kept.id) };
}));
ipcMain.handle('paired-hosts-set-site-schematic', pairedHostsAnswer((_hosts, { site, nodes, connections }) => {
  const kept = liveSite(site);
  if (!kept) return { success: false, code: 'NO_SITE', error: 'That site is no longer there.' };
  const local = getLocalSchematics();
  const before = local.list().find((entry) => entry.site === kept.id);
  const now = Date.now();
  const version = before ? { rev: before.rev + 1, at: Math.max(before.at + 1, now) } : { rev: 1, at: now };
  const answer = local.put({ site: kept.id, ...version, nodes, connections }, { known: () => true, made: true });
  if (!answer.success) {
    return { success: false, code: answer.code, error: answer.code === 'BAD_REQUEST' ? 'This drawing cannot be kept in a site: it is too large, or a part of it cannot be shared.' : answer.error };
  }
  settleSchematics();
  return { success: true, schematic: answer.schematic };
}));
ipcMain.handle('paired-hosts-remove-site', pairedHostsAnswer((_hosts, { id }) => {
  const answer = sitesAnswer(getLocalSites().remove(id));
  settleSites();
  return answer;
}));
// What the paired Meter Hosts last said, for a window that starts watching. Changes
// follow as 'paired-hosts-event' messages.
ipcMain.handle('paired-hosts-subscribe', pairedHostsAnswer((hosts, { historyMs }) => (
  hosts.list().hosts.length ? getHostLinks().snapshot({ historyMs }) : { success: true, hosts: [] }
)));

// Helper functions
function getDfuUtilPath() {
  // Use the same reliable development detection as the auto-updater
  const isExplicitDev = process.env.NODE_ENV === 'development';
  const isRunningFromSource = !app.isPackaged;
  const isDev = isExplicitDev && isRunningFromSource;

  let basePath;
  if (isDev) {
    basePath = __dirname;
  } else {
    // For packaged apps, try multiple possible paths
    basePath = process.resourcesPath || path.dirname(process.execPath);
  }

  console.log('getDfuUtilPath - isExplicitDev:', isExplicitDev);
  console.log('getDfuUtilPath - isRunningFromSource:', isRunningFromSource);
  console.log('getDfuUtilPath - isDev:', isDev);
  console.log('getDfuUtilPath - basePath:', basePath);
  console.log('getDfuUtilPath - __dirname:', __dirname);
  console.log('getDfuUtilPath - process.resourcesPath:', process.resourcesPath);
  console.log('getDfuUtilPath - process.execPath:', process.execPath);
  console.log('getDfuUtilPath - app.isPackaged:', app.isPackaged);

  return resolveDfuUtilPath({
    platform: process.platform,
    arch: process.arch,
    isDev,
    basePath,
    exists: fs.existsSync,
    chmod: fs.chmodSync,
    log: console.log,
  });
}

// IPC handlers for manual update checking
ipcMain.handle('set-update-channel', (_e, channel) => {
  applyUpdateChannel(channel);
  return { channel: updateChannel, allowPrerelease: autoUpdater.allowPrerelease };
});

ipcMain.handle('get-update-channel', () => ({
  channel: updateChannel,
  allowPrerelease: resolveAllowPrerelease(updateChannel, app.getVersion()),
  version: app.getVersion(),
}));

ipcMain.handle('check-for-updates', async () => {
  try {
    updateDownloadedReady = false;

    // Simple and reliable development mode detection
    // Only consider it development if explicitly set or if running from source
    const isExplicitDev = process.env.NODE_ENV === 'development';
    const isRunningFromSource = !app.isPackaged;
    
    console.log('Update check debug info:', {
      NODE_ENV: process.env.NODE_ENV,
      isPackaged: app.isPackaged,
      isExplicitDev: isExplicitDev,
      isRunningFromSource: isRunningFromSource,
      execPath: process.execPath
    });
    
    // Only skip update checks if explicitly in development AND running from source
    if (isExplicitDev && isRunningFromSource) {
      console.log('Development mode: Simulating update check');
      return { 
        success: true, 
        updateInfo: null,
        message: 'Development mode: Update checking is disabled'
      };
    }
    
    console.log('Production mode: Checking for real updates');
    const result = await autoUpdater.checkForUpdates();
    return { success: true, updateInfo: result };
  } catch (error) {
    console.error('Update check error:', error);
    
    // Handle the case where no update metadata is available (normal when up-to-date)
    if (error.message.includes('latest-mac.yml') || error.message.includes('latest.yml')) {
      return { 
        success: true, 
        updateInfo: null, 
        noUpdates: true,
        message: 'You have the latest version'
      };
    }
    
    // Handle actual errors
    let userMessage = 'Failed to check for updates';
    
    if (error.message.includes('404') || error.message.includes('HttpError')) {
      userMessage = 'Update server not available - please try again later';
    } else if (error.message.includes('network') || error.message.includes('ENOTFOUND')) {
      userMessage = 'Network error - please check your internet connection';
    } else if (error.message.includes('rate limit')) {
      userMessage = 'Too many requests - please wait a moment before trying again';
    }
    
    return { success: false, error: userMessage };
  }
});

ipcMain.handle('download-update', async () => {
  try {
    // On macOS, electron-updater uses Squirrel.Mac which requires its own internal
    // download from a local proxy server. With autoInstallOnAppQuit=false that
    // proxy-download is deferred until quitAndInstall() — too late, it can fail
    // silently while the app is trying to quit. Setting autoInstallOnAppQuit=true
    // here makes electron-updater trigger Squirrel's proxy-download immediately
    // as part of downloadUpdate(), so Squirrel is fully staged before the user
    // ever clicks "Restart". We reset the flag after so a normal Cmd+Q doesn't
    // auto-install.
    if (process.platform === 'darwin') {
      autoUpdater.autoInstallOnAppQuit = true;
    }
    await autoUpdater.downloadUpdate();
    if (process.platform === 'darwin') {
      autoUpdater.autoInstallOnAppQuit = false;
    }
    updateDownloadedReady = true;
    return { success: true };
  } catch (error) {
    if (process.platform === 'darwin') {
      autoUpdater.autoInstallOnAppQuit = false;
    }
    updateDownloadedReady = false;
    return { success: false, error: error.message };
  }
});

ipcMain.handle('install-update', async () => {
  try {
    if (!app.isPackaged) {
      return {
        success: false,
        error: 'Install update is only available in a packaged app build.'
      };
    }

    if (updateInstallInProgress) {
      return { success: true, message: 'Update installation already in progress' };
    }

    if (!updateDownloadedReady) {
      return {
        success: false,
        error: 'No downloaded update is ready to install yet.'
      };
    }

    if (process.platform === 'darwin' && !isMacAppInstalledInApplications()) {
      return {
        success: false,
        error: 'Please move DWM Control to /Applications (or ~/Applications) before installing updates, then try again.'
      };
    }

    if (process.platform === 'darwin') {
      const signature = await getMacCodeSignatureStatus();
      if (!signature.valid) {
        return {
          success: false,
          error: 'This app build is not signed for macOS auto-update. Install an official signed release build and try again.'
        };
      }
    }

    let downloaded = null;
    try { downloaded = autoUpdater.downloadedUpdateHelper ? autoUpdater.downloadedUpdateHelper.file : null; } catch { downloaded = null; }

    // A .deb is installed here, not by electron-updater: without a password where the
    // account needs none, else through the system's own prompt, and without blocking
    // the window meanwhile (lib/linux-deb-install.js).
    if (process.platform === 'linux' && typeof downloaded === 'string' && downloaded.endsWith('.deb')) {
      updateInstallInProgress = true;
      let result;
      try {
        result = await installDeb({ file: downloaded });
      } catch (error) {
        result = { ok: false, reason: 'failed', detail: error && error.message };
      }
      if (result.ok) {
        console.log(`Update ${result.version} installed (${result.how}); restarting.`);
        updateDownloadedReady = false;
        setImmediate(() => {
          app.relaunch();
          app.quit();
        });
        return { success: true };
      }
      updateInstallInProgress = false;
      console.log(`Update not installed: ${result.reason} ${result.detail || ''}`);
      let shown = false;
      if (result.reason !== 'dismissed') {
        // The file is good; only the rights were missing. Put it in front of the user.
        try { shell.showItemInFolder(downloaded); shown = true; } catch { shown = false; }
      }
      return { success: false, error: describeDebFailure(result, shown) };
    }

    updateInstallInProgress = true;
    updateDownloadedReady = false;
    // For an AppImage the file is replaced inside this call, and a failure is an
    // 'error' event raised before it returns, after which the app does not quit. On
    // macOS and Windows the call only starts the installer, so nothing is caught here.
    let installError = null;
    installErrorSink = (err) => { installError = installError || err || new Error('Unknown updater error'); };
    try {
      // Parameters: isSilent=false (show installer behavior), isForceRunAfter=true
      autoUpdater.quitAndInstall(false, true);
    } finally {
      installErrorSink = null;
    }
    if (installError) {
      updateInstallInProgress = false;
      // The downloaded file is still there, so the user can try again.
      updateDownloadedReady = true;
      return {
        success: false,
        error: describeInstallError({ platform: process.platform, error: installError })
      };
    }
    return { success: true };
  } catch (error) {
    updateInstallInProgress = false;
    return { success: false, error: error.message || 'Failed to install update' };
  }
});

ipcMain.handle('get-accessibility-support', () => app.isAccessibilitySupportEnabled());

