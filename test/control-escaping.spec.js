'use strict';
// Text that comes from a meter or from another computer (a name, a key, a firmware string,
// a command list) is shown as text. It must never become markup in the window, where it
// would run with the window's access to meters and firmware.
const { describe, it, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadRenderer, makeControlStub, ROOT } = require('./helpers/renderer-harness');

const HOSTILE = '"><img src=x onerror=alert(1)><script>alert(2)</script>\'`';
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

// Markup the hostile text would add if it were not escaped.
function assertInert(html, what) {
  assert.doesNotMatch(html, /<img src=x|<script>alert|onerror=alert\(1\)>/, `${what}: the text became markup`);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/, `${what}: the text is shown, escaped`);
}

let ctl;
before(() => loadRenderer());
beforeEach(() => { ctl = makeControlStub(); });

describe('text from a meter or another computer', () => {
  it('is escaped by one helper, for element text and for attribute values', () => {
    assert.equal(ctl.escapeHtml('<a href="x" title=\'y\'>&`'), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&#96;');
    assert.equal(ctl.escapeHtml(null), '');
    assert.equal(ctl.escapeHtml(undefined), '');
    assert.equal(ctl.escapeHtml(42), '42');
  });

  it('cannot add markup to a meter card through its name or its key', () => {
    const record = { key: `port:${HOSTILE}`, friendlyName: HOSTILE, connectionState: 'connected', portPath: HOSTILE, apiUid: HOSTILE, elementId: 1, elementRating: 100, state: ctl.createMeterState() };
    ctl.meterRegistry.set(record.key, record);
    const html = ctl.renderMeterCard(record);
    assertInert(html, 'meter card');
    assert.equal((html.match(/<div class="meter-card"/g) || []).length, 1);
    // The key attribute holds the whole key and nothing spills out of it.
    const attr = /data-meter-key="([^"]*)"/.exec(html)[1];
    assert.equal(attr, ctl.escapeHtml(record.key));
  });

  it('cannot add markup to the meter choices of an SWR card', () => {
    ctl.meterRegistry.set(`port:${HOSTILE}`, { key: `port:${HOSTILE}`, friendlyName: HOSTILE, portPath: `/dev/${HOSTILE}` });
    const html = ctl._swrMeterOptions('', '');
    assertInert(html, 'SWR options');
    assert.equal((html.match(/<option /g) || []).length, 2);
  });

  it('cannot add markup to the element list through an element type', () => {
    const html = ctl._renderElementProfileOptions({ elementProfiles: [{ elem: 1, eval: 100, etype: HOSTILE }] }, 1);
    assertInert(html.replace(/&lt;img src=x onerror=alert\(1\)&gt;/i, '&lt;img src=x onerror=alert(1)&gt;'), 'element options');
    assert.equal((html.match(/<option /g) || []).length, 1);
  });

  it('is escaped wherever the window code builds HTML from it', () => {
    const api = read('renderer/modules/control-api.js');
    assert.match(api, /v\$\{this\.escapeHtml\(fw\.version\)\}/);
    assert.match(api, /\$\{this\.escapeHtml\(fw\.deviceVersion \|\| '\?'\)\}/);
    assert.match(api, /\$\{this\.escapeHtml\(cmp\.deviceVerStr\)\}/);
    assert.match(api, /control-chip">\$\{this\.escapeHtml\(cmd\)\}/);
    const updates = read('renderer/modules/extensions.js');
    assert.match(updates, /update-notification-title">\$\{this\.escapeHtml\(title\)\}/);
    assert.match(updates, /update-notification-message">\$\{this\.escapeHtml\(message\)\}/);
    // A key is never put into a selector as it is.
    for (const file of ['renderer/modules/control.js', 'renderer/modules/control-api.js', 'renderer/modules/control-events.js']) {
      assert.doesNotMatch(read(file), /\[data-meter-key="\$\{(?!CSS\.escape\()/, file);
    }
  });
});

describe('the window\'s own policy', () => {
  const html = read('index.html');
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)[1];
  const directive = (name) => (policy.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${name} `)) || '');

  it('runs script from the app\'s own files only: no inline script, no inline handlers', () => {
    assert.equal(directive('script-src'), "script-src 'self'");
    assert.equal(directive('default-src'), "default-src 'self'");
    assert.doesNotMatch(policy, /unsafe-eval|\*|https?:/);
  });

  it('needs nothing the policy forbids', () => {
    assert.doesNotMatch(html, /<script(?![^>]*\ssrc=)[^>]*>/, 'an inline <script>');
    assert.doesNotMatch(html, /\son[a-z]+\s*=/, 'an inline handler in index.html');
    for (const file of fs.readdirSync(path.join(ROOT, 'renderer/modules')).filter((f) => f.endsWith('.js')).map((f) => `renderer/modules/${f}`).concat('renderer.js')) {
      assert.doesNotMatch(read(file), /\son[a-z]+="|javascript:|\beval\(|new Function\(/, `${file} builds an inline handler or evaluates text`);
    }
  });
});
