'use strict';
// main.js lifecycle rules checked textually (main.js cannot load without Electron).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const main = fs.readFileSync(path.resolve(__dirname, '..', 'main.js'), 'utf8');

describe('window-all-closed', () => {
  it('quits the app on every platform, including macOS', () => {
    const m = main.match(/app\.on\('window-all-closed',\s*\(\)\s*=>\s*\{([\s\S]*?)\n\}\);/);
    assert.ok(m, 'window-all-closed handler present');
    const body = m[1];
    assert.match(body, /app\.quit\(\)/);
    assert.doesNotMatch(body, /darwin/, 'must not keep the app alive on macOS');
  });
});

describe('upload-firmware', () => {
  // The handler moved to lib/core/firmware-service.js so the network server shares it.
  const service = fs.readFileSync(path.resolve(__dirname, '..', 'lib', 'core', 'firmware-service.js'), 'utf8');

  it('forwards the selected DFU device serial so dfu-util flashes only that meter', () => {
    const m = service.match(/async uploadFirmware\([\s\S]*?updater\.upload\(resolvedHex,\s*\{([\s\S]*?)\n\s*\}\);/);
    assert.ok(m, 'uploadFirmware calls updater.upload');
    assert.match(m[1], /serial:\s*deviceInfo/);
  });

  it('is still registered in main.js, through the shared core', () => {
    const list = main.match(/const SHARED_CHANNELS = \[([\s\S]*?)\];/);
    assert.ok(list, 'SHARED_CHANNELS present');
    assert.match(list[1], /'upload-firmware'/);
    assert.match(main, /getCore\(\)\.invoke\(channel, localContext, \.\.\.args\)/);
  });
});

describe('reading the meters', () => {
  it('starts with the app, with no setting to consult and no window needed', () => {
    assert.match(main, /app\.whenReady\(\)\.then\(\(\) => \{[\s\S]*?startHostPolling\(\);[\s\S]*?createWindow\(\);/);
    assert.match(main, /function startHostPolling\(\) \{\s*getCore\(\)\.setHostPolling\(true\)/);
    assert.equal(main.match(/setHostPolling\(/g).length, 1, 'nothing in main.js turns it off');
  });
});

describe('network access', () => {
  it('is started after the app is ready and stopped on quit', () => {
    assert.match(main, /app\.whenReady\(\)\.then\(\(\) => \{[\s\S]*?startNetworkAccess\(\);/);
    const quit = main.match(/app\.on\('before-quit',\s*\(\)\s*=>\s*\{([\s\S]*?)\n\}\);/);
    assert.ok(quit, 'before-quit handler present');
    assert.match(quit[1], /network\.dispose\(\)/);
    assert.match(quit[1], /closeAllLogs\(\)/);
  });

  it('never trusts the desktop window\'s settings channels to anyone else', () => {
    // These are registered with ipcMain only; lib/core/app-core.js must not know them.
    const { CHANNELS } = require('../lib/core/app-core');
    for (const channel of ['network-get-state', 'network-update', 'network-set-password', 'network-sign-out-all']) {
      assert.match(main, new RegExp(`ipcMain\\.handle\\('${channel}'`));
      assert.equal(channel in CHANNELS, false, channel);
    }
  });
});
