'use strict';
// lib/core/firmware-service.js: which files may be flashed, by whom, and one upload at a time.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const realCore = require('dwm-core');
const { FirmwareService, resolveFirmwarePath, sanitizeUploadName, MAX_UPLOAD_BYTES } = require('../lib/core/firmware-service');

const HEX = Buffer.from(':020000040800F2\n:0400000001020304F2\n:00000001FF\n');

let tmp;
let home;
let uploads;
let listResult;
let service;

function makeCore() {
  uploads = [];
  listResult = { success: true, devices: [], output: '' };
  return {
    parseHex: realCore.parseHex,
    listDfuDevices: async () => listResult,
    FirmwareUpdater: class {
      async upload(hexPath, options) {
        uploads.push({ hexPath, serial: options.serial });
        options.log('Download [====] 50%');
        await new Promise((r) => setTimeout(r, 15));
        return { success: true, output: 'done', size: 4 };
      }
    },
  };
}

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-fw-')));
  home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, 'Downloads', 'DWM-Control-Firmware'), { recursive: true });
  service = new FirmwareService({ dwmCore: makeCore(), homeDir: home, appDir: path.join(tmp, 'app'), platform: 'linux', getDfuUtilPath: () => 'dfu-util' });
});
afterEach(() => {
  service.cleanup();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('resolveFirmwarePath', () => {
  it('accepts a .hex inside a root and nothing else', () => {
    const root = path.join(tmp, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(root, 'a.hex'), HEX);
    fs.writeFileSync(path.join(root, 'a.bin'), HEX);
    fs.writeFileSync(path.join(tmp, 'outside.hex'), HEX);
    assert.equal(resolveFirmwarePath(path.join(root, 'a.hex'), [root]), path.join(root, 'a.hex'));
    assert.equal(resolveFirmwarePath(path.join(root, 'A.HEX'), [root]), path.join(root, 'A.HEX'));
    assert.equal(resolveFirmwarePath(path.join(root, 'a.bin'), [root]), null);
    assert.equal(resolveFirmwarePath(path.join(root, '..', 'outside.hex'), [root]), null);
    assert.equal(resolveFirmwarePath(path.join(tmp, 'outside.hex'), [root]), null);
    assert.equal(resolveFirmwarePath(`${root}-sibling/a.hex`, [root]), null);
    assert.equal(resolveFirmwarePath('', [root]), null);
    assert.equal(resolveFirmwarePath(null, [root]), null);
    assert.equal(resolveFirmwarePath(path.join(root, 'a.hex'), [null, undefined]), null);
  });

  it('in strict mode follows links and requires the file to exist', (t) => {
    const root = path.join(tmp, 'root');
    fs.mkdirSync(root);
    fs.writeFileSync(path.join(tmp, 'outside.hex'), HEX);
    assert.equal(resolveFirmwarePath(path.join(root, 'missing.hex'), [root], { strict: true }), null);
    try {
      fs.symlinkSync(path.join(tmp, 'outside.hex'), path.join(root, 'link.hex'));
    } catch (_) {
      t.skip('symlinks are not available here');
      return;
    }
    assert.equal(resolveFirmwarePath(path.join(root, 'link.hex'), [root]), path.join(root, 'link.hex'), 'the lenient check is fooled');
    assert.equal(resolveFirmwarePath(path.join(root, 'link.hex'), [root], { strict: true }), null, 'the strict check is not');
  });
});

describe('sanitizeUploadName', () => {
  const table = [
    ['DWMV2_2_6.hex', 'DWMV2_2_6.hex'], ['../../x.hex', 'x.hex'], ['C:\\fw\\y.HEX', 'y.hex'],
    ['we ird*.hex', 'we ird_.hex'], ['noext', 'noext.hex'], ['', 'firmware.hex'], [null, 'firmware.hex'], ['.hex', 'hex.hex'],
  ];
  for (const [input, expected] of table) it(`${String(JSON.stringify(input))} -> ${expected}`, () => assert.equal(sanitizeUploadName(input), expected));
});

describe('files sent from a browser', () => {
  it('stores a valid image privately and lets a remote upload use it', async () => {
    const saved = service.saveUploadedHex('../../new fw.hex', HEX);
    assert.equal(saved.success, true);
    assert.equal(path.dirname(saved.filePath), service.uploadsDir);
    assert.match(path.basename(saved.filePath), /^[0-9a-f]{12}-new fw\.hex$/);
    assert.deepEqual(fs.readFileSync(saved.filePath), HEX);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(service.uploadsDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(saved.filePath).mode & 0o777, 0o600);
    }
    assert.equal(service.getFileStats(saved.filePath, { remote: true }).size, HEX.length);

    const lines = [];
    const result = await service.uploadFirmware({ hexFilePath: saved.filePath, deviceInfo: { serial: 'ABC' } }, { remote: true, onLine: (l) => lines.push(l) });
    assert.deepEqual(result, { success: true, error: undefined, output: 'done' });
    // The file is flashed by its real path (on macOS the temp folder is reached through a link).
    assert.deepEqual(uploads, [{ hexPath: fs.realpathSync(saved.filePath), serial: 'ABC' }]);
    assert.deepEqual(lines, ['Download [====] 50%']);
  });

  it('rejects what is not a firmware image', () => {
    assert.throws(() => service.saveUploadedHex('a.hex', Buffer.from('#!/bin/sh\nrm -rf /\n')), /No Intel HEX records/);
    assert.throws(() => service.saveUploadedHex('a.hex', Buffer.alloc(0)), /empty/);
    assert.throws(() => service.saveUploadedHex('a.hex', Buffer.alloc(MAX_UPLOAD_BYTES + 1, 0x3a)), /too large/);
    assert.throws(() => service.saveUploadedHex('a.hex', 'text'), /empty/);
    assert.equal(service.uploadsDir, null, 'nothing was written');
  });

  it('keeps only the newest few uploads', () => {
    for (let i = 0; i < 10; i++) service.saveUploadedHex(`f${i}.hex`, HEX);
    assert.equal(fs.readdirSync(service.uploadsDir).length, 6);
  });

  it('removes the upload folder on cleanup', () => {
    const { filePath } = service.saveUploadedHex('a.hex', HEX);
    service.cleanup();
    assert.equal(fs.existsSync(filePath), false);
  });
});

describe('uploadFirmware', () => {
  it('lets the desktop window flash any .hex in the home folder, forwarding the device serial', async () => {
    const file = path.join(home, 'Desktop.hex');
    fs.writeFileSync(file, HEX);
    const result = await service.uploadFirmware({ hexFilePath: file, deviceInfo: { serial: '2077' } });
    assert.equal(result.success, true);
    assert.deepEqual(uploads, [{ hexPath: file, serial: '2077' }]);
    await service.uploadFirmware({ hexFilePath: file, deviceInfo: { serial: 42 } });
    assert.equal(uploads[1].serial, undefined);
  });

  it('limits a remote connection to files it uploaded or this app downloaded', async () => {
    const elsewhere = path.join(home, 'Desktop.hex');
    fs.writeFileSync(elsewhere, HEX);
    const downloaded = path.join(service.downloadsDir, 'DWMV2_2_6.hex');
    fs.writeFileSync(downloaded, HEX);

    for (const bad of [elsewhere, '/etc/passwd', path.join(service.downloadsDir, '..', '..', 'Desktop.hex'), path.join(service.downloadsDir, 'missing.hex'), '', undefined]) {
      const result = await service.uploadFirmware({ hexFilePath: bad, deviceInfo: {} }, { remote: true });
      assert.deepEqual(result, { success: false, error: 'Invalid firmware file path.', output: '' }, String(bad));
      assert.throws(() => service.getFileStats(bad, { remote: true }), /Failed to get file stats/);
    }
    assert.equal(uploads.length, 0);

    assert.equal((await service.uploadFirmware({ hexFilePath: downloaded, deviceInfo: {} }, { remote: true })).success, true);
  });

  it('refuses other extensions and paths outside the home folder for the window too', async () => {
    fs.writeFileSync(path.join(home, 'fw.bin'), HEX);
    assert.equal((await service.uploadFirmware({ hexFilePath: path.join(home, 'fw.bin') })).error, 'Invalid firmware file path.');
    assert.equal((await service.uploadFirmware({ hexFilePath: path.join(tmp, 'x.hex') })).error, 'Invalid firmware file path.');
    assert.equal((await service.uploadFirmware({})).error, 'Invalid firmware file path.');
    assert.throws(() => service.getFileStats(path.join(tmp, 'x.hex')), /Access denied/);
  });

  it('runs one upload at a time', async () => {
    const file = path.join(home, 'a.hex');
    fs.writeFileSync(file, HEX);
    const [first, second] = await Promise.all([
      service.uploadFirmware({ hexFilePath: file }),
      service.uploadFirmware({ hexFilePath: file }),
    ]);
    assert.equal(first.success, true);
    assert.deepEqual(second, { success: false, error: 'Another firmware upload is already in progress.', output: '' });
    assert.equal((await service.uploadFirmware({ hexFilePath: file })).success, true, 'free again afterwards');
  });

  it('reports an updater that throws, and is free again afterwards', async () => {
    const file = path.join(home, 'a.hex');
    fs.writeFileSync(file, HEX);
    service.core.FirmwareUpdater = class { async upload() { throw new Error('dfu-util missing'); } };
    assert.deepEqual(await service.uploadFirmware({ hexFilePath: file }), { success: false, error: 'dfu-util missing', output: '' });
    assert.equal(service.uploadInProgress, false);
  });
});

describe('getDfuDevices', () => {
  it('passes devices through', async () => {
    listResult = { success: true, devices: [{ serial: 'A' }], output: 'Found DFU' };
    assert.deepEqual(await service.getDfuDevices(), { success: true, devices: [{ serial: 'A' }], output: 'Found DFU' });
  });
  it('explains a Linux permission problem', async () => {
    listResult = { success: true, devices: [], output: 'dfu-util: Cannot open DFU device 0483:df11 found on devnum 5 (LIBUSB_ERROR_ACCESS)' };
    const result = await service.getDfuDevices();
    assert.equal(result.success, false);
    assert.match(result.error, /USB permission denied/);
  });
  it('gives Windows its driver guidance', async () => {
    service.platform = 'win32';
    listResult = { success: true, devices: [], output: '' };
    assert.deepEqual(await service.getDfuDevices(), { success: false, error: 'No DFU devices found', output: '', windowsHelp: true });
    listResult = { success: false, devices: [], output: '', error: 'ENOENT' };
    const result = await service.getDfuDevices();
    assert.match(result.error, /Try running as Administrator/);
    assert.equal(result.needsSetup, true);
  });
});

describe('latest release', () => {
  // A stand-in for the https module: answers by URL.
  function fakeHttps(routes) {
    const seen = [];
    const respond = (key, callback) => {
      seen.push(key);
      const route = routes[key] || { status: 404, body: '' };
      const res = new EventEmitter();
      res.statusCode = route.status;
      res.headers = route.headers || {};
      res.resume = () => {};
      res.pipe = (file) => { file.end(route.body); return file; };
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.destroy = () => {};
      req.end = () => {};
      setImmediate(() => {
        callback(res);
        if (route.status === 200 && typeof route.body === 'string') { res.emit('data', route.body); }
        res.emit('end');
      });
      return req;
    };
    return {
      seen,
      request: (options, callback) => respond(`https://${options.hostname}${options.path}`, callback),
      get: (url, callback) => respond(url, callback),
    };
  }

  const API = 'https://api.github.com/repos/SteamingCoax/DWM-V2_Firmware/releases/latest';
  const release = (assetName, url) => JSON.stringify({ tag_name: 'v2.6.8', name: 'V2.6.8 - Ranger', published_at: '2026-10-04', assets: [{ name: assetName, size: 51, browser_download_url: url }] });

  it('downloads the .hex asset into the firmware folder, following redirects', async () => {
    service.https = fakeHttps({
      [API]: { status: 200, body: release('DWMV2_2_6.hex', 'https://github.com/dl/1') },
      'https://github.com/dl/1': { status: 302, headers: { location: 'https://objects.example/2' } },
      'https://objects.example/2': { status: 200, body: HEX },
    });
    const result = await service.downloadLatestFirmware();
    assert.equal(result.filePath, path.join(service.downloadsDir, 'DWMV2_2_6.hex'));
    assert.equal(result.version, 'v2.6.8');
    assert.deepEqual(fs.readFileSync(result.filePath), HEX);
    assert.deepEqual(await service.getLatestFirmwareVersion(), { success: true, tag_name: 'v2.6.8', name: 'V2.6.8 - Ranger', published_at: '2026-10-04' });
  });

  it('keeps an asset name from the network inside the firmware folder', async () => {
    service.https = fakeHttps({
      [API]: { status: 200, body: release('../../../evil.hex', 'https://github.com/dl/1') },
      'https://github.com/dl/1': { status: 200, body: HEX },
    });
    const result = await service.downloadLatestFirmware();
    assert.equal(result.filePath, path.join(service.downloadsDir, 'evil.hex'));
  });

  it('refuses a download that is not https', async () => {
    service.https = fakeHttps({ [API]: { status: 200, body: release('a.hex', 'http://plain.example/a.hex') } });
    await assert.rejects(service.downloadLatestFirmware(), /not an https address/);
  });

  it('gives up on a redirect loop', async () => {
    service.https = fakeHttps({
      [API]: { status: 200, body: release('a.hex', 'https://loop.example/a') },
      'https://loop.example/a': { status: 302, headers: { location: 'https://loop.example/a' } },
    });
    await assert.rejects(service.downloadLatestFirmware(), /too many redirects/);
    assert.equal(fs.existsSync(path.join(service.downloadsDir, 'a.hex')), false);
  });

  it('a download whose file cannot be written is reported, whatever the server answers', async () => {
    const unwritable = path.join(service.downloadsDir, 'no-such-folder', 'a.hex');
    for (const route of [
      { status: 200, body: HEX },
      { status: 302, headers: { location: 'https://dl.example/a' } },
      { status: 500, body: '' },
    ]) {
      service.https = fakeHttps({ 'https://dl.example/a': route });
      await assert.rejects(service.downloadFile('https://dl.example/a', unwritable), /ENOENT|too many redirects|status 500/);
    }
  });

  it('a failed download has let go of its file by the time it reports', async () => {
    fs.mkdirSync(service.downloadsDir, { recursive: true });
    for (let i = 0; i < 25; i++) {
      const target = path.join(service.downloadsDir, `gone-${i}`, 'a.hex');
      fs.mkdirSync(path.dirname(target));
      service.https = fakeHttps({ 'https://dl.example/a': { status: 404, body: '' } });
      await assert.rejects(service.downloadFile('https://dl.example/a', target), /status 404/);
      // Removing the folder straight away must not trip over a file still being opened.
      fs.rmSync(path.dirname(target), { recursive: true, force: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it('reports a release without firmware', async () => {
    service.https = fakeHttps({ [API]: { status: 200, body: JSON.stringify({ tag_name: 'v1', assets: [{ name: 'notes.txt' }] }) } });
    await assert.rejects(service.downloadLatestFirmware(), /No \.hex file found/);
  });

  it('reports an API failure', async () => {
    service.https = fakeHttps({ [API]: { status: 403, body: '' } });
    await assert.rejects(service.getLatestFirmwareVersion(), /GitHub API returned status 403/);
  });

  it('asks GitHub once however many clients ask, and keeps the answer for a while', async () => {
    let asked = 0;
    const real = fakeHttps({ [API]: { status: 200, body: release('a.hex', 'https://dl.example/a.hex') }, 'https://dl.example/a.hex': { status: 200, body: HEX } });
    service.https = { ...real, request: (...args) => { asked += 1; return real.request(...args); } };
    const answers = await Promise.all([service.getLatestFirmwareVersion(), service.getLatestFirmwareVersion(), service.getLatestFirmwareVersion()]);
    assert.equal(asked, 1);
    assert.ok(answers.every((a) => a.tag_name === answers[0].tag_name && a.tag_name));
    await service.getLatestFirmwareVersion();
    await service.downloadLatestFirmware();
    assert.equal(asked, 1, 'the download uses the release it already knows about');
  });

  it('does not keep asking GitHub after a failure', async () => {
    let asked = 0;
    const real = fakeHttps({ [API]: { status: 403, body: '' } });
    service.https = { ...real, request: (...args) => { asked += 1; return real.request(...args); } };
    for (let i = 0; i < 5; i++) await assert.rejects(service.getLatestFirmwareVersion(), /status 403/);
    assert.equal(asked, 1);
  });

  it('refuses a download that is larger than any firmware', async () => {
    service.https = fakeHttps({ [API]: { status: 200, body: release('a.hex', 'https://dl.example/a.hex') }, 'https://dl.example/a.hex': { status: 200, body: 'x'.repeat(9 * 1024 * 1024) } });
    await assert.rejects(service.downloadLatestFirmware(), /too large to be firmware/);
    assert.equal(fs.existsSync(path.join(service.downloadsDir, 'a.hex')), false);
  });
});
