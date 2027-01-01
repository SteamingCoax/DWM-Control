'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describeInstallError, describeDebFailure } = require('../lib/update-install-error');

describe('describeDebFailure', () => {
  it('asks only for another press when the prompt was closed', () => {
    const text = describeDebFailure({ reason: 'dismissed' }, false);
    assert.match(text, /request for administrator rights was closed/);
    assert.match(text, /try again/);
  });

  it('points at the file it showed, or at the Releases page', () => {
    assert.match(describeDebFailure({ reason: 'no-way' }, true), /shown in your file manager: open it/);
    assert.match(describeDebFailure({ reason: 'no-way' }, false), /Releases page/);
  });

  it('passes on the reason on one line, bounded', () => {
    const text = describeDebFailure({ reason: 'failed', detail: `dpkg: error: locked\n${'x'.repeat(2000)}` }, true);
    assert.ok(text.startsWith('The update could not be installed: dpkg: error: locked x'));
    assert.ok(!/[\n\r]/.test(text));
    assert.ok(text.length < 600);
    assert.equal(typeof describeDebFailure(undefined, false), 'string');
  });

  it('never asks the user to type a command', () => {
    const all = [
      describeDebFailure({ reason: 'dismissed' }, false),
      describeDebFailure({ reason: 'no-way' }, true),
      describeDebFailure({ reason: 'failed', detail: 'x' }, false),
      describeInstallError({ platform: 'linux', error: new Error('APPIMAGE env is not defined') }),
      describeInstallError({ platform: 'linux', error: new Error('boom') }),
    ];
    for (const text of all) assert.ok(!/sudo|dpkg -i|terminal|run this/i.test(text), text);
  });
});

describe('describeInstallError', () => {
  it('explains a copy that was not started from its AppImage', () => {
    assert.match(describeInstallError({ platform: 'linux', error: new Error('APPIMAGE env is not defined') }), /not started from its AppImage file/);
  });

  it('keeps the updater\'s own words elsewhere', () => {
    for (const platform of ['darwin', 'win32']) {
      assert.equal(describeInstallError({ platform, error: new Error('it failed') }), 'The update could not be installed: it failed');
    }
    assert.equal(describeInstallError({ platform: 'darwin' }), 'The update could not be installed.');
    assert.equal(typeof describeInstallError(), 'string');
  });
});

describe('install-update in main.js', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');
  const handler = main.slice(main.indexOf("ipcMain.handle('install-update'"));
  const body = handler.slice(0, handler.indexOf("ipcMain.handle('", 10));

  it('installs a .deb itself and restarts only when that worked', () => {
    const deb = body.slice(body.indexOf("downloaded.endsWith('.deb')"), body.indexOf('autoUpdater.quitAndInstall'));
    assert.match(deb, /await installDeb\(\{ file: downloaded \}\)/);
    assert.ok(deb.indexOf('if (result.ok)') < deb.indexOf('app.relaunch()'));
    assert.ok(deb.indexOf('app.relaunch()') < deb.indexOf('describeDebFailure'));
    assert.ok(!deb.includes('quitAndInstall'));
  });

  it('answers with an install error instead of reporting a failed update check', () => {
    assert.match(body, /installErrorSink = \(err\)/);
    assert.match(body, /finally \{\s*installErrorSink = null;/);
    const onError = main.slice(main.indexOf("autoUpdater.on('error'"));
    assert.ok(onError.indexOf('installErrorSink(err)') < onError.indexOf("webContents.send('update-error'"));
  });
});

describe('the window\'s own message when the app does not restart', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'extensions.js'), 'utf8');

  it('mentions /Applications only on a Mac', () => {
    const at = source.indexOf('/Applications only means something on a Mac');
    assert.ok(at > 0);
    assert.match(source.slice(at, at + 900), /onMac\s*\?\s*'Ensure you are running the packaged app from \/Applications/);
    assert.equal(source.split('/Applications').length - 1, 2);
  });
});
