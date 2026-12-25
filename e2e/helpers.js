'use strict';
// Shared setup for the browser tests: a real browser (Chromium, Firefox or WebKit,
// chosen with DWM_E2E_BROWSER) driving the real network server on simulated meters.
const playwright = require('playwright');
const { startSimServer } = require('../test/helpers/sim-server');

const BROWSER = process.env.DWM_E2E_BROWSER || 'chromium';
if (!['chromium', 'firefox', 'webkit'].includes(BROWSER)) throw new Error(`Unknown DWM_E2E_BROWSER: ${BROWSER}`);

const METER_A = { key: 'port:/dev/ttyACM0', sid: 'port--dev-ttyACM0', path: '/dev/ttyACM0' };
const METER_B = { key: 'port:/dev/ttyACM1', sid: 'port--dev-ttyACM1', path: '/dev/ttyACM1' };

function launchBrowser() {
  return playwright[BROWSER].launch();
}

// Opens a page that records everything that should not happen on a healthy page.
async function openPage(browser, options = {}) {
  // The server encrypts with a certificate it made for itself, which no browser knows yet.
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 }, acceptDownloads: true, ignoreHTTPSErrors: true, ...options });
  const page = await context.newPage();
  const problems = [];
  page.on('pageerror', (error) => {
    // WebKit writes "Fetch API cannot load <url> due to access control checks" to its
    // console for every request a navigation cancels (signing out, a reload), whether or
    // not the page handles the failure, and Playwright reports that line as a page error.
    // It is the same event as the cancelled requests ignored below. The app only talks to
    // its own origin; a real cross-origin failure would still fail the Chromium and
    // Firefox runs, which word it differently.
    if (/due to access control checks/.test(error.message)) return;
    problems.push(`page error: ${error.message}`);
  });
  page.on('console', (message) => {
    if (message.type() === 'error') problems.push(`console error: ${message.text()}`);
  });
  page.on('requestfailed', (request) => {
    const reason = request.failure() ? request.failure().errorText : '';
    // A page that navigates away or is closed cancels its event stream and in-flight polls.
    if (/abort|cancel|NS_BINDING_ABORTED|Load request cancelled/i.test(reason)) return;
    problems.push(`request failed: ${request.method()} ${request.url()} ${reason}`);
  });
  page.problems = problems;
  page.expectedProblems = (pattern) => {
    for (let i = problems.length - 1; i >= 0; i--) if (pattern.test(problems[i])) problems.splice(i, 1);
  };
  return page;
}

async function signIn(page, server, password = server.password) {
  await page.goto(`${server.origin}/`);
  await page.waitForURL(`${server.origin}/login`);
  await page.fill('#login-password', password);
  await page.click('#login-submit');
  await page.waitForURL(`${server.origin}/`);
}

// Waits until both simulated meters are connected and showing live readings.
async function waitForMeters(page, names = ['forward', 'reflected']) {
  for (const name of names) {
    await page.locator('.meter-card-name', { hasText: name }).first().waitFor({ state: 'visible', timeout: 20000 });
  }
  // The gauges are drawn on a canvas; the same reading is kept as text for screen readers.
  await page.waitForFunction((count) => {
    const readings = [...document.querySelectorAll('.meter-card [id$="-gauge-sr-L"]')];
    return readings.length >= count && readings.every((el) => /\d watts of \d+ watts full scale/.test(el.textContent));
  }, names.length, { timeout: 20000 });
}

// The live "AVG 47.2 watts of 200 watts full scale" text of a meter's left gauge.
function readingOf(page, meter) {
  return page.evaluate((sid) => {
    const el = document.getElementById(`meter-${sid}-gauge-sr-L`);
    return el ? el.textContent : null;
  }, meter.sid);
}

module.exports = { BROWSER, METER_A, METER_B, launchBrowser, openPage, signIn, waitForMeters, readingOf, startSimServer };
