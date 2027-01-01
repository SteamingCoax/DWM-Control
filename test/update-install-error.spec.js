'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { describeInstallError, byHand } = require('../lib/update-install-error');

const DEB = '/home/pi/.cache/dwm-control-updater/pending/DWM-Control-1.5.0-beta.13-Linux-arm64.deb';

describe('describeInstallError', () => {
  it('says the request for administrator rights was dismissed, and how to install by hand', () => {
    const text = describeInstallError({ platform: 'linux', error: new Error('Command pkexec exited with code 126'), file: DEB });
    assert.match(text, /administrator rights was dismissed/);
    assert.ok(text.includes(`sudo dpkg -i '${DEB}'`));
  });

  it('says nothing could ask for administrator rights', () => {
    const text = describeInstallError({ platform: 'linux', error: new Error('Command pkexec exited with code 127'), file: DEB });
    assert.match(text, /nothing on this computer could ask/);
    assert.ok(text.includes('sudo dpkg -i'));
  });

  it('gives any other exit code as it is', () => {
    const text = describeInstallError({ platform: 'linux', error: new Error('Command sudo exited with code 1'), file: DEB });
    assert.match(text, /stopped with code 1\./);
  });

  it('explains a copy that was not started from its AppImage', () => {
    const text = describeInstallError({ platform: 'linux', error: new Error('APPIMAGE env is not defined'), file: null });
    assert.match(text, /not started from its AppImage file/);
    assert.ok(!text.includes('dpkg'));
  });

  it('keeps the updater\'s own words for anything else, on one line and bounded', () => {
    const text = describeInstallError({ platform: 'linux', error: new Error(`dpkg broke\n${'x'.repeat(2000)}`), file: DEB });
    assert.ok(text.startsWith('The update could not be installed: dpkg broke x'));
    assert.ok(!/[\n\r]/.test(text));
    assert.ok(text.length < 1700);
  });

  it('never offers a dpkg command without a .deb file to name', () => {
    for (const file of [null, undefined, 42, '/tmp/update.AppImage', '']) {
      const text = describeInstallError({ platform: 'linux', error: new Error('Command pkexec exited with code 127'), file });
      assert.ok(!text.includes('dpkg'), String(file));
      assert.match(text, /Releases page/);
    }
  });

  it('does not talk about dpkg on macOS or Windows', () => {
    for (const platform of ['darwin', 'win32']) {
      const text = describeInstallError({ platform, error: new Error('it failed'), file: DEB });
      assert.equal(text, 'The update could not be installed: it failed');
    }
    assert.equal(describeInstallError({ platform: 'darwin' }), 'The update could not be installed.');
    assert.equal(typeof describeInstallError(), 'string');
  });
});

describe('byHand', () => {
  it('quotes the path', () => {
    assert.equal(byHand('/tmp/a b.deb'), "sudo dpkg -i '/tmp/a b.deb'");
  });

  it('gives no command for a path that could break out of the quotes', () => {
    for (const file of ["/tmp/a'; rm -rf ~; '.deb", '/tmp/a\n.deb', `/tmp/${'a'.repeat(1100)}.deb`]) {
      assert.equal(byHand(file), '', file.slice(0, 30));
    }
  });
});

describe('install-update in main.js', () => {
  const main = fs.readFileSync(path.join(__dirname, '..', 'main.js'), 'utf8');

  it('answers with the install error instead of reporting a failed update check', () => {
    const handler = main.slice(main.indexOf("ipcMain.handle('install-update'"));
    const body = handler.slice(0, handler.indexOf("ipcMain.handle('", 10));
    assert.match(body, /installErrorSink = \(err\)/);
    assert.match(body, /finally \{\s*installErrorSink = null;/);
    assert.match(body, /describeInstallError\(\{ platform: process\.platform, error: installError, file \}\)/);
    const onError = main.slice(main.indexOf("autoUpdater.on('error'"));
    assert.ok(onError.indexOf('installErrorSink(err)') < onError.indexOf("webContents.send('update-error'"));
  });
});

describe('the window\'s own message when the app does not restart', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'extensions.js'), 'utf8');

  it('mentions /Applications only on a Mac', () => {
    const at = source.indexOf('/Applications only means something on a Mac');
    assert.ok(at > 0);
    const part = source.slice(at, at + 900);
    assert.match(part, /onMac\s*\?\s*'Ensure you are running the packaged app from \/Applications/);
    assert.equal(source.split('/Applications').length - 1, 2);
  });
});
