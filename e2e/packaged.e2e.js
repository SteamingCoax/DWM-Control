'use strict';
// The PACKAGED app, as a user gets it: the built executable with its code inside
// app.asar and its native pieces unpacked beside it. Checks what only a package can get
// wrong: the serial library and dfu-util are found where the build put them, and the
// network server can serve the interface out of the archive.
//
// Build first (for example `npx electron-builder --dir`), then:
//   DWM_E2E_PACKAGED=dist npm run test:e2e          (add xvfb-run -a on a Linux box without a display)
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron } = require('playwright');
const { freePort } = require('../test/helpers/sim-server');
const { request, TestBrowser } = require('../test/helpers/web-client');

const ROOT = path.resolve(__dirname, '..');
const outDir = process.env.DWM_E2E_PACKAGED ? path.resolve(ROOT, process.env.DWM_E2E_PACKAGED) : null;

// Where electron-builder puts the unpacked app for this machine's platform and processor.
function findExecutable(dir) {
  const arch = process.arch === 'x64' ? '' : `-${process.arch}`;
  const byPlatform = {
    win32: path.join(dir, `win${arch}-unpacked`, 'DWM Control.exe'),
    darwin: path.join(dir, `mac${arch}`, 'DWM Control.app', 'Contents', 'MacOS', 'DWM Control'),
    linux: path.join(dir, `linux${arch}-unpacked`, 'dwm-control'),
  };
  const file = byPlatform[process.platform];
  return file && fs.existsSync(file) ? file : null;
}

describe('packaged app', { skip: outDir ? false : 'set DWM_E2E_PACKAGED to the build output folder' }, () => {
  let tmp;
  let app;
  let win;
  let problems;
  let port;
  let executable;
  const password = 'packaged-test-pass';

  before(async () => {
    executable = findExecutable(outDir);
    assert.ok(executable, `no packaged app found under ${outDir}`);
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-packaged-'));
    port = await freePort();
    app = await electron.launch({
      executablePath: executable,
      args: ['--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(tmp, 'user-data')}`],
    });
    win = await app.firstWindow();
    problems = [];
    win.on('pageerror', (error) => problems.push(`page error: ${error.message}`));
    win.on('console', (message) => { if (message.type() === 'error') problems.push(`console error: ${message.text()}`); });
    // The gear is in the page before the app has started: wait for the app, which listens to it.
    await win.waitForFunction(() => typeof window.electronAPI === 'object' && Boolean(window.dwm) && document.querySelector('#settings-button'));
  });

  after(async () => {
    if (app) await app.close();
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  it('is the packaged build, at the version in package.json', async () => {
    assert.equal(await app.evaluate(({ app: a }) => a.isPackaged), true);
    assert.equal(await win.evaluate(() => window.electronAPI.getAppVersion()), require('../package.json').version);
    assert.match(await app.evaluate(({ app: a }) => a.getAppPath()), /app\.asar$/);
  });

  it('loads the serial library it was packaged with', async () => {
    const result = await win.evaluate(() => window.electronAPI.getSerialPorts());
    // A Linux box without udev cannot list ports at all; that is the box, not the package.
    if (!result.success && /udevadm/.test(result.error)) return;
    assert.equal(result.success, true, result.error);
    assert.ok(Array.isArray(result.ports));
    const write = await win.evaluate(() => window.electronAPI.writeSerial('/dev/no-such-port', 'proto=2 type=cmd cmd=sys.id req=1\r\n'));
    assert.deepEqual(write, { success: false, error: 'Serial port not open' });
  });

  it('finds and runs the dfu-util it was packaged with', async (t) => {
    // The Linux binaries are downloaded by the release workflow only, so a local or CI
    // Linux build has none to find.
    if (process.platform === 'linux') return t.skip('dfu-util for Linux is added by the release workflow');
    const result = await win.evaluate(() => window.electronAPI.getDfuDevices());
    assert.notEqual(result.needsSetup, true, `dfu-util did not run: ${result.error}`);
    if (process.platform === 'win32') {
      // No meter in update mode on this machine: Windows reports that with its driver help.
      assert.equal(result.success, false);
      assert.equal(result.error, 'No DFU devices found');
      assert.equal(result.windowsHelp, true);
    } else {
      assert.equal(result.success, true, result.error);
      assert.deepEqual(result.devices, []);
    }
    assert.match(result.output, /dfu-util/i, 'dfu-util printed its banner');
    return undefined;
  });

  it('runs demo meters through the packaged renderer', async () => {
    await win.click('#settings-button');
    await win.click('#settings-tab-general');
    await win.check('#general-demo-mode');
    await win.keyboard.press('Escape');
    await win.locator('#meter-demo-steady-gauge-sr-L').filter({ hasText: /watts of .* full scale/ }).waitFor({ timeout: 15000 });
    await win.click('#settings-button');
    await win.click('#settings-tab-general');
    await win.uncheck('#general-demo-mode');
    await win.locator('#meter-demo-steady-gauge-sr-L').waitFor({ state: 'detached', timeout: 10000 });
  });

  it('serves the interface over the network out of the package', async () => {
    const set = await win.evaluate((pw) => window.electronAPI.networkSetPassword(pw), password);
    assert.equal(set.error, undefined, JSON.stringify(set));
    assert.equal(set.config.hasPassword, true);
    const on = await win.evaluate((p) => window.electronAPI.networkUpdate({ enabled: true, port: p }), port);
    assert.equal(on.status.running, true, JSON.stringify(on));
    assert.equal(on.status.secure, true);
    assert.match(on.status.certificate.fingerprint256, /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

    const origin = `https://127.0.0.1:${port}`;
    assert.equal((await request(origin, '/')).status, 302);
    assert.equal((await request(`http://127.0.0.1:${port}`, '/')).status, 308);
    const browser = await TestBrowser.signIn(origin, password);
    const page = await browser.get('/');
    assert.equal(page.status, 200);
    assert.match(page.text, /<script src="\/web\/remote-client\.js"><\/script>/);

    // Every file the page refers to comes out of the archive intact.
    const refs = [...page.text.matchAll(/<(?:script|link|img)\b[^>]*?\b(?:src|href)="([^"]+)"/g)].map((m) => m[1])
      .filter((ref) => !/^(?:[a-z]+:|\/\/|#)/i.test(ref))
      .map((ref) => (ref.startsWith('/') ? ref : `/${ref.replace(/^\.\//, '')}`));
    assert.ok(refs.length > 15, `only ${refs.length} files referenced`);
    for (const ref of refs) {
      const file = await browser.get(ref);
      assert.equal(file.status, 200, ref);
      assert.ok(file.text.length > 0, ref);
    }
    // ... and nothing else does.
    for (const ref of ['/main.js', '/preload.js', '/package.json', '/lib/core/app-core.js', '/node_modules/dwm-core/package.json']) {
      assert.equal((await browser.get(ref)).status, 404, ref);
    }

    await browser.openEvents();
    assert.equal(await browser.rpc('get-app-version'), require('../package.json').version);
    const refused = await browser.rpc('get-dfu-devices');
    assert.equal(refused.notAllowed, true, 'view only until the owner allows more');
    browser.closeEvents();

    const off = await win.evaluate(() => window.electronAPI.networkUpdate({ enabled: false }));
    assert.equal(off.status.running, false);
    await assert.rejects(request(origin, '/login'), /ECONNREFUSED/);
  });

  it('reported no errors in the window', () => {
    assert.deepEqual(problems, []);
  });
});
