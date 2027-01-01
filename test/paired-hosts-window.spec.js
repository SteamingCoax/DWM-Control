'use strict';
// renderer/modules/paired-hosts.js: the window showing the Meters of other Meter Hosts,
// and the list in Settings › Network. The real interface code runs; only drawing is
// stubbed out, and the main process is a stand-in that says what the test makes it say.
const { describe, it, before, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadRenderer, makeControlStub, makeElement } = require('./helpers/renderer-harness');
const data = require('../lib/core/host-data');

const root = path.join(__dirname, '..');
const HOST = 'H'.repeat(43);
const OTHER = 'J'.repeat(43);
const LOCAL = 'usbmodem:LOCAL1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const reading = (t = 1000, watts = 5) => ({ t, inst: watts, avg: watts, peak: watts, max: watts, min: 0, dev: 0, pvolt: 12, svolt: 3.3 });
const view = (hostId, key, extra = {}) => data.meter(hostId, {
  key, state: 'connected', uid: 'UID1', name: 'tower_fwd', protocolVersion: '2', firmware: { raw: '2.6.8', version: [2, 6, 8] },
  commands: ['pwr.snap'], element: { elem: 1, etype: '30ua', eval: 100 }, elementProfiles: [{ elem: 1, etype: '30ua', eval: 100 }],
  range: { cfg: 1 }, maxPowerW: 200, brightness: 4, averagingS: 0.5, reading: reading(), historyEpoch: 0, ...extra,
});
const localView = (extra = {}) => ({ ...view(HOST, 'x'), key: LOCAL, host: undefined, hostKey: undefined, portPath: '/dev/cu.usbmodemLOCAL1', name: 'shack_fwd', ...extra });
const link = (id, extra = {}) => ({ id, name: 'Tower', state: 'connected', error: null, retryAfter: null, permissions: data.permissions({ meterSettings: true }), enabled: true, rateMs: 100, ...extra });

let P;
let main;   // what the stand-in main process answers and hears
let emit;   // sends a paired-hosts-event to the window
let seen;
let ctl;

before(() => {
  loadRenderer();
  P = globalThis.DWMControl.prototype;
});

beforeEach(() => {
  document.getElementById = () => null;
  main = { hosts: [], saved: [], calls: [], canKeep: true, answers: {} };
  const listeners = [];
  emit = (payload) => listeners.forEach((l) => l(JSON.parse(JSON.stringify(payload))));
  const heard = (name, fallback) => async (...args) => { main.calls.push([name, ...args]); return main.answers[name] || fallback(); };
  globalThis.window.electronAPI = {
    isHostWindow: () => true,
    pairedHostsSubscribe: async () => ({ success: true, hosts: JSON.parse(JSON.stringify(main.hosts)) }),
    onPairedHostsEvent: (callback) => { listeners.push(callback); },
    pairedHostsList: async () => ({ success: true, hosts: main.saved, canKeepPasswords: main.canKeep }),
    pairedHostAdd: heard('add', () => ({ success: true, host: { id: HOST, name: 'Tower' } })),
    pairedHostSetPassword: heard('password', () => ({ success: true })),
    pairedHostForget: heard('forget', () => ({ success: true })),
    meterRename: heard('rename', () => ({ success: true, name: 'new_name' })),
    meterEnterDfu: heard('dfu', () => ({ success: true })),
    openSerialPort: heard('open', () => ({ success: true })),
    writeSerial: heard('write', () => ({ success: true })),
    getLatestFirmware: heard('latest', () => ({ success: false })),
  };
  seen = { output: [], status: [], board: 0 };
  ctl = makeControlStub({
    config: { meterCardOrder: [], boardCardOrder: [], globalAutoStartPolling: false },
    appendOutput(text) { seen.output.push(text); },
    setMeterStatus(key, text, tone) { seen.status.push({ key, text, tone }); },
    announce() {},
    refreshMeterBoard() { seen.board += 1; },
    updateMeterCardUI() {}, resetMeterReadings() {}, _setMeterCardLayout() {}, appendMeterDebug() {}, updateMeterLastFrame() {},
    updateSnapshotMeterEl() {}, _updateGaugeScale() {}, _updateMeterGauges() {}, _drawMeterHistory() {},
    _updateSwrCardsForMeter() {}, _a11yOnSnapshot() {}, _fwOnReconnected() {}, _autoQueryMeterOnConnect() {},
  });
  // This window already follows its own Meter Host, which has one Meter.
  ctl._hostFollowing = true;
  ctl._hostRateMs = 60;
  ctl._hostSyncMeters([localView()]);
});

afterEach(() => {
  clearInterval(ctl._hostBoardTimer);
  delete globalThis.window.electronAPI;
});

const remoteKey = (key = 'port:a', host = HOST) => data.qualify(host, key);
const keys = () => [...ctl.meterRegistry.keys()].sort();

describe('Meters of another Meter Host in the window', () => {
  it('appear beside this computer\'s own, and say where they are', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: { [remoteKey()]: [reading(1), reading(2)] } }];
    assert.equal(await ctl.setupPairedHosts(), true);
    assert.deepEqual(keys(), [remoteKey(), LOCAL].sort());
    const record = ctl.meterRegistry.get(remoteKey());
    assert.equal(record.remoteHost, HOST);
    assert.equal(record.connectionState, 'connected');
    assert.equal(record.state.pollIntervalMs, 100, 'the other Meter Host\'s rate, not this one\'s');
    assert.equal(record.state.history.length, 2);
    assert.equal(ctl.meterRegistry.get(LOCAL).remoteHost, null);
    assert.ok(seen.output.some((line) => line === 'Connected to DWM V2 on Tower'), seen.output.join('\n'));
    assert.equal(ctl._hostPlace(record), 'on Tower');

    const card = ctl.renderMeterCard(record);
    assert.match(card, /class="meter-card meter-card-remote"/);
    assert.match(card, /aria-label="Meter DWM V2, remote, on Tower"/);
    assert.match(card, /class="meter-remote-badge"[^>]*>Remote · Tower</);
    assert.doesNotMatch(card, /check-updates/, 'firmware is updated where the meter is');
    const own = ctl.renderMeterCard(ctl.meterRegistry.get(LOCAL));
    assert.doesNotMatch(own, /meter-card-remote|meter-remote-badge|, remote,/);
    assert.match(own, /check-updates/);
  });

  it('show a Meter Host\'s name as text, whatever it is', async () => {
    main.hosts = [{ ...link(HOST, { name: '<img src=x onerror=1>"' }), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    const card = ctl.renderMeterCard(ctl.meterRegistry.get(remoteKey()));
    assert.doesNotMatch(card, /<img/);
    assert.match(card, /Remote · &lt;img src=x onerror=1&gt;&quot;/);
  });

  it('a list from one source never adds to or takes from another\'s', async () => {
    main.hosts = [
      { ...link(HOST), meters: [view(HOST, 'port:a'), view(HOST, 'port:b')], history: {} },
      { ...link(OTHER, { name: 'Barn' }), meters: [view(OTHER, 'port:a')], history: {} },
    ];
    await ctl.setupPairedHosts();
    assert.equal(keys().length, 4);

    // This computer's own list changes: the others stay.
    ctl._hostOnEvent({ type: 'meters', meters: [] });
    assert.deepEqual(keys(), [remoteKey('port:a'), remoteKey('port:b'), remoteKey('port:a', OTHER)].sort());
    ctl._hostOnEvent({ type: 'meters', meters: [localView()] });

    // One Meter Host's list changes: only its own go.
    emit({ type: 'meters', host: HOST, meters: [view(HOST, 'port:b')] });
    assert.deepEqual(keys(), [remoteKey('port:b'), remoteKey('port:a', OTHER), LOCAL].sort());

    // A list that names Meters of another source is not believed.
    emit({ type: 'meters', host: HOST, meters: [view(OTHER, 'port:zzz'), localView({ state: 'disconnected' }), view(HOST, 'port:b')] });
    assert.deepEqual(keys(), [remoteKey('port:b'), remoteKey('port:a', OTHER), LOCAL].sort());
    assert.equal(ctl.meterRegistry.get(LOCAL).connectionState, 'connected');
    emit({ type: 'meter', host: HOST, meter: view(OTHER, 'port:a', { state: 'disconnected' }) });
    emit({ type: 'meter', host: HOST, meter: localView({ state: 'disconnected' }) });
    emit({ type: 'reading', host: HOST, key: LOCAL, reading: reading(9, 999) });
    emit({ type: 'reading', host: HOST, key: remoteKey('port:a', OTHER), reading: reading(9, 999) });
    assert.equal(ctl.meterRegistry.get(remoteKey('port:a', OTHER)).connectionState, 'connected');
    assert.equal(ctl.meterRegistry.get(LOCAL).connectionState, 'connected');
    assert.notEqual(ctl.meterRegistry.get(LOCAL).hostReading.avg, 999);
    assert.notEqual(ctl.meterRegistry.get(remoteKey('port:a', OTHER)).hostReading.avg, 999);

    // This computer stops reading its own Meters: the others are still shown.
    ctl._hostWait('The host computer is not reading its meters.');
    clearTimeout(ctl._hostRetryTimer);
    assert.deepEqual(keys(), [remoteKey('port:b'), remoteKey('port:a', OTHER)].sort());
  });

  it('follow readings and changes from their Meter Host', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    emit({ type: 'reading', host: HOST, key: remoteKey(), reading: reading(2000, 42) });
    assert.equal(ctl.meterRegistry.get(remoteKey()).hostReading.avg, 42);
    emit({ type: 'meter', host: HOST, meter: view(HOST, 'port:a', { state: 'disconnected' }) });
    assert.equal(ctl.meterRegistry.get(remoteKey()).connectionState, 'disconnected');
    emit({ type: 'host', host: link(HOST, { rateMs: 250 }) });
    assert.equal(ctl.meterRegistry.get(remoteKey()).state.pollIntervalMs, 250);
    assert.equal(ctl.meterRegistry.get(LOCAL).state.pollIntervalMs, 60);
    ctl._hostApplyRate(80);
    assert.equal(ctl.meterRegistry.get(remoteKey()).state.pollIntervalMs, 250);
  });

  it('stay on screen, out of reach and saying why, while their Meter Host is away', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    emit({ type: 'host', host: link(HOST, { state: 'unreachable', error: 'The Meter Host does not answer.' }) });
    const record = ctl.meterRegistry.get(remoteKey());
    assert.equal(record.connectionState, 'available');
    assert.equal(ctl._hostConnectProblem(record), 'Tower: The Meter Host does not answer.');
    assert.equal(ctl.meterRegistry.get(LOCAL).connectionState, 'connected');
    await assert.rejects(ctl.sendApiCommand(remoteKey(), 'pwr.snap'), /not connected/);

    emit({ type: 'host', host: link(HOST) });
    emit({ type: 'meters', host: HOST, meters: [view(HOST, 'port:a')], history: {} });
    assert.equal(record.connectionState, 'connected');
    assert.equal(ctl._hostConnectProblem(record), null);
  });

  it('leave when their Meter Host is forgotten', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    main.hosts = [];
    emit({ type: 'hosts', hosts: [] });
    await sleep(5);
    assert.deepEqual(keys(), [LOCAL]);
    assert.equal(ctl.pairedHosts.size, 0);
  });

  it('send a change through the same requests, under their own key', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    const reply = await ctl.sendApiCommand(remoteKey(), 'sys.nset', { name: 'new_name' });
    assert.equal(reply.dname, 'new_name');
    assert.deepEqual(main.calls, [['rename', remoteKey(), 'new_name']]);
  });

  it('cannot be sent raw commands or a firmware update from here', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    globalThis.window.confirm = () => true;
    await ctl.sendRawMeterCommand(remoteKey());
    await ctl.systemDfu(remoteKey());
    await ctl.enterDfuForUpdate(remoteKey());
    await ctl.checkFirmwareUpdate(remoteKey());
    ctl.meterRegistry.get(remoteKey()).state.fwUpdate = { version: '9.9.9', stage: 'available' };
    await ctl.runInlineFirmwareUpdate(remoteKey());
    assert.deepEqual(main.calls, []);
    assert.equal(seen.status.filter((s) => s.key === remoteKey() && s.tone === 'warning').length, 3);
  });

  it('are not there at all in a browser or phone signed in to this computer', async () => {
    delete globalThis.window.electronAPI.pairedHostsSubscribe;
    assert.equal(await ctl.setupPairedHosts(), false);
    assert.equal(ctl._renderPairedHosts(), '');
    const bridge = fs.readFileSync(path.join(root, 'lib/web/client/bridge.js'), 'utf8');
    assert.doesNotMatch(bridge, /pairedHost/i);
  });
});

describe('Settings › Network › Other Meter Hosts', () => {
  let els;
  const el = (id) => els[id];
  beforeEach(async () => {
    els = {};
    for (const id of ['paired-hosts', 'paired-hosts-list', 'paired-host-code', 'paired-host-password', 'paired-host-add', 'paired-hosts-status', 'paired-host-password-help']) els[id] = makeElement(id);
    document.getElementById = (id) => els[id] || null;
    await ctl.setupPairedHosts();
  });

  it('is drawn with no inline script, and only in this computer\'s own window', () => {
    const html = ctl._renderPairedHosts();
    assert.match(html, /id="paired-host-code"/);
    assert.match(html, /type="password" id="paired-host-password"[^>]*autocomplete="off"/);
    assert.doesNotMatch(html, /<script|\son[a-z]+=/i);
  });

  it('pairs with the code and password, and does not keep the password in the page', async () => {
    el('paired-host-code').value = '  dwmcontrol://pair?v=1&k=x  ';
    el('paired-host-password').value = 'their-password';
    main.saved = [{ id: HOST, name: 'Tower', password: 'kept' }];
    await ctl._pairedAdd();
    assert.deepEqual(main.calls, [['add', 'dwmcontrol://pair?v=1&k=x', 'their-password']]);
    assert.equal(el('paired-host-password').value, '');
    assert.equal(el('paired-host-code').value, '');
    assert.match(el('paired-hosts-status').textContent, /Paired with Tower/);
    assert.match(el('paired-hosts-list').innerHTML, /Tower/);
  });

  it('says plainly why pairing failed, and still clears the password', async () => {
    el('paired-host-code').value = 'code';
    el('paired-host-password').value = 'wrong';
    main.answers.add = { success: false, code: 'WRONG_PASSWORD', error: 'That is not the Meter Host\'s password.' };
    await ctl._pairedAdd();
    assert.equal(el('paired-hosts-status').textContent, 'That is not the Meter Host\'s password.');
    assert.equal(el('paired-host-password').value, '');
    assert.equal(el('paired-host-code').value, 'code', 'the code stays for another try');

    el('paired-host-password').value = 'again';
    main.answers.add = { success: false, code: 'TOO_MANY_ATTEMPTS', error: 'x', retryAfter: 41.2 };
    await ctl._pairedAdd();
    assert.match(el('paired-hosts-status').textContent, /wait 42 seconds/);

    main.calls.length = 0;
    el('paired-host-password').value = '';
    await ctl._pairedAdd();
    el('paired-host-code').value = '';
    el('paired-host-password').value = 'pw';
    await ctl._pairedAdd();
    assert.deepEqual(main.calls, [], 'nothing is sent without both');
  });

  it('lists each Meter Host with its state, and asks for a password only when one is needed', async () => {
    main.saved = [{ id: HOST, name: '<b>Tower</b>', password: 'kept' }, { id: OTHER, name: 'Barn', password: 'none' }];
    emit({ type: 'host', host: link(HOST, { name: '<b>Tower</b>' }) });
    await sleep(5);
    ctl.pairedHosts.set(HOST, link(HOST, { name: '<b>Tower</b>' }));
    ctl.pairedHosts.set(OTHER, link(OTHER, { name: 'Barn', state: 'needs-password', error: 'Type this Meter Host\'s password to connect.' }));
    await ctl._refreshPairedHosts();
    const html = el('paired-hosts-list').innerHTML;
    assert.doesNotMatch(html, /<b>/);
    assert.match(html, /&lt;b&gt;Tower&lt;\/b&gt;/);
    assert.match(html, /Connected · 0 meters/);
    assert.match(html, /Type this Meter Host&#39;s password to connect\./);
    assert.equal(html.match(/data-paired-password/g).length, 1);
    assert.match(el('paired-host-password-help').textContent, /keychain, so it is asked for once/);

    main.canKeep = false;
    await ctl._refreshPairedHosts();
    assert.match(el('paired-host-password-help').textContent, /no keychain/);
    main.saved = [];
    await ctl._refreshPairedHosts();
    assert.match(el('paired-hosts-list').innerHTML, /None yet/);
  });
});
