#!/usr/bin/env node
// DWM Control without a window: serves the interface to browsers on the network from
// a computer that has no screen (a Raspberry Pi in a rack, a server in a cupboard).
//
// It needs no display and no Electron APIs, so it runs under plain Node, or under the
// installed app's own runtime started as Node:
//
//   node lib/web/headless.js run
//   ELECTRON_RUN_AS_NODE=1 "/opt/DWM Control/dwm-control" ".../app.asar/lib/web/headless.js" run
//
// The Linux package installs that second form as the `dwm-control-server` command.
// Run either this or the desktop app on one computer, not both: a meter's USB port
// can only be opened by one of them.
//
// The command line itself (password, settings, serving) is the remote-access module's;
// this file only tells it how to build DWM Control.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { runCli } = require('../remote-access/cli');
const { PERMISSIONS } = require('../core/command-policy');
const { DEFAULT_PORT } = require('./remote-app');

const APP_ROOT = path.resolve(__dirname, '..', '..');

// Where the bundled dfu-util lives, mirroring getDfuUtilPath() in main.js.
function makeDfuUtilPathResolver() {
  const { resolveDfuUtilPath } = require('../dfu-path');
  const asarIndex = APP_ROOT.lastIndexOf('app.asar');
  const packaged = asarIndex !== -1;
  const basePath = packaged ? APP_ROOT.slice(0, asarIndex).replace(/[\\/]+$/, '') : APP_ROOT;
  return () => resolveDfuUtilPath({
    platform: process.platform,
    arch: process.arch,
    isDev: !packaged,
    basePath,
    exists: fs.existsSync,
    chmod: fs.chmodSync,
    log: () => {},
  });
}

const DEFINITION = {
  commandName: 'dwm-control-server',
  appName: 'DWM Control',
  dataFolder: 'dwm-control-server', // its own settings, apart from the desktop app's
  permissions: PERMISSIONS,
  defaultPort: DEFAULT_PORT,
  extraValueFlags: ['--workspaces-dir', '--logs-dir'],
  extraHelp: '  --workspaces-dir <dir> Where Site View workspaces are kept\n  --logs-dir <dir>       Where data logs are written\n'
    + '  DWM_HOST_POLLING=0     (environment) Each browser polls the meters itself, as before; by default\n'
    + '                         this computer polls them once and every browser watches (beta)\n'
    + '  DWM_DEMO=1             (environment) Also show two demo meters (not with DWM_HOST_POLLING=0)',

  createApp({ options, dataDir, log }) {
    const dwmCore = require('dwm-core');
    const { AppCore } = require('../core/app-core');
    const { createRemoteApp } = require('./remote-app');
    const { version } = require('../../package.json');

    const core = new AppCore({
      dwmCore,
      userDataDir: dataDir,
      documentsDir: path.join(os.homedir(), 'Documents'),
      homeDir: os.homedir(),
      appDir: APP_ROOT,
      appVersion: version,
      getDfuUtilPath: makeDfuUtilPathResolver(),
      log,
    });
    if (options['--workspaces-dir']) core.siteView.setWorkspacesDir(path.resolve(options['--workspaces-dir']));
    if (options['--logs-dir']) core.siteView.setLogsDir(path.resolve(options['--logs-dir']));
    if (process.env.DWM_DEMO === '1') core.setHostDemo(true);
    if (process.env.DWM_HOST_POLLING !== '0') {
      core.setHostPolling(true).catch((error) => log(`Could not start polling: ${error.message}`));
    }

    return { app: createRemoteApp(core, { staticRoot: APP_ROOT, version }), dispose: () => core.dispose() };
  },
};

function main(argv, io) {
  return runCli(DEFINITION, argv, io);
}

module.exports = { main, DEFINITION };

if (require.main === module) {
  main().then((code) => process.exit(code), (error) => {
    process.stderr.write(`${(error && error.message) || error}\n`);
    process.exit(1);
  });
}
