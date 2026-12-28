'use strict';
// DWM Control opened in a real browser over the network server, on simulated meters.
// Run with: npm run test:e2e            (Chromium)
//           DWM_E2E_BROWSER=firefox npm run test:e2e
//           DWM_E2E_BROWSER=webkit  npm run test:e2e
const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  BROWSER, METER_A, METER_B, launchBrowser, openPage, signIn, waitForMeters, readingOf, startSimServer,
} = require('./helpers');

const HEX = ':020000040800F2\n:0400000001020304F2\n:00000001FF\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let browser;
let server;
let pages;

before(async () => { browser = await launchBrowser(); });
after(async () => { if (browser) await browser.close(); });

async function start(options = {}) {
  server = await startSimServer(options);
  return server;
}
async function page(options) {
  const p = await openPage(browser, options);
  pages.push(p);
  return p;
}

beforeEach(() => { pages = []; server = null; });
afterEach(async () => {
  for (const p of pages) await p.context().close();
  if (server) await server.stop();
});

function assertHealthy(p) {
  assert.deepEqual(p.problems, [], `${BROWSER}: the page reported problems`);
}

describe(`[${BROWSER}] signing in`, () => {
  it('asks for the password, explains a wrong one, and opens the app on the right one', async () => {
    await start();
    const p = await page();
    await p.goto(`${server.origin}/`);
    await p.waitForURL(`${server.origin}/login`);
    assert.equal(await p.title(), 'DWM Control - Sign in');
    assert.equal(await p.getByLabel('Password', { exact: true }).count(), 1, 'the field has a label');
    await p.fill('#login-password', 'typed-blind');
    await p.getByLabel('Show password').check();
    assert.equal(await p.getAttribute('#login-password', 'type'), 'text');
    await p.getByLabel('Show password').uncheck();
    assert.equal(await p.getAttribute('#login-password', 'type'), 'password');
    assert.equal(await p.locator('#login-insecure').isVisible(), false, 'the connection is encrypted');

    await p.fill('#login-password', 'not-the-password');
    await p.keyboard.press('Enter');
    await p.locator('#login-message', { hasText: 'Incorrect password.' }).waitFor();
    assert.equal(await p.inputValue('#login-password'), '');
    p.expectedProblems(/401/);

    await p.fill('#login-password', server.password);
    await p.keyboard.press('Enter');
    await p.waitForURL(`${server.origin}/`);
    await waitForMeters(p);
    assert.equal(await p.locator('#remote-badge').innerText(), 'Remote · view only');
    assertHealthy(p);
  });

  it('fits a phone screen', async () => {
    await start();
    const p = await page({ viewport: { width: 390, height: 844 } });
    await p.goto(`${server.origin}/login`);
    const overflow = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `no sideways scrolling on the sign-in page (${overflow}px)`);
    const box = await p.locator('#login-submit').boundingBox();
    assert.ok(box.height >= 40, 'the button is big enough to tap');
    await signIn(p, server);
    await waitForMeters(p);
    assertHealthy(p);
  });

  it('keeps a signed-out browser out, including with the back button', async () => {
    await start();
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await p.click('#remote-signout');
    await p.waitForURL(`${server.origin}/login`);
    await p.goto(`${server.origin}/`);
    await p.waitForURL(`${server.origin}/login`);
    const api = await p.evaluate(() => fetch('/api/session').then((r) => r.status));
    assert.equal(api, 401);
    p.expectedProblems(/401/);
    assertHealthy(p);
  });
});

describe(`[${BROWSER}] encryption`, () => {
  it('takes a browser that types a plain http address to the encrypted page', async () => {
    await start();
    const p = await page();
    await p.goto(`http://127.0.0.1:${server.port}/`);
    await p.waitForURL(`https://127.0.0.1:${server.port}/login`);
    await p.fill('#login-password', server.password);
    await p.click('#login-submit');
    await p.waitForURL(`https://127.0.0.1:${server.port}/`);
    await waitForMeters(p);
    assertHealthy(p);
  });

  it('still works, and says so on the sign-in page, when the owner turns encryption off', async () => {
    await start({ config: { encrypt: false } });
    assert.match(server.origin, /^http:/);
    const p = await page();
    await p.goto(`${server.origin}/`);
    await p.waitForURL(`${server.origin}/login`);
    assert.equal(await p.locator('#login-insecure').isVisible(), true);
    assert.match(await p.locator('#login-insecure').innerText(), /not encrypted/);
    await p.fill('#login-password', server.password);
    await p.click('#login-submit');
    await p.waitForURL(`${server.origin}/`);
    await waitForMeters(p);
    assertHealthy(p);
  });
});

describe(`[${BROWSER}] live readings`, () => {
  it('shows both meters and follows their readings', async () => {
    await start({ permissions: { allowAll: true } });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    assert.match(await readingOf(p, METER_A), /^AVG 47\.\d watts of 200 watts full scale$/);
    assert.match(await readingOf(p, METER_B), /^AVG 1\.\d+ watts of 200 watts full scale$/);

    server.meters[0].watts = 150;
    await p.waitForFunction((sid) => /^AVG 147/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_A.sid, { timeout: 10000 });
    assert.equal(await p.locator('#remote-badge').innerText(), 'Remote');
    assertHealthy(p);
  });

  it('lets a second listener come and go without disturbing the page', async () => {
    await start({ permissions: { allowAll: true } });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    // Someone watching the same events (a script in the console, an add-on) adds a
    // listener and takes it away again, both ways the client offers.
    const seen = await p.evaluate(async () => {
      let count = 0;
      const first = () => { count += 1; };
      const second = () => { count += 1; };
      const unsubscribe = window.RemoteAccess.on('serial-data', first);
      window.RemoteAccess.on('serial-data', second);
      await new Promise((resolve) => setTimeout(resolve, 1200));
      unsubscribe();
      window.RemoteAccess.off('serial-data', second);
      return count;
    });
    assert.ok(seen > 4, `the extra listeners saw ${seen} events`);
    // The page's own listener is still there: readings keep following the meter.
    server.meters[0].watts = 120;
    await p.waitForFunction((sid) => /^AVG 11\d/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_A.sid, { timeout: 10000 });
    assertHealthy(p);
  });

  it('serves two browsers at once without mixing them up', async () => {
    await start({ permissions: { allowAll: true } });
    const a = await page();
    const b = await page();
    await signIn(a, server);
    await signIn(b, server);
    await Promise.all([waitForMeters(a), waitForMeters(b)]);
    await sleep(1500); // both polling the same two meters
    assert.equal(server.sim.serialManager.openCount.get(METER_A.path), 1, 'the port was opened once and shared');
    const wire = server.meters[0].frames.map((f) => f.req).filter(Boolean);
    assert.equal(new Set(wire).size, wire.length, 'every frame on the wire had its own request id');

    server.meters[1].watts = 9;
    for (const p of [a, b]) {
      await p.waitForFunction((sid) => /^AVG 8\.8/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_B.sid, { timeout: 10000 });
    }
    // One browser leaving must not disturb the other.
    await a.context().close();
    pages.splice(pages.indexOf(a), 1);
    server.meters[0].watts = 20;
    await b.waitForFunction((sid) => /^AVG 19\.6/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_A.sid, { timeout: 10000 });
    assertHealthy(b);
  });

  it('recovers by itself when the connection drops', async () => {
    await start({ permissions: { allowAll: true } });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    // Cut the event stream from the server side, as a flaky network would.
    for (const client of server.service.server.clients.values()) client.stream.destroy();
    server.meters[0].watts = 77;
    await p.waitForFunction((sid) => /^AVG 75\.\d/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_A.sid, { timeout: 15000 });
    assert.equal(await p.locator('#remote-connection-banner:visible').count(), 0);
    assert.equal(server.sim.serialManager.openCount.get(METER_A.path), 1, 'the meter stayed connected throughout');
    p.expectedProblems(/Failed to load resource|events|network/i);
    assertHealthy(p);
  });

  it('goes back to the sign-in page when the owner signs everyone out', async () => {
    await start({ permissions: { allowAll: true } });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    server.service.signOutAll();
    await p.waitForURL(`${server.origin}/login`, { timeout: 15000 });
    assert.equal(server.sim.serialManager.isOpen(METER_A.path), false, 'its meters were released');
  });
});

describe(`[${BROWSER}] when the host polls the meters itself`, () => {
  const snaps = (meter) => meter.frames.filter((f) => f.cmd === 'pwr.snap').length;
  async function openConfig(p, meter) {
    await p.locator(`#meter-card-${meter.sid} [data-meter-action="toggle-cfg"]`).click();
    await p.locator(`#meter-${meter.sid}-cfg-range`).waitFor({ state: 'visible' });
  }

  it('shows both meters and follows their readings, without the browser touching a port', async () => {
    await start({ hostPolling: true });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    assert.match(await readingOf(p, METER_A), /^AVG 47\.\d watts of 200 watts full scale$/);
    server.meters[0].watts = 150;
    await p.waitForFunction((sid) => /^AVG 147/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_A.sid, { timeout: 10000 });
    assert.deepEqual(await p.evaluate(() => [window.dwm.hostPollingMode, window.dwm.hostIsThisComputer]), ['host', false]);
    for (const port of server.core.hub.ports.values()) {
      assert.deepEqual([...port.clients], ['meter-service'], 'only the host holds the port');
    }
    assertHealthy(p);
  });

  it('a second browser adds nothing to the meter\'s traffic', async () => {
    await start({ hostPolling: true });
    const first = await page();
    await signIn(first, server);
    await waitForMeters(first);
    const rate = async () => { const from = snaps(server.meters[0]); await sleep(2000); return snaps(server.meters[0]) - from; };
    const alone = await rate();
    const second = await page();
    await signIn(second, server);
    await waitForMeters(second);
    const shared = await rate();
    assert.ok(alone >= 5, `the host is polling (${alone} readings in 2 s)`);
    assert.ok(shared <= alone * 1.25 + 2, `alone ${alone}, with a second browser ${shared}`);
    assertHealthy(first);
    assertHealthy(second);
  });

  it('changes a meter setting when the host allows it, and another browser sees it', async () => {
    await start({ hostPolling: true, permissions: { meterSettings: true } });
    const p = await page();
    const watcher = await page();
    await signIn(p, server);
    await signIn(watcher, server);
    await waitForMeters(p);
    await waitForMeters(watcher);
    await openConfig(p, METER_A);
    await p.selectOption(`#meter-${METER_A.sid}-cfg-range`, '2');
    for (const view of [p, watcher]) {
      await view.waitForFunction((sid) => /of 400 watts full scale$/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_A.sid, { timeout: 10000 });
    }
    assert.equal(server.meters[0].cfg.range, '2');
    assert.equal(server.meters[1].cfg.range, '1', 'the other meter was not touched');
    assertHealthy(p);
    assertHealthy(watcher);
  });

  it('refuses the same change in view-only mode, says why, and leaves the meter alone', async () => {
    await start({ hostPolling: true });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await openConfig(p, METER_A);
    await p.locator(`#meter-${METER_A.sid}-cfg-range`).evaluate((el) => { el.value = '2'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await p.locator('.remote-notice', { hasText: 'changing meter settings is turned off on the host' }).waitFor({ timeout: 10000 });
    await sleep(500);
    assert.equal(server.meters[0].cfg.range, '1');
    assert.equal(server.meters[0].commands().includes('cfg.set'), false, 'no setting command reached the meter');
    assertHealthy(p);
  });

  it('shows who polls in Settings, with nothing for a browser to change', async () => {
    await start({ hostPolling: true });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await p.evaluate(() => window.dwm.openSettings('control'));
    const box = p.locator('#control-host-polling');
    await box.waitFor({ state: 'visible' });
    assert.equal(await box.isChecked(), true);
    assert.equal(await box.isDisabled(), true);
    assert.match(await p.locator('#control-host-polling-help').innerText(), /Set on the host computer\. It is on\./);
    assertHealthy(p);
  });

  it('shows the host\'s demo meters beside the real ones, with the switch out of a browser\'s reach', async () => {
    await start({ hostPolling: true, hostDemo: true });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p, ['forward', 'reflected', 'Demo Steady', 'Demo Voice']);
    assert.match(await p.locator('#meter-demo-steady-gauge-sr-L').innerText(), /^AVG [\d.]+ watts of 100 watts full scale$/);
    await p.evaluate(() => window.dwm.openSettings('general'));
    const box = p.locator('#general-demo-mode');
    await box.waitFor({ state: 'visible' });
    assert.equal(await box.isChecked(), true);
    assert.equal(await box.isDisabled(), true);
    await p.keyboard.press('Escape');
    await server.core.setHostDemo(false);
    await p.locator('#meter-card-demo-steady').waitFor({ state: 'detached', timeout: 10000 });
    await p.locator('.meter-card-name', { hasText: 'forward' }).first().waitFor({ state: 'visible' });
    assertHealthy(p);
  });

  it('draws a meter that appears while a control on the board is in use, once the control is let go', async () => {
    await start({ hostPolling: true });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    // The board will not redraw under a control that has the focus.
    await p.locator(`#meter-card-${METER_A.sid} .meter-layout-select`).first().focus();
    server.core.setHostDemo(true);
    await sleep(1500);
    assert.equal(await p.locator('#meter-card-demo-steady').count(), 0, 'not drawn under the user\'s hands');
    await p.evaluate(() => document.activeElement.blur());
    await p.locator('#meter-card-demo-steady').waitFor({ state: 'visible', timeout: 5000 });
    await p.locator('#meter-card-demo-voice').waitFor({ state: 'visible', timeout: 5000 });
    // And one that goes while a control is in use is taken away afterwards.
    await p.locator(`#meter-card-${METER_A.sid} .meter-layout-select`).first().focus();
    server.core.setHostDemo(false);
    await sleep(1500);
    await p.evaluate(() => document.activeElement.blur());
    await p.locator('#meter-card-demo-steady').waitFor({ state: 'detached', timeout: 5000 });
    assertHealthy(p);
  });

  it('carries on when the host goes back to letting each viewer poll', async () => {
    await start({ hostPolling: true });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await server.core.setHostPolling(false);
    await p.waitForFunction(() => window.dwm.hostPollingMode === 'local', null, { timeout: 10000 });
    server.meters[0].watts = 150;
    // The card is taken down and put back as the browser takes over the polling.
    await p.waitForFunction((sid) => /^AVG 147/.test(document.getElementById(`meter-${sid}-gauge-sr-L`)?.textContent || ''), METER_A.sid, { timeout: 20000 });
    assertHealthy(p);
  });
});

describe(`[${BROWSER}] remote control`, () => {
  async function openConfig(p, meter) {
    await p.locator(`#meter-card-${meter.sid} [data-meter-action="toggle-cfg"]`).click();
    await p.locator(`#meter-${meter.sid}-cfg-range`).waitFor({ state: 'visible' });
  }

  it('changes a meter setting when the host allows it', async () => {
    await start({ permissions: { meterSettings: true } });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    assert.equal(await p.locator('#remote-badge').innerText(), 'Remote · limited');
    await openConfig(p, METER_A);
    await p.selectOption(`#meter-${METER_A.sid}-cfg-range`, '2');
    await p.waitForFunction((sid) => /of 400 watts full scale$/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_A.sid, { timeout: 10000 });
    assert.equal(server.meters[0].cfg.range, '2');
    assert.equal(server.meters[1].cfg.range, '1', 'the other meter was not touched');
    assertHealthy(p);
  });

  it('refuses the same change in view-only mode, says why, and leaves the meter alone', async () => {
    await start();
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await openConfig(p, METER_A);
    const select = p.locator(`#meter-${METER_A.sid}-cfg-range`);
    assert.equal(await select.evaluate((el) => getComputedStyle(el).pointerEvents), 'none', 'the control is shown as unavailable');
    // Go around the dimmed control the way a keyboard or a script could.
    await select.evaluate((el) => { el.value = '2'; el.dispatchEvent(new Event('change', { bubbles: true })); });
    await p.locator('.remote-notice', { hasText: 'changing meter settings is turned off on the host' }).waitFor({ timeout: 10000 });
    await sleep(500);
    assert.equal(server.meters[0].cfg.range, '1');
    assert.equal(server.meters[0].commands().includes('cfg.set'), false, 'no setting command reached the meter');
    assert.match(await readingOf(p, METER_A), /of 200 watts full scale$/);
    assertHealthy(p);
  });

  it('follows the host switches while the page is open', async () => {
    await start();
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    assert.equal(await p.locator('#remote-badge').innerText(), 'Remote · view only');

    await server.service.update({ permissions: { meterSettings: true } });
    await p.locator('#remote-badge', { hasText: 'Remote · limited' }).waitFor({ timeout: 10000 });
    await openConfig(p, METER_B);
    await p.selectOption(`#meter-${METER_B.sid}-cfg-range`, '0');
    await p.waitForFunction((sid) => /of 100 watts full scale$/.test(document.getElementById(`meter-${sid}-gauge-sr-L`).textContent), METER_B.sid, { timeout: 10000 });
    assert.equal(server.meters[1].cfg.range, '0');

    await server.service.update({ permissions: { allowAll: true } });
    await p.locator('#remote-badge').filter({ hasText: /^Remote$/ }).waitFor({ timeout: 10000 });
    assertHealthy(p);
  });

  it('shows the remote view of Settings > Network, with nothing to change', async () => {
    await start({ permissions: { meterSettings: true, firmware: true } });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await p.click('#settings-button');
    await p.click('#settings-tab-network');
    const summary = p.locator('#network-remote-summary');
    await summary.waitFor({ state: 'visible' });
    assert.equal(await summary.innerText(),
      'You are connected to sim-host over the network. Allowed: change meter settings, update firmware. Turned off on the host: restart meters, save workspaces and logs, send raw commands.');
    assert.equal(await p.locator('#network-host').isVisible(), false);
    assert.equal(await p.locator('#network-password').isVisible(), false);
    assert.equal(await p.locator('#update-panel').isVisible(), false, 'app updates belong to the host');
    await p.click('#network-remote-signout');
    await p.waitForURL(`${server.origin}/login`);
    p.expectedProblems(/401/);
    assertHealthy(p);
  });
});

describe(`[${BROWSER}] firmware from the browser`, () => {
  let hexFile;
  before(() => {
    hexFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-e2e-')), 'DWMV2_test.hex');
    fs.writeFileSync(hexFile, HEX);
  });
  after(() => fs.rmSync(path.dirname(hexFile), { recursive: true, force: true }));

  it('uploads a chosen file to the host and flashes the selected device', async () => {
    await start({ permissions: { firmware: true } });
    server.sim.dfu.devices = [{ vid: '0483', pid: 'df11', serial: '207733835442', alt: 0, name: 'Internal Flash' }];
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await p.click('#tab-firmware');
    await p.click('#refresh-devices-btn');
    await p.locator('#device-combo option', { hasText: 'SN: 207733835442' }).waitFor({ state: 'attached', timeout: 10000 });

    const chooser = p.waitForEvent('filechooser');
    await p.click('#select-file-btn');
    await (await chooser).setFiles(hexFile);
    await p.locator('#file-name', { hasText: 'DWMV2_test.hex' }).waitFor({ timeout: 10000 });
    await p.locator('#upload-btn:not([disabled])').waitFor({ timeout: 10000 });
    await p.click('#upload-btn');
    await p.waitForFunction(() => /complete/i.test(document.getElementById('progress-text').textContent)
      && document.getElementById('progress-fill').style.width === '100%', null, { timeout: 15000 });

    assert.equal(server.sim.dfu.uploads.length, 1);
    assert.equal(server.sim.dfu.uploads[0].serial, '207733835442');
    assert.equal(path.dirname(server.sim.dfu.uploads[0].hexPath), server.core.firmware.uploadsDir);
    assert.equal(fs.readFileSync(server.sim.dfu.uploads[0].hexPath, 'utf8'), HEX);
    assertHealthy(p);
  });

  it('is unavailable in view-only mode', async () => {
    await start();
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    await p.click('#tab-firmware');
    assert.equal(await p.locator('#select-file-btn').evaluate((el) => getComputedStyle(el).pointerEvents), 'none');
    const result = await p.evaluate(() => window.electronAPI.uploadFirmware({ hexFilePath: '/tmp/x.hex', deviceInfo: {} }));
    assert.equal(result.success, false);
    assert.equal(result.notAllowed, true);
    assert.equal(server.sim.dfu.uploads.length, 0);
  });
});

describe(`[${BROWSER}] on a phone`, () => {
  it('fits a narrow screen: nothing cut off, every tab reachable, one meter per row', async () => {
    await start({ permissions: { meterSettings: true } });
    const p = await page({ viewport: { width: 390, height: 844 } });
    await signIn(p, server);
    await waitForMeters(p);

    const layout = await p.evaluate(() => {
      const box = (el) => { const r = el.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) }; };
      const visible = (sel) => [...document.querySelectorAll(sel)].filter((el) => el.offsetParent !== null);
      return {
        width: document.documentElement.clientWidth,
        scrollWidth: document.documentElement.scrollWidth,
        tabs: visible('.tab-button').map((el) => ({ text: el.textContent.trim(), ...box(el) })),
        actions: ['#remote-badge', '#remote-signout', '#settings-button'].map((sel) => ({ sel, ...box(document.querySelector(sel)) })),
        cards: visible('.meter-card').map(box),
        buttons: visible('.meter-card-header-right button').map((el) => ({ text: el.textContent.trim(), ...box(el) })),
      };
    });

    assert.equal(layout.scrollWidth, layout.width, 'the page does not scroll sideways');
    assert.deepEqual(layout.tabs.map((t) => t.text), ['Control', 'Firmware Upload', 'De-Embed', 'Site View']);
    for (const item of [...layout.tabs, ...layout.actions, ...layout.buttons]) {
      assert.ok(item.left >= 0 && item.right <= layout.width, `${item.text || item.sel} is inside the screen (${item.left}..${item.right})`);
    }
    for (const item of [...layout.tabs, ...layout.buttons]) assert.ok(item.height >= 40, `${item.text} is tall enough to tap (${item.height}px)`);
    assert.equal(layout.cards.length, 2);
    assert.ok(layout.cards[1].top > layout.cards[0].top + 100, 'the second meter is below the first');
    assert.ok(layout.cards.every((c) => c.width > layout.width * 0.9), 'each meter uses the full width');

    await p.click('#tab-firmware');
    await p.locator('#firmware-panel').waitFor({ state: 'visible' });
    await p.click('#tab-control');
    assert.match(await readingOf(p, METER_A), /watts of 200 watts full scale$/);
    assertHealthy(p);
  });
});

describe(`[${BROWSER}] the page itself`, () => {
  it('cannot be framed by another site and loads nothing from elsewhere', async () => {
    await start({ permissions: { allowAll: true } });
    const p = await page();
    const hosts = new Set();
    p.on('request', (request) => hosts.add(new URL(request.url()).host));
    await signIn(p, server);
    await waitForMeters(p);
    assert.deepEqual([...hosts], [`127.0.0.1:${server.port}`]);
    const response = await p.request.get(`${server.origin}/`);
    assert.equal(response.headers()['x-frame-options'], 'DENY');
    assert.match(response.headers()['content-security-policy'], /frame-ancestors 'none'/);
  });

  it('keeps the session cookie away from scripts', async () => {
    await start();
    const p = await page();
    await signIn(p, server);
    assert.equal(await p.evaluate(() => document.cookie), '');
    const cookies = await p.context().cookies();
    assert.equal(cookies.length, 1);
    assert.equal(cookies[0].httpOnly, true);
    assert.equal(cookies[0].sameSite, 'Strict');
    assert.equal(cookies[0].secure, true);
    assert.match(cookies[0].name, /^__Host-/);
  });

  it('refuses another site trying to use a signed-in browser', async () => {
    await start({ permissions: { allowAll: true } });
    const p = await page();
    await signIn(p, server);
    await waitForMeters(p);
    // The same browser, on a page from a different origin (localhost is not 127.0.0.1).
    const other = await p.context().newPage();
    await other.goto(`https://localhost:${server.port}/login`);
    const attempt = await other.evaluate(async (origin) => {
      const tries = {};
      try {
        const r = await fetch(`${origin}/api/rpc/write-serial`, {
          method: 'POST', credentials: 'include', mode: 'no-cors',
          headers: { 'Content-Type': 'text/plain' },
          body: JSON.stringify({ args: [{ portPath: '/dev/ttyACM0', data: 'proto=2 type=cmd cmd=sys.rst req=1\r\n' }] }),
        });
        tries.simple = r.type;
      } catch (e) { tries.simple = `error: ${e.message}`; }
      try {
        const r = await fetch(`${origin}/api/rpc/write-serial`, {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Remote-Request': '1', 'X-Remote-Client': 'abcdefghijklmnop0123' },
          body: JSON.stringify({ args: [{ portPath: '/dev/ttyACM0', data: 'proto=2 type=cmd cmd=sys.rst req=1\r\n' }] }),
        });
        tries.custom = `status ${r.status}`;
      } catch (e) { tries.custom = 'blocked'; }
      try {
        const r = await fetch(`${origin}/api/session`, { credentials: 'include' });
        tries.read = `status ${r.status}`;
      } catch (e) { tries.read = 'blocked'; }
      return tries;
    }, server.origin);
    assert.equal(attempt.custom, 'blocked', 'the browser will not send the required header cross-origin');
    assert.equal(attempt.read, 'blocked', 'and cannot read anything back');
    await sleep(300);
    assert.equal(server.meters[0].commands().includes('sys.rst'), false, 'the forged restart never reached a meter');
    await other.close();
  });
});
