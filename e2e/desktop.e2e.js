'use strict';
// The desktop app itself (Electron), driven through its real window: the main process
// after its move onto the shared core, and Settings > Network from the owner's side,
// with a real browser connecting to the server the desktop app starts.
//
// Needs a display. Run with:  DWM_E2E_DESKTOP=1 xvfb-run -a npm run test:e2e
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron: electron, chromium } = require('playwright');
const { freePort } = require('../test/helpers/sim-server');
const { request, TestBrowser } = require('../test/helpers/web-client');

const ROOT = path.resolve(__dirname, '..');
const enabled = process.env.DWM_E2E_DESKTOP === '1';

describe('desktop app', { skip: enabled ? false : 'set DWM_E2E_DESKTOP=1 (needs a display)' }, () => {
  let tmp;
  let app;
  let win;
  let problems;
  let port;
  const password = 'desktop-test-pass';

  before(async () => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-desktop-'));
    port = await freePort();
    app = await electron.launch({
      args: [ROOT, '--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(tmp, 'user-data')}`],
      env: { ...process.env, HOME: path.join(tmp, 'home'), NODE_ENV: 'development' },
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
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('starts, with network access off and nothing listening', async () => {
    assert.match(await win.title(), /DWM Control/);
    const state = await win.evaluate(() => window.electronAPI.networkGetState());
    assert.equal(state.remote, false);
    assert.equal(state.config.enabled, false);
    assert.equal(state.config.hasPassword, false);
    assert.equal(state.config.encrypt, true);
    assert.equal(state.status.running, false);
    assert.deepEqual(state.config.permissions, { allowAll: false, meterSettings: false, meterRestart: false, firmware: false, files: false, sites: false, rawCommands: false });
    await assert.rejects(request(`https://127.0.0.1:${state.config.port}`, '/login'), /ECONNREFUSED/);
    assert.equal(fs.existsSync(path.join(tmp, 'user-data', 'network-tls-key.pem')), false, 'no key is made until it is needed');
  });

  it('still answers the window over the shared core', async () => {
    const result = await win.evaluate(async () => {
      const api = window.electronAPI;
      const out = {};
      out.version = await api.getAppVersion();
      out.ports = await api.getSerialPorts();
      out.fit = await api.polynomialRegression({ xData: [0, 1, 2, 3, 4], yData: [0, 1.1, 2.3, 3.2, 4.1], degree: 3 });
      const saved = await api.svWsSave({ name: 'From the window', schematic: { n: 1 }, componentCount: 1 });
      out.saved = saved.success;
      out.list = (await api.svWsList()).workspaces.map((w) => w.name);
      out.loaded = (await api.svWsLoad({ id: saved.id })).schematic;
      const log = await api.svLogOpen({ header: 'h', filename: 'desktop-log' });
      out.logRow = await api.svLogRow({ row: '1,2' });
      out.logClose = await api.svLogClose();
      out.logPath = log.filePath;
      out.write = await api.writeSerial('/dev/nope', 'proto=2 type=cmd cmd=sys.id req=1\r\n');
      out.dfu = typeof (await api.getDfuDevices()).success;
      try { await api.getFileStats('/etc/passwd'); out.stats = 'allowed'; } catch (e) { out.stats = e.message; }
      return out;
    });
    assert.equal(result.version, require('../package.json').version);
    assert.equal(typeof result.ports.success, 'boolean');
    assert.equal(result.fit.success, true);
    assert.equal(result.fit.coefficients.length, 3);
    assert.equal(result.saved, true);
    assert.deepEqual(result.list, ['From the window']);
    assert.deepEqual(result.loaded, { n: 1 });
    assert.deepEqual(result.logRow, { success: true });
    assert.equal(result.logClose.success, true);
    assert.equal(fs.readFileSync(result.logPath, 'utf8'), '\uFEFFh\r\n1,2\r\n');
    assert.deepEqual(result.write, { success: false, error: 'Serial port not open' });
    assert.equal(result.dfu, 'boolean');
    assert.match(result.stats, /Access denied/);
  });

  it('lets the owner set a password, turn network access on and choose what browsers may do', async () => {
    await win.click('#settings-button');
    await win.click('#settings-tab-network');
    await win.locator('#network-status', { hasText: 'Set a password to turn on network access.' }).waitFor();
    assert.equal(await win.isDisabled('#network-enabled'), true, 'cannot be turned on without a password');

    await win.fill('#network-password', 'short');
    await win.click('#network-password-save');
    await win.locator('#network-status', { hasText: 'Use at least 8 characters.' }).waitFor();
    await win.fill('#network-password', 'dwmcontrol');
    await win.click('#network-password-save');
    await win.locator('#network-status', { hasText: 'too easy to guess' }).waitFor();

    await win.fill('#network-password', password);
    await win.click('#network-password-save');
    await win.locator('#network-password-save', { hasText: 'Change password' }).waitFor();
    assert.equal(await win.inputValue('#network-password'), '', 'the field is cleared');

    await win.fill('#network-port', String(port));
    await win.locator('#network-port').dispatchEvent('change');
    await win.locator('#network-enabled:not([disabled])').waitFor();
    await win.check('#network-enabled');
    await win.locator('#network-status', { hasText: 'Network access is on.' }).waitFor({ timeout: 15000 });

    const addresses = await win.locator('#network-addresses code').allInnerTexts();
    assert.ok(addresses.length >= 1);
    assert.ok(addresses.every((a) => a.startsWith('https://') && a.endsWith(`:${port}`)), addresses.join(', '));
    // Under More, so it is read whether or not that is open.
    const shown = await win.locator('#network-fingerprint').textContent();
    assert.match(shown, /^This computer's certificate, SHA-256 fingerprint: ([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
    // The pairing code for the phone app is drawn beside it.
    await win.locator('#network-pairing-qr svg path').waitFor();
    const pairing = (await win.evaluate(() => window.electronAPI.networkGetState())).status.pairing;
    assert.match(pairing.code, new RegExp(`^dwmcontrol://pair\\?v=1&k=[A-Za-z0-9_-]{43}&p=${port}&a=`));

    const keyFile = path.join(tmp, 'user-data', 'network-tls-key.pem');
    // Windows has no owner-only file mode; there the files are protected by the user profile's own permissions.
    const ownerOnly = (file) => process.platform === 'win32' || (fs.statSync(file).mode & 0o777) === 0o600;
    assert.ok(ownerOnly(keyFile), 'the private key is readable by its owner only');
    const saved = fs.readFileSync(path.join(tmp, 'user-data', 'network-access.json'), 'utf8');
    assert.equal(saved.includes(password), false, 'the password itself is never written down');
    assert.ok(ownerOnly(path.join(tmp, 'user-data', 'network-access.json')), 'settings are readable by their owner only');
    await win.screenshot({ path: path.join(os.tmpdir(), 'dwm-desktop-network-tab.png') });
  });

  it('serves a real browser, view only at first, then whatever the owner switches on', async () => {
    const origin = `https://127.0.0.1:${port}`;
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      const page = await context.newPage();
      const remoteProblems = [];
      page.on('pageerror', (error) => remoteProblems.push(error.message));
      await page.goto(`http://127.0.0.1:${port}/`);            // typed without https
      await page.waitForURL(`${origin}/login`);
      await page.fill('#login-password', password);
      await page.click('#login-submit');
      await page.waitForURL(`${origin}/`);
      await page.locator('#remote-badge', { hasText: 'Remote · view only' }).waitFor({ timeout: 15000 });
      assert.equal(await page.evaluate(() => window.electronAPI.getAppVersion()), require('../package.json').version);
      assert.deepEqual(await page.evaluate(() => window.electronAPI.svWsList().then((r) => r.workspaces.map((w) => w.name))), ['From the window'],
        'the browser sees what the desktop window saved');

      // View only: the browser may not save.
      const refused = await page.evaluate(() => window.electronAPI.svWsSave({ name: 'x', schematic: {} }).then(() => 'saved', (e) => e.message));
      assert.match(refused, /saving workspaces and logs is turned off on the host/);

      // The owner sees the browser, and flips a switch in the desktop window.
      await win.click('#settings-tab-control');
      await win.click('#settings-tab-network');
      await win.locator('#network-sessions', { hasText: '1 signed in, 1 open now.' }).waitFor({ timeout: 10000 });
      await win.check('#network-perm-files');
      await page.locator('#remote-badge', { hasText: 'Remote · limited' }).waitFor({ timeout: 10000 });
      const saved = await page.evaluate(() => window.electronAPI.svWsSave({ name: 'From the browser', schematic: { n: 2 } }));
      assert.equal(saved.success, true);
      const seen = await win.evaluate(() => window.electronAPI.svWsList().then((r) => r.workspaces.map((w) => w.name).sort()));
      assert.deepEqual(seen, ['From the browser', 'From the window']);

      await win.check('#network-allow-all');
      await page.locator('#remote-badge').filter({ hasText: /^Remote$/ }).waitFor({ timeout: 10000 });
      assert.equal(await win.isDisabled('#network-perm-firmware'), true, 'the single switches are locked while everything is allowed');

      // Sign everyone out from the desktop.
      await win.click('#network-sign-out-all');
      await page.waitForURL(`${origin}/login`, { timeout: 15000 });
      await win.locator('#network-sessions', { hasText: 'None.' }).waitFor();
      assert.deepEqual(remoteProblems, []);
    } finally {
      await browser.close();
    }
  });

  it('keeps the owner\'s settings out of reach of a signed-in browser', async () => {
    const browser = await TestBrowser.signIn(`https://127.0.0.1:${port}`, password);
    for (const channel of ['network-update', 'network-set-password', 'network-get-state', 'network-sign-out-all', 'select-hex-file', 'install-update']) {
      assert.equal((await browser.post(`/api/rpc/${channel}`, { args: [{ enabled: false }] })).status, 404, channel);
    }
  });

  it('still runs the rest of the app: demo meters, every tab, the firmware device check', async () => {
    // Demo mode gives two meters without hardware; they come from the host and go through the same cards and gauges.
    await win.click('#settings-tab-general');
    await win.check('#general-demo-mode');
    await win.keyboard.press('Escape');
    await win.locator('#app-settings-dialog').waitFor({ state: 'hidden' });
    const steady = win.locator('#meter-demo-steady-gauge-sr-L');
    const voice = win.locator('#meter-demo-voice-gauge-sr-L');
    await steady.filter({ hasText: /watts of .* full scale/ }).waitFor({ timeout: 15000 });
    await voice.filter({ hasText: /watts of .* full scale/ }).waitFor({ timeout: 15000 });
    const first = await voice.innerText();
    await win.waitForFunction((before) => document.getElementById('meter-demo-voice-gauge-sr-L').textContent !== before, first, { timeout: 15000 });

    for (const tab of ['firmware', 'deembed', 'siteview', 'control']) {
      await win.click(`#tab-${tab}`);
      await win.locator(`#${tab}-panel`).waitFor({ state: 'visible' });
      assert.equal(await win.getAttribute(`#tab-${tab}`, 'aria-selected'), 'true', tab);
    }

    // The firmware tab asks the main process for update-mode devices. None is attached
    // (and a source checkout may have no dfu-util at all): either way it answers and the
    // button comes back.
    await win.click('#tab-firmware');
    await win.click('#refresh-devices-btn');
    await win.locator('#refresh-devices-btn:not([disabled])').waitFor({ timeout: 15000 });
    await win.click('#tab-control');

    await win.click('#settings-button');
    await win.click('#settings-tab-general');
    await win.uncheck('#general-demo-mode');
    await steady.waitFor({ state: 'detached', timeout: 10000 });
    await win.click('#settings-tab-network');
  });

  it('reads the meters in the main process, with nothing to switch on', async () => {
    assert.deepEqual(await win.evaluate(() => [window.dwm._hostActive(), window.dwm.hostIsThisComputer]), [true, true]);
    const subscribed = await win.evaluate(() => window.electronAPI.metersSubscribe());
    assert.equal(subscribed.enabled, true);
    assert.ok(Array.isArray(subscribed.meters));
    await win.click('#settings-tab-control');
    await win.locator('#global-timing-ms').waitFor({ state: 'visible' });
    assert.equal(await win.locator('#control-host-polling').count(), 0);
    await win.click('#settings-tab-network');
  });

  it('stops serving the moment the owner turns it off, and reported no errors throughout', async () => {
    await win.uncheck('#network-enabled');
    await win.locator('#network-status', { hasText: 'Network access is off.' }).waitFor();
    await assert.rejects(request(`https://127.0.0.1:${port}`, '/login'), /ECONNREFUSED/);
    assert.deepEqual(problems, []);
  });
});
