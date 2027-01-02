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
    pairedHostsSites: async () => ({ success: true, sites: main.sites || [], self: main.self || null }),
    pairedHostSetSite: heard('set-site', () => ({ success: true, sites: main.sites || [], self: main.self || null })),
    pairedHostsSetSiteItem: heard('set-item', () => ({ success: true, item: 'AAAAAAAA-1111-4111-8111-111111111111', sites: main.sites || [], self: main.self || null })),
    pairedHostsRemoveSiteItem: heard('remove-item', () => ({ success: true, sites: main.sites || [], self: main.self || null })),
    pairedHostsRemoveSite: heard('remove-site', () => ({ success: true, sites: [], self: main.self || null })),
    pairedHostsRenameSite: heard('rename-site', () => ({ success: true, sites: main.sites || [], self: main.self || null })),
    meterRename: heard('rename', () => ({ success: true, name: 'new_name' })),
    meterEnterDfu: heard('dfu', () => ({ success: true })),
    pairedHostRawWrite: heard('raw-write', () => ({ success: true })),
    pairedHostRawClose: heard('raw-close', () => ({ success: true })),
    pairedHostFwDownload: heard('fw-download', () => ({ success: true })),
    pairedHostFwDevices: heard('fw-devices', () => ({ success: true, devices: [] })),
    pairedHostFwUpload: heard('fw-upload', () => ({ success: true })),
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
    record.friendlyName = 'tower fwd';
    assert.equal(ctl._meterCardLabel(record), 'Meter tower fwd, remote, on Tower', 'and still says so once its name is read');
    assert.equal(ctl._meterCardLabel(ctl.meterRegistry.get(LOCAL)), 'Meter DWM V2');
    record.friendlyName = 'DWM V2';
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

  it('can be compared with a meter of this computer in an SWR card, and say where they are in its lists', async () => {
    main.hosts = [{ ...link(HOST, { name: 'To<wer' }), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    const options = ctl._swrMeterOptions(remoteKey(), LOCAL);
    assert.match(options, new RegExp(`<option value="host:${HOST}\\|port:a" selected>DWM V2  ·  remote, on To&lt;wer</option>`));
    assert.match(options, /DWM V2  ·  cu\.usbmodemLOCAL1  \(in use\)/);
  });

  it('sends a raw command through the Meter\'s own Meter Host, and shows what it answers', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }, { ...link(OTHER, { name: 'Barn' }), meters: [view(OTHER, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    const debug = [];
    ctl.appendMeterDebug = (key, way, text) => debug.push([key, way, text]);
    document.getElementById = (id) => (/raw-command$/.test(id) ? { value: 'proto=2 type=cmd cmd=sys.fw req=1\\r\\n' } : null);
    // Nothing is shown for a Meter no command was sent to from here.
    emit({ type: 'raw', host: HOST, key: remoteKey(), data: 'unasked\r\n' });
    assert.deepEqual(debug, []);

    await ctl.sendRawMeterCommand(remoteKey());
    assert.deepEqual(main.calls, [['raw-write', remoteKey(), 'proto=2 type=cmd cmd=sys.fw req=1\r\n']], 'no port of this computer is opened');
    emit({ type: 'raw', host: HOST, key: remoteKey(), data: 'proto=2 type=rsp fver=2.6.8\r\n' });
    emit({ type: 'raw', host: OTHER, key: remoteKey(), data: 'from another Meter Host\r\n' });
    emit({ type: 'raw', host: HOST, key: LOCAL, data: 'for this computer\'s own\r\n' });
    assert.deepEqual(debug.filter(([, way]) => way === 'RX'), [[remoteKey(), 'RX', 'proto=2 type=rsp fver=2.6.8\r\n']]);

    main.answers['raw-write'] = { success: false, notAllowed: true };
    await ctl.sendRawMeterCommand(remoteKey());
    assert.match(seen.status.at(-1).text, /does not allow this command/);
    assert.equal(seen.status.at(-1).tone, 'error');

    // When the Meter goes, what was open for it there is closed.
    emit({ type: 'meters', host: HOST, meters: [] });
    assert.deepEqual(main.calls.at(-1), ['raw-close', remoteKey()]);
  });

  it('does not hold or search more and more of an answer that has no end', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    const record = ctl.meterRegistry.get(remoteKey());
    record._hostRawOpen = true;
    for (let i = 0; i < 400; i += 1) emit({ type: 'raw', host: HOST, key: remoteKey(), data: 'x'.repeat(4096) });
    assert.ok(record.state.serialBuffer.length <= 8192, String(record.state.serialBuffer.length));
    let handled = 0;
    ctl.handleControlSerialLine = () => { handled += 1; };
    emit({ type: 'raw', host: HOST, key: remoteKey(), data: 'proto=2 type=err\n'.repeat(240) });
    assert.ok(handled <= 50, String(handled));
  });

  it('keeps nothing of a Meter Host that is forgotten during an update', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    const record = ctl.meterRegistry.get(remoteKey());
    record.state.fwUpdate = { stage: 'uploading', dfuSent: true, version: '9.9.9' };
    ctl._fwRemoteProgress = { host: HOST, onLine() {} };
    main.hosts = [];
    emit({ type: 'hosts' });
    await sleep(20);
    assert.deepEqual(keys(), [LOCAL]);
    assert.equal(ctl._fwRemoteProgress, null);
  });

  it('offers a firmware update only where that Meter Host allows it, and has it do every step', async () => {
    main.hosts = [{ ...link(HOST, { permissions: data.permissions({ firmware: true }) }), meters: [view(HOST, 'port:a', { serialNumber: 'SN1' })], history: {} }];
    await ctl.setupPairedHosts();
    const record = ctl.meterRegistry.get(remoteKey());
    assert.match(ctl.renderMeterCard(record), /check-updates/);
    emit({ type: 'host', host: { ...link(HOST), } });
    assert.doesNotMatch(ctl.renderMeterCard(record), /check-updates/, 'its switch went off');

    Object.assign(ctl, { _fwStatus() {}, _fwProgress() {}, _fwSyncButton() {}, stopMeterMonitoring() {}, _hostFixActive() {}, _fwAwaitRestart: async () => null, _fwSleep: async () => {}, isUploading: false });
    const finished = [];
    ctl._fwFinish = (key, ok, message) => finished.push([ok, message]);
    const pcts = [];
    ctl._fwProgress = (key, pct) => { if (pct) pcts.push(pct); };
    ctl.parseProgressFromDfuOutput = (line) => (/(\d+)%/.exec(line) ? Number(/(\d+)%/.exec(line)[1]) : null);

    // Entering update mode by hand would leave it waiting for an upload from this computer.
    globalThis.window.confirm = () => true;
    await ctl.systemDfu(remoteKey());
    await ctl.enterDfuForUpdate(remoteKey());
    assert.deepEqual(main.calls, []);

    record.state.fwUpdate = { version: '9.9.9', stage: 'available' };
    globalThis.window.confirm = () => false;
    await ctl.runInlineFirmwareUpdate(remoteKey());
    assert.deepEqual(main.calls, [], 'asked first');

    globalThis.window.confirm = () => true;
    main.answers['fw-devices'] = { success: true, devices: [{ serial: 'ABC123', name: 'DFU' }] };
    const upload = globalThis.window.electronAPI.pairedHostFwUpload;
    globalThis.window.electronAPI.pairedHostFwUpload = async (...args) => {
      emit({ type: 'fw-progress', host: OTHER, line: 'Download [=] 99%' });
      emit({ type: 'fw-progress', host: HOST, line: 'Download [=] 40%' });
      return upload(...args);
    };
    await ctl.runInlineFirmwareUpdate(remoteKey());
    assert.deepEqual(main.calls, [['fw-download', remoteKey()], ['dfu', remoteKey()], ['fw-devices', remoteKey()], ['fw-upload', remoteKey(), { serial: 'ABC123', name: 'DFU' }]]);
    assert.deepEqual(pcts, [40], 'progress from that Meter Host only');
    assert.deepEqual(finished.map(([ok]) => ok), [true]);
    emit({ type: 'fw-progress', host: HOST, line: 'Download [=] 80%' });
    assert.deepEqual(pcts, [40], 'and only while it uploads');

    // Its refusal ends the update and is shown.
    main.calls.length = 0;
    record.state.fwUpdate = { version: '9.9.9', stage: 'available' };
    record.connectionState = 'connected';
    main.answers['fw-download'] = { success: false, notAllowed: true, error: 'Firmware updates are off there' };
    await ctl.runInlineFirmwareUpdate(remoteKey());
    assert.deepEqual(main.calls, [['fw-download', remoteKey()]]);
    assert.deepEqual(finished.at(-1), [false, 'Firmware download failed: Firmware updates are off there']);
  });

  it('looks for a flashed Meter only where it was flashed', async () => {
    main.hosts = [
      { ...link(HOST), meters: [view(HOST, 'port:a', { serialNumber: 'SN1' })], history: {} },
      { ...link(OTHER, { name: 'Barn' }), meters: [view(OTHER, 'port:z', { serialNumber: 'SN1' })], history: {} },
    ];
    await ctl.setupPairedHosts();
    ctl.meterRegistry.get(LOCAL).serialNumber = 'SN1';
    ctl.meterRegistry.get(LOCAL).connectionState = 'connected';
    const found = async (identity) => ((await ctl._fwFindReturnedMeter(identity)) || {}).key;
    assert.equal(await found({ serialNumber: 'SN1', remoteHost: HOST }), remoteKey());
    assert.equal(await found({ serialNumber: 'SN1', remoteHost: OTHER }), remoteKey('port:z', OTHER));
    assert.equal(await found({ serialNumber: 'SN1' }), LOCAL, 'one flashed here is never another computer\'s');
    ctl.meterRegistry.get(remoteKey()).connectionState = 'available';
    assert.equal(await found({ serialNumber: 'SN1', remoteHost: HOST }), undefined);
  });

  it('cannot fill this computer\'s saved settings with meters that came and went', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a')], history: {} }];
    await ctl.setupPairedHosts();
    ctl.config.meterCards = { [remoteKey('port:a')]: { viewMode: 'history' } };
    for (let round = 0; round < 20; round += 1) {
      emit({ type: 'meters', host: HOST, meters: Array.from({ length: 32 }, (_, i) => view(HOST, `port:r${round}-${i}`)) });
      ctl.config.meterCards[remoteKey(`port:r${round}-0`)] = { viewMode: 'history' };
    }
    const remembered = (list, lead) => list.filter((entry) => entry.startsWith(`${lead}host:${HOST}|`)).length;
    assert.ok(remembered(ctl.config.meterCardOrder, '') <= 64, `${remembered(ctl.config.meterCardOrder, '')} remembered`);
    assert.ok(remembered(ctl.config.boardCardOrder, 'meter:') <= 64);
    assert.ok(Object.keys(ctl.config.meterCards).length <= 64);
    assert.ok(ctl.config.meterCardOrder.includes(LOCAL), 'this computer\'s own are untouched');

    // Forgotten: nothing of it is remembered.
    main.hosts = [];
    emit({ type: 'hosts', hosts: [] });
    await sleep(5);
    assert.equal(remembered(ctl.config.meterCardOrder, ''), 0);
    assert.equal(remembered(ctl.config.boardCardOrder, 'meter:'), 0);
    assert.deepEqual(Object.keys(ctl.config.meterCards), []);
    assert.deepEqual(ctl.config.meterCardOrder, [LOCAL]);
  });

  it('are never taken for the meter this computer has just updated, whatever serial number they give', async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a', { serialNumber: 'SN-LOCAL' })], history: {} }];
    await ctl.setupPairedHosts();
    ctl.meterRegistry.get(LOCAL).connectionState = 'disconnected'; // away, being flashed
    ctl._fwWaitingSince = 0;
    assert.equal(await ctl._fwFindReturnedMeter({ key: LOCAL, serialNumber: 'SN-LOCAL' }), null);
    assert.equal(await ctl._fwFindReturnedMeter({}), null);
    ctl.meterRegistry.get(LOCAL).connectionState = 'connected';
    assert.equal((await ctl._fwFindReturnedMeter({ key: LOCAL })).key, LOCAL);
  });

  it('cannot stand in for a meter in a drawing by giving its id', () => {
    const record = (key, extra) => [key, { key, apiUid: 'UID1', friendlyName: 'tower_fwd', connectionState: 'connected', state: {}, ...extra }];
    const remoteKey = `host:${HOST}|usbmodem:R1`;
    // The other computer's Meter comes first and reports this computer's Meter's id.
    ctl.meterRegistry = new Map([record(remoteKey, { remoteHost: HOST }), record(LOCAL)]);
    assert.equal(ctl._svBoundMeter({ deviceUid: 'UID1' })[0], LOCAL);
    ctl.meterRegistry.delete(LOCAL);
    assert.equal(ctl._svBoundMeter({ deviceUid: 'UID1' }), null);
    // Only its key, which carries the Meter Host's key pin, names it.
    assert.equal(ctl._svBoundMeter({ deviceKey: remoteKey })[0], remoteKey);
    // And no other code in the drawing looks a Meter up for itself.
    const source = fs.readFileSync(path.join(root, 'renderer/modules/site-view.js'), 'utf8');
    assert.equal(source.match(/\.meterRegistry\b/g).length, 2, 'only _svBoundMeter and _svMeterChoices read the registry');
  });

  it('are not there at all in a browser or phone signed in to this computer', async () => {
    delete globalThis.window.electronAPI.pairedHostsSubscribe;
    assert.equal(await ctl.setupPairedHosts(), false);
    const bridge = fs.readFileSync(path.join(root, 'lib/web/client/bridge.js'), 'utf8');
    assert.doesNotMatch(bridge, /pairedHost/i);
  });
});

describe('Settings › Network', () => {
  it('no longer lists other Meter Hosts: they are on the Control tab', () => {
    for (const file of ['renderer/modules/network.js', 'renderer/modules/paired-hosts.js']) {
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      assert.doesNotMatch(source, /paired-hosts-list|_renderPairedHosts|data-paired-password/, file);
    }
  });
});

describe('Add a Meter Host', () => {
  const PRINT = Array.from({ length: 32 }, (_, i) => (i + 16).toString(16).toUpperCase().padStart(2, '0')).join(':');
  let els;
  const el = (name) => els[name === 'dialog' ? 'add-host-dialog' : `add-host-${name}`];
  beforeEach(async () => {
    els = {};
    for (const name of ['dialog', 'title', 'close', 'step-code', 'code', 'use-code', 'step-password', 'about', 'password', 'keep', 'back', 'connect', 'status',
      'address', 'port', 'find', 'step-check', 'check-about', 'fingerprint', 'no-match', 'match']) {
      const id = name === 'dialog' ? 'add-host-dialog' : `add-host-${name}`;
      els[id] = makeElement(id);
    }
    el('step-password').hidden = true;
    el('step-check').hidden = true;
    el('dialog').open = false;
    el('dialog').showModal = function() { this.open = true; };
    el('dialog').close = function() { this.open = false; };
    document.getElementById = (id) => els[id] || null;
    const heard = (name, fallback) => async (...args) => { main.calls.push([name, ...args]); return main.answers[name] || fallback(); };
    globalThis.window.electronAPI.pairedHostReadCode = heard('read', () => ({ success: true, id: HOST, name: 'Tower', known: false }));
    globalThis.window.electronAPI.pairedHostLookAt = heard('look', () => ({ success: true, id: HOST, fingerprint: PRINT, address: '192.168.1.20', port: 8380, code: 'made-code', name: null, known: false }));
    await ctl.setupPairedHosts();
  });

  it('is in the page with no inline script, and is offered on the Control tab', () => {
    const fs = require('node:fs');
    const path = require('node:path');
    const page = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
    const dialog = page.slice(page.indexOf('<dialog id="add-host-dialog"'), page.indexOf('</dialog>', page.indexOf('<dialog id="add-host-dialog"')));
    assert.match(dialog, /type="password" id="add-host-password"[^>]*autocomplete="off"/);
    // Its frame and header are drawn by classes of the style sheet, which must have them.
    const css = fs.readFileSync(path.join(__dirname, '..', 'styles-control.css'), 'utf8');
    for (const name of ['app-settings-dialog', 'app-settings-header', 'add-host-body']) {
      assert.match(dialog + page.slice(page.indexOf('<dialog id="add-host-dialog"'), page.indexOf('<dialog id="add-host-dialog"') + 200), new RegExp(`class="[^"]*${name}`));
      assert.match(css, new RegExp(`^\\.${name} \\{`, 'm'), `.${name} has no style`);
    }
    assert.match(dialog, /id="add-host-step-password" hidden/);
    const first = dialog.slice(dialog.indexOf('id="add-host-step-code"'), dialog.indexOf('id="add-host-step-check"'));
    assert.ok(first.indexOf('id="add-host-code"') < first.indexOf('id="add-host-address"'), 'the pairing code first, the address beneath it');
    assert.match(first, /class="btn btn-primary" id="add-host-use-code"/);
    assert.match(first, /class="btn btn-secondary" id="add-host-find">Connect by address</);
    assert.match(dialog, /id="add-host-step-check" hidden/);
    assert.match(dialog, /id="add-host-port"[^>]*value="8380"/);
    assert.doesNotMatch(dialog, /<script|\son[a-z]+=/i);
    const control = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'modules', 'control.js'), 'utf8');
    assert.match(control, /id="board-add-host">\+ Add a Meter Host</);
    assert.match(control, /id="meter-board-bar"\$\{canAddHost \? '' : ' hidden'\}/);
  });

  it('asks for the code first and names the computer, with nothing sent to it', async () => {
    assert.equal(ctl.openAddHost(), true);
    assert.equal(el('dialog').open, true);
    assert.equal(el('step-code').hidden, false);
    await ctl._addHostUseCode();
    assert.equal(el('status').textContent, 'Paste the pairing code from the other computer.');
    assert.deepEqual(main.calls, []);

    el('code').value = '  dwmcontrol://pair?v=1&k=x  ';
    await ctl._addHostUseCode();
    assert.deepEqual(main.calls, [['read', 'dwmcontrol://pair?v=1&k=x']], 'only the code is read');
    assert.equal(el('step-code').hidden, true);
    assert.equal(el('step-password').hidden, false);
    assert.equal(el('title').textContent, 'Connect to Tower');
    assert.equal(el('connect').textContent, 'Connect to Tower');
    assert.match(el('about').textContent, /set on Tower\. It is sent only to the computer this code belongs to/);
    assert.match(el('keep').textContent, /kept in this computer's keychain/);
  });

  it('says what is wrong with a code, and stays on the first step', async () => {
    ctl.openAddHost();
    el('code').value = 'hello';
    main.answers.read = { success: false, code: 'NOT_A_CODE', error: 'That is not a pairing code.' };
    await ctl._addHostUseCode();
    assert.equal(el('status').textContent, 'That is not a pairing code.');
    assert.equal(el('step-password').hidden, true);
    await ctl._addHostConnect();
    assert.deepEqual(main.calls, [['read', 'hello']], 'no password can be sent before a code is read');
  });

  it('says so when the computer is already paired, or there is no keychain', async () => {
    ctl.openAddHost();
    el('code').value = 'code';
    main.answers.read = { success: true, id: HOST, name: '<b>Hilltop</b>', known: true };
    main.canKeep = false;
    await ctl._addHostUseCode();
    assert.match(el('about').textContent, /^<b>Hilltop<\/b> is already paired with this computer/);
    assert.equal(el('about').innerHTML, '', 'a name is written as text');
    assert.match(el('keep').textContent, /no keychain/);
  });

  it('connects with the password, closes, and keeps the password out of the page', async () => {
    ctl.openAddHost();
    el('code').value = 'code';
    await ctl._addHostUseCode();
    await ctl._addHostConnect();
    assert.equal(el('status').textContent, 'Type that computer\'s network password.');
    el('password').value = 'their-password';
    main.calls.length = 0;
    await ctl._addHostConnect();
    assert.deepEqual(main.calls, [['add', 'code', 'their-password']]);
    assert.equal(el('password').value, '');
    assert.equal(el('dialog').open, false);
    assert.match(seen.output.at(-1), /Connected to Tower/);
  });

  it('says plainly why connecting failed, clears the password, and stays for another try', async () => {
    ctl.openAddHost();
    el('code').value = 'code';
    await ctl._addHostUseCode();
    el('password').value = 'wrong';
    main.answers.add = { success: false, code: 'WRONG_PASSWORD', error: 'Incorrect password.' };
    await ctl._addHostConnect();
    assert.equal(el('status').textContent, 'Incorrect password.');
    assert.equal(el('password').value, '');
    assert.equal(el('dialog').open, true);
    assert.equal(el('step-password').hidden, false);

    el('password').value = 'again';
    main.answers.add = { success: false, code: 'TOO_MANY_ATTEMPTS', error: 'x', retryAfter: 41.2 };
    await ctl._addHostConnect();
    assert.match(el('status').textContent, /wait 42 seconds/);
  });

  it('forgets the password and whose code it was when closed or sent back', async () => {
    ctl.openAddHost();
    el('code').value = 'code';
    await ctl._addHostUseCode();
    el('password').value = 'typed';
    ctl.closeAddHost();
    assert.equal(el('password').value, '');
    assert.equal(ctl._addHost, null);
    main.calls.length = 0;
    await ctl._addHostConnect();
    assert.deepEqual(main.calls, [], 'nothing is sent after it is closed');
    // Opened again: it starts from the code.
    ctl.openAddHost();
    assert.equal(el('code').value, '');
    assert.equal(el('step-code').hidden, false);
    assert.equal(el('title').textContent, 'Add a Meter Host');
  });

  it('by address: shows the fingerprint to compare, and asks for no password until the user says it matches', async () => {
    ctl.openAddHost();
    assert.equal(el('port').value, '8380', 'the usual port is filled in');
    assert.equal(el('step-code').hidden, false, 'the address is asked for beside the code, on the first step');
    await ctl._addHostFind();
    assert.equal(el('status').textContent, 'Type the address of the other computer.');
    assert.deepEqual(main.calls, []);

    el('address').value = ' 192.168.1.20 ';
    await ctl._addHostFind();
    assert.deepEqual(main.calls, [['look', '192.168.1.20', 8380]]);
    assert.equal(el('step-check').hidden, false);
    assert.equal(el('step-code').hidden, true);
    assert.equal(el('step-password').hidden, true, 'no password is asked for yet');
    assert.equal(el('title').textContent, 'Check it is the right computer');
    assert.equal(el('fingerprint').textContent.replace('\n', ':'), PRINT, 'every character of it, in two lines');
    assert.match(el('check-about').textContent, /answered at 192\.168\.1\.20, port 8380\. Nothing has been sent to it/);
    assert.equal(ctl._addHost, null);
    el('password').value = 'typed too soon';
    await ctl._addHostConnect();
    assert.equal(main.calls.length, 1, 'and none can be sent');

    await ctl._addHostMatch();
    assert.equal(el('step-password').hidden, false);
    assert.equal(el('title').textContent, 'Connect to 192.168.1.20');
    assert.match(el('about').textContent, /sent only to the computer whose fingerprint you checked/);
    el('password').value = 'their-password';
    await ctl._addHostConnect();
    assert.deepEqual(main.calls.at(-1), ['add', 'made-code', 'their-password'], 'paired with the key that was looked at');
    assert.equal(el('password').value, '');
    assert.equal(el('dialog').open, false);
  });

  it('by address: "They do not match" sends nothing and goes back to the first step', async () => {
    ctl.openAddHost();
    el('address').value = '192.168.1.20';
    await ctl._addHostFind();
    ctl._addHostNoMatch();
    assert.equal(el('step-code').hidden, false);
    assert.equal(el('step-check').hidden, true);
    assert.match(el('status').textContent, /^Nothing was sent\. Something else answered/);
    await ctl._addHostMatch();
    el('password').value = 'x';
    await ctl._addHostConnect();
    assert.deepEqual(main.calls, [['look', '192.168.1.20', 8380]], 'what was seen is forgotten');
    assert.equal(el('step-password').hidden, true);
  });

  it('by address: says why nothing was found, and shows nothing that is not a fingerprint', async () => {
    ctl.openAddHost();
    el('address').value = '10.0.0.9';
    el('port').value = '9000';
    main.answers.look = { success: false, code: 'UNREACHABLE', error: 'No Meter Host answered at that address.' };
    await ctl._addHostFind();
    assert.deepEqual(main.calls, [['look', '10.0.0.9', 9000]]);
    assert.equal(el('status').textContent, 'No Meter Host answered at that address.');
    assert.equal(el('step-check').hidden, true);
    for (const fingerprint of ['<img src=x>', PRINT.toLowerCase(), PRINT.slice(3), '', null]) {
      main.answers.look = { success: true, id: HOST, fingerprint, address: '10.0.0.9', port: 9000, code: 'c', name: null, known: false };
      await ctl._addHostFind();
      assert.equal(el('step-check').hidden, true, String(fingerprint));
      assert.equal(el('fingerprint').textContent, '');
    }
    // Already paired: it is named as the user knows it.
    main.answers.look = { success: true, id: HOST, fingerprint: PRINT, address: '10.0.0.9', port: 9000, code: 'c', name: 'Hilltop', known: true };
    await ctl._addHostFind();
    await ctl._addHostMatch();
    assert.match(el('about').textContent, /^Hilltop is already paired/);
  });

  it('is not there in a browser or phone', () => {
    delete globalThis.window.electronAPI.pairedHostsSubscribe;
    assert.equal(ctl.openAddHost(), false);
    assert.equal(el('dialog').open, false);
  });
});

describe('the Control tab grouped by Site and Meter Host', () => {
  const site = (name, ...pins) => ({ id: `${name}-ID`, name, rev: 1, at: 1, hosts: pins.map((k) => ({ k, p: 1, a: ['x'], n: 'n' })), others: [], items: [] });
  const SELF = 'S'.repeat(43);
  const shape = () => ctl._boardSequence(ctl._boardSections(), ctl.config.boardCardOrder)
    .map((entry) => (entry.section ? `${entry.section.kind === 'site' ? '#' : '-'} ${entry.section.title}${entry.section.detail ? ` (${entry.section.detail})` : ''}` : entry.token.replace(/host:[^|]*\|/, 'remote|')));

  it('is the board as it always was with nothing paired and no Site', async () => {
    await ctl.setupPairedHosts();
    assert.equal(ctl._boardSections(), null);
  });

  it('puts each Meter under its Meter Host, and each Meter Host under its Site', async () => {
    main.hosts = [
      { ...link(HOST), meters: [view(HOST, 'port:a'), view(HOST, 'port:b')], history: {} },
      { ...link(OTHER, { name: 'Barn', state: 'unreachable', error: 'The Meter Host does not answer.' }), meters: [], history: {} },
    ];
    main.sites = [site('Hilltop', HOST)];
    await ctl.setupPairedHosts();
    ctl.config.boardCardOrder = [`meter:${remoteKey('port:b')}`, `meter:${LOCAL}`, 'swr:1', `meter:${remoteKey('port:a')}`, 'meter:gone'];
    assert.deepEqual(shape(), [
      '# Hilltop', '- Tower (2 meters)', 'meter:remote|port:b', 'meter:remote|port:a',
      '# Not in a site', '- This computer (1 meter)', `meter:${LOCAL}`, '- Barn (The Meter Host does not answer.)',
      '# Comparisons', 'swr:1',
    ]);
    const tower = ctl._boardSections().find((s) => s.title === 'Tower');
    assert.equal(tower.remote, true);
    assert.match(ctl._boardSectionHtml(tower), /class="board-section board-section-host board-section-remote"[^>]*><span class="board-section-head" role="heading" aria-level="2">/);
    assert.match(ctl._boardSectionHtml(tower), /meter-remote-badge">Remote</);
    assert.doesNotMatch(ctl._boardSectionHtml(ctl._boardSections().find((s) => s.title === 'This computer')), /Remote/);
  });

  it('shows one Site at a time when that is chosen, with the Sites to pick from', async () => {
    main.hosts = [
      { ...link(HOST), meters: [view(HOST, 'port:a')], history: {} },
      { ...link(OTHER, { name: 'Barn' }), meters: [view(OTHER, 'port:z')], history: {} },
    ];
    main.sites = [site('Hill<top', HOST)];
    await ctl.setupPairedHosts();
    const a = `meter:${ctl._pairedRecords(HOST)[0].key}`;
    const z = `meter:${ctl._pairedRecords(OTHER)[0].key}`;
    ctl.config.swrCards = [{ id: 1, item: { site: main.sites[0].id, id: 'i1' } }, { id: 2, fwdKey: LOCAL }, { id: 3 }];
    ctl.config.boardCardOrder = [a, z, `meter:${LOCAL}`, 'swr:1', 'swr:2', 'swr:3'];
    ctl.config.boardSites = 'one';
    const tokens = () => ctl._boardSequence(ctl._boardSections(), ctl.config.boardCardOrder).map((e) => (e.section ? `${e.section.kind}:${e.section.title}` : e.token));
    // The first Site until another is chosen; only its Meter Host, Meters and comparisons.
    assert.deepEqual(tokens(), ['switch:Hill<top', 'host:Tower', a, 'site:Comparisons', 'swr:1', 'swr:3']);
    const bar = ctl._boardSections()[0];
    assert.deepEqual(bar.choices.map((c) => [c.title, c.current]), [['Hill<top', true], ['Not in a site', false]]);
    const html = ctl._boardSectionHtml(bar);
    assert.match(html, /role="group" aria-label="Site"/);
    assert.match(html, /data-section-action="show-site" data-site="site:[^"]+" aria-pressed="true">Hill&lt;top</);
    assert.match(html, /data-site="site:none" aria-pressed="false">Not in a site</);
    assert.deepEqual(ctl._sectionMenu(bar).map((item) => item.id), ['rename-site', 'remove-site']);

    ctl._hostDrawBoard = () => {};
    ctl._boardShowSite('site:none');
    assert.equal(ctl.config.boardSite, 'site:none');
    assert.deepEqual(tokens(), ['switch:Not in a site', 'host:This computer', `meter:${LOCAL}`, 'host:Barn', z, 'site:Comparisons', 'swr:2', 'swr:3']);
    assert.deepEqual(ctl._sectionMenu(ctl._boardSections()[0]), [], 'nothing to rename there');
    // A Site that is gone: the first one again.
    ctl.config.boardSite = 'site:gone';
    assert.equal(ctl._boardSections()[0].title, 'Hill<top');
    // Every site on one board: as before.
    ctl.config.boardSites = 'all';
    assert.equal(ctl._boardSections()[0].kind, 'site');
  });

  it('offers a fix beside a Meter Host only while something is wrong, and a menu on each heading', async () => {
    main.hosts = [
      { ...link(HOST), meters: [], history: {} },
      { ...link(OTHER, { name: 'Ba<rn', state: 'unreachable', error: 'The Meter Host does not answer.' }), meters: [], history: {} },
    ];
    main.self = { id: SELF, name: 'Shack-Mac' };
    main.sites = [site('Home', SELF), site('Hilltop', HOST)];
    await ctl.setupPairedHosts();
    const find = (title) => ctl._boardSections().find((s) => s.title === title);
    assert.equal(find('Tower').fix, undefined);
    assert.deepEqual(find('Ba<rn').fix, { action: 'retry', label: 'Try again' });
    const html = ctl._boardSectionHtml(find('Ba<rn'));
    assert.match(html, /data-section-action="retry" aria-label="Try again, Ba&lt;rn">Try again</);
    assert.match(html, /data-section-action="menu" aria-haspopup="menu" aria-expanded="false" aria-label="More for Ba&lt;rn"/);
    assert.doesNotMatch(html, /<rn/);
    assert.doesNotMatch(ctl._boardSectionHtml(find('Tower')), /board-section-fix/);
    ctl._pairedApplyHost(link(OTHER, { name: 'Barn', state: 'needs-password', error: 'Type this Meter Host\'s password to connect.' }));
    assert.deepEqual(find('Barn').fix, { action: 'password', label: 'Type password' });
    ctl._pairedApplyHost(link(OTHER, { name: 'Barn', state: 'waiting', error: 'Too many sign-in attempts.' }));
    assert.equal(find('Barn').fix, undefined, 'nothing to press while that computer asked for a wait');

    const ids = (title) => ctl._sectionMenu(find(title)).map((item) => item.id);
    assert.deepEqual(ids('Tower'), ['rename', 'site', 'forget']);
    assert.deepEqual(ids('This computer'), ['site']);
    assert.deepEqual(ids('Hilltop'), ['rename-site', 'remove-site']);
    assert.deepEqual(ids('Not in a site'), []);
  });

  it('asks the main process for what a heading offers', async () => {
    main.hosts = [{ ...link(HOST, { state: 'unreachable', error: 'x' }), meters: [], history: {} }];
    await ctl.setupPairedHosts();
    const calls = [];
    const api = globalThis.window.electronAPI;
    api.pairedHostTryAgain = async (id) => { calls.push(['again', id]); return { success: true }; };
    api.pairedHostForget = async (id) => { calls.push(['forget', id]); return { success: true }; };
    await ctl._sectionDo(`host:${HOST}`, 'retry');
    globalThis.window.confirm = () => false;
    await ctl._sectionDo(`host:${HOST}`, 'forget');
    globalThis.window.confirm = () => true;
    await ctl._sectionDo(`host:${HOST}`, 'forget');
    await ctl._sectionDo('host:nobody', 'forget');
    assert.deepEqual(calls, [['again', HOST], ['forget', HOST]]);
  });

  it('shows this computer as a Meter Host when it is set to be one, with or without meters', async () => {
    main.hosts = [{ ...link(HOST), meters: [], history: {} }];
    main.self = { id: SELF, name: 'Shack-Mac' };
    main.sites = [site('Home', SELF, HOST)];
    await ctl.setupPairedHosts();
    ctl._hostSyncMeters([]); // no meters on this computer
    // One Site and nothing outside it: its name is left off, the Meter Hosts are enough.
    assert.deepEqual(shape(), ['- This computer (0 meters)', '- Tower (0 meters)']);
    // A second Site, and each has its heading.
    main.sites = [site('Home', SELF), site('Hilltop', HOST)];
    await ctl._pairedLoadSites();
    assert.deepEqual(shape(), ['# Home', '- This computer (0 meters)', '# Hilltop', '- Tower (0 meters)']);

    // Not set to be one, and no meters: it is not listed.
    main.self = null;
    main.sites = [];
    await ctl._pairedLoadSites();
    assert.deepEqual(shape(), ['- Tower (0 meters)']);
  });

  it('draws names as text, and only names a Meter Host a Site names that is not paired here', async () => {
    const BARN = 'Q'.repeat(43);
    main.hosts = [{ ...link(HOST, { name: '<b>T</b>' }), meters: [], history: {} }];
    main.sites = [site('<i>S</i>', HOST), { ...site('Elsewhere', BARN), hosts: [{ k: BARN, p: 1, a: ['x'], n: '<u>Barn</u>' }] }];
    await ctl.setupPairedHosts();
    const sections = ctl._boardSections();
    assert.deepEqual(sections.map((s) => s.title), ['<i>S</i>', '<b>T</b>', 'Elsewhere', 'Not paired on this computer: <u>Barn</u>', 'Not in a site', 'This computer']);
    const html = sections.map((s) => ctl._boardSectionHtml(s)).join('');
    assert.doesNotMatch(html, /<b>|<i>|<u>/);
    assert.match(html, /&lt;i&gt;S&lt;\/i&gt;/);
    // It came with the Site, from another device: no heading, no cards, and nothing that asks for its password.
    const note = sections.find((s) => s.kind === 'note');
    assert.equal(note.fix, undefined);
    assert.doesNotMatch(ctl._boardSectionHtml(note), /role="heading"|board-section-fix|password/i);
    assert.deepEqual(ctl._sectionMenu(note).map((item) => item.id), [`out:${BARN}`]);
    assert.equal(ctl._boardSequence(sections, [`meter:host:${BARN}|port:a`]).filter((entry) => entry.token).length, 0);
  });

  it('takes a Meter Host that is not paired here out of its Site only after asking', async () => {
    const BARN = 'Q'.repeat(43);
    main.hosts = [{ ...link(HOST), meters: [], history: {} }];
    main.sites = [{ ...site('Hilltop', HOST, BARN) }];
    await ctl.setupPairedHosts();
    let asked = '';
    globalThis.window.confirm = (text) => { asked = text; return false; };
    main.calls.length = 0;
    await ctl._sectionDo('named:Hilltop-ID', `out:${BARN}`);
    assert.match(asked, /out of the site Hilltop\?[\s\S]*for everyone the site is shared with/);
    assert.deepEqual(main.calls, []);
    globalThis.window.confirm = () => true;
    await ctl._sectionDo('named:Hilltop-ID', 'out:someone-else');
    await ctl._sectionDo('named:Hilltop-ID', 'password');
    await ctl._sectionDo('named:Hilltop-ID', `out:${BARN}`);
    assert.deepEqual(main.calls, [['set-site', BARN, null]]);
  });

  it('offers a Site\'s own two under it when its heading is not shown', async () => {
    main.hosts = [{ ...link(HOST), meters: [], history: {} }];
    main.self = { id: SELF, name: 'Shack-Mac' };
    main.sites = [site('Hilltop', HOST, SELF, 'Q'.repeat(43))];
    await ctl.setupPairedHosts();
    const [tower, , note] = ctl._boardSections();
    assert.match(ctl._boardSectionHtml(note), /The site Hilltop also names n, not paired on this computer/);
    assert.equal(tower.title, 'Tower');
    assert.deepEqual(ctl._sectionMenu(tower).map((item) => item.id), ['rename', 'site', 'forget', 'rename-site', 'remove-site']);
    assert.match(ctl._sectionMenu(tower)[3].label, /Rename the site Hilltop/);
    let asked = '';
    globalThis.window.confirm = (text) => { asked = text; return true; };
    main.calls.length = 0;
    await ctl._sectionDo(tower.id, 'remove-site');
    assert.match(asked, /Remove the site Hilltop\?[\s\S]*for everyone it is shared with/);
    assert.deepEqual(main.calls, [['remove-site', 'Hilltop-ID']]);
  });
});

describe('the Control tab with only Sites of Meter Hosts that are not paired here', () => {
  const site = (name, ...pins) => ({ id: `${name}-ID`, name, rev: 1, at: 1, hosts: pins.map((k) => ({ k, p: 1, a: ['x'], n: 'Barn' })), others: [], items: [] });

  it('names the Site and the Meter Host, so that the Site can still be renamed or removed', async () => {
    main.hosts = [];
    main.self = null;
    main.sites = [site('Elsewhere', 'Q'.repeat(43))];
    await ctl.setupPairedHosts();
    const sections = ctl._boardSections();
    assert.deepEqual(sections.map((s) => `${s.kind} ${s.title}`), ['site Elsewhere', 'note Not paired on this computer: Barn', 'site Not in a site', 'host This computer']);
    assert.deepEqual(ctl._sectionMenu(sections[0]).map((item) => item.id), ['rename-site', 'remove-site']);
    assert.deepEqual(ctl._sectionMenu(sections[1]).map((item) => item.id), [`out:${'Q'.repeat(43)}`]);
  });
});

describe('the schematic of a Site, on the Schematic tab', () => {
  const SELF = 'S'.repeat(43);
  const SITE = 'AAAAAAAA-0000-4000-8000-000000000001';
  const meterNode = (props) => ({ id: 'node-1', type: 'dwm-meter', x: 10, y: 20, label: 'Fwd', props: { deviceUid: null, deviceKey: null, deviceName: null, measureType: 'forward', powerType: 'avg', ...props } });
  let sent;
  beforeEach(() => {
    sent = [];
    const api = globalThis.window.electronAPI;
    api.pairedHostsSetSiteSchematic = async (site, nodes, connections) => { sent.push(JSON.parse(JSON.stringify({ site, nodes, connections }))); return main.answers.put || { success: true, schematic: { site, rev: sent.length, at: 5 } }; };
    api.pairedHostsSiteSchematic = async () => main.answers.get || { success: true, schematic: null };
    ctl.sv = { nodes: new Map(), connections: new Map(), selectedNodeIds: new Set(), undoStack: [], redoStack: [], siteId: SITE, siteRev: null, siteSent: null, isDirty: false, viewport: { x: 0, y: 0, scale: 1 } };
    ctl._sites = [{ id: SITE, name: 'Hilltop', rev: 1, at: 1, hosts: [], others: [], items: [] }];
    ctl._selfHost = { id: SELF, name: 'Shack-Mac' };
    for (const name of ['_svRender', '_svRenderProperties', '_svUpdateUndoRedoBtns', '_svSetSaveStatus', '_svFitView', '_svCloseWorkspaceBrowser']) ctl[name] = () => {};
  });

  it('names a Meter of this computer by this computer\'s key pin, and finds it again', () => {
    ctl.sv.nodes.set('node-1', meterNode({ deviceUid: ctl.meterRegistry.get(LOCAL).apiUid || LOCAL, deviceName: 'fwd' }));
    const { nodes, unbound } = ctl._svSiteForm();
    assert.equal(unbound, 0);
    assert.equal(nodes[0].props.deviceUid, null);
    assert.equal(nodes[0].props.deviceKey, `host:${SELF}|${LOCAL}`);
    assert.equal(ctl._svBoundMeter(nodes[0].props)[0], LOCAL);
    // Another key pin is another computer: never this computer's Meter, and a Remote record is never reached this way.
    assert.equal(ctl._svBoundMeter({ deviceKey: `host:${OTHER}|${LOCAL}` }), null);
    ctl.meterRegistry.set('port:x', { key: 'port:x', remoteHost: HOST, connectionState: 'connected', state: {} });
    assert.equal(ctl._svBoundMeter({ deviceKey: `host:${SELF}|port:x` }), null);
  });

  it('unlinks a Meter of this computer while this computer is not a Meter Host, and offers none', () => {
    ctl._selfHost = null;
    ctl.sv.nodes.set('node-1', meterNode({ deviceUid: ctl.meterRegistry.get(LOCAL).apiUid || LOCAL, deviceName: 'fwd' }));
    const { nodes, unbound } = ctl._svSiteForm();
    assert.equal(unbound, 1);
    assert.deepEqual([nodes[0].props.deviceUid, nodes[0].props.deviceKey, nodes[0].props.deviceName], [null, null, null]);
    assert.deepEqual(ctl._svMeterChoices().filter((choice) => choice.uid), []);
  });

  it('sends the drawing only when something in it changed, and never the viewport', async () => {
    ctl.sv.nodes.set('node-1', meterNode({}));
    await ctl._svSiteSend();
    ctl.sv.viewport = { x: 50, y: 50, scale: 2 };
    await ctl._svSiteSend();
    assert.equal(sent.length, 1);
    assert.deepEqual(Object.keys(sent[0]).sort(), ['connections', 'nodes', 'site']);
    assert.equal(ctl.sv.siteRev, '1:5');
    ctl.sv.nodes.get('node-1').x = 40;
    await ctl._svSiteSend();
    assert.equal(sent.length, 2);
  });

  it('follows a change made elsewhere, but not under the user\'s hands, and leaves out what it cannot draw', async () => {
    const schematic = { site: SITE, rev: 7, at: 9, nodes: [meterNode({ deviceKey: remoteKey() }), { id: 'node-2', type: 'warp-core', x: 0, y: 0, props: {} }], connections: [{ id: 'c1', fromNodeId: 'node-1', fromPortId: 'out', toNodeId: 'node-2', toPortId: 'in' }] };
    main.answers.get = { success: true, schematic };
    ctl.sv.isDirty = true;
    await ctl._svSiteChanged(SITE);
    assert.equal(ctl.sv.nodes.size, 0);
    ctl.sv.isDirty = false;
    await ctl._svSiteChanged('BBBBBBBB-0000-4000-8000-000000000002');
    assert.equal(ctl.sv.nodes.size, 0, 'another Site\'s schematic is not this drawing');
    await ctl._svSiteChanged(SITE);
    assert.deepEqual([...ctl.sv.nodes.keys()], ['node-1']);
    assert.equal(ctl.sv.connections.size, 0);
    assert.equal(ctl.sv.siteRev, '7:9');
    assert.equal(sent.length, 0, 'what was taken is not sent back');
  });

  it('keeps the drawing here only when its Site is gone', async () => {
    ctl.sv.nodes.set('node-1', meterNode({}));
    main.answers.get = { success: false, code: 'NO_SITE' };
    await ctl._svSiteChanged(null);
    assert.equal(ctl.sv.siteId, null);
    assert.equal(ctl.sv.nodes.size, 1);
    await ctl._svSiteSend();
    assert.equal(sent.length, 0);
  });

  it('is not offered in a browser or phone', () => {
    delete globalThis.window.electronAPI.pairedHostsSetSiteSchematic;
    assert.equal(ctl._svSiteAvailable(), false);
    const bridge = fs.readFileSync(path.join(root, 'lib/web/client/bridge.js'), 'utf8');
    assert.doesNotMatch(bridge, /SiteSchematic/);
  });
});

describe('comparisons kept in a Site', () => {
  const SELF = 'S'.repeat(43);
  const SITE = '99999999-1111-4111-8111-111111111111';
  const ITEM = 'AAAAAAAA-1111-4111-8111-111111111111';
  const entry = (k) => ({ k, p: 1, a: ['x'], n: 'n' });
  const item = (id, first, second, kind = 'swr') => ({ id, kind, first, second });
  const site = (items = [], hosts = [HOST]) => ({ id: SITE, name: 'Hilltop', rev: 1, at: 1, hosts: hosts.map(entry), others: [], items });
  const shape = () => ctl._boardSequence(ctl._boardSections(), ctl.config.boardCardOrder)
    .map((e) => (e.section ? `${e.section.kind === 'site' ? '#' : '-'} ${e.section.title}` : e.token.replace(/host:[^|]*\|/, 'remote|')));

  beforeEach(async () => {
    main.hosts = [{ ...link(HOST), meters: [view(HOST, 'port:a'), view(HOST, 'port:b')], history: {} }];
    main.self = { id: SELF, name: 'Shack-Mac' };
    main.sites = [site()];
    ctl.removeSwrCard = P.removeSwrCard;
    ctl._getSwrRegistry = () => new Map();
    ctl.swrSafeId = P.swrSafeId;
    ctl.saveConfig = () => { seen.saved = (seen.saved || 0) + 1; };
    await ctl.setupPairedHosts();
  });

  it('names a Meter the way a Site does, and finds it again', () => {
    assert.deepEqual(ctl._siteRefFor(remoteKey('port:a')), { k: HOST, m: 'port:a' });
    assert.deepEqual(ctl._siteRefFor(LOCAL), { k: SELF, m: LOCAL });
    assert.equal(ctl._siteRefFor('nothing'), null);
    assert.equal(ctl._siteKeyFor({ k: HOST, m: 'port:a' }), remoteKey('port:a'));
    assert.equal(ctl._siteKeyFor({ k: SELF, m: LOCAL }), LOCAL);
    ctl._selfHost = null; // not a Meter Host: no Site can name this computer's Meters
    assert.equal(ctl._siteRefFor(LOCAL), null);
  });

  it('draws a card for each comparison a Site keeps, in that Site, and leaves other kinds alone', () => {
    emit({ type: 'sites', success: true, self: main.self, sites: [site([
      item(ITEM, { k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' }),
      item('BBBBBBBB-1111-4111-8111-111111111111', { k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' }, 'later'),
    ])] });
    assert.deepEqual(ctl.config.gainCards, []);
    assert.deepEqual(ctl.config.swrCards, [{ id: `swr-site-${ITEM}`, fwdKey: remoteKey('port:a'), refKey: remoteKey('port:b'), fwdMetric: 'avg', refMetric: 'avg', item: { site: SITE, id: ITEM } }]);
    ctl.config.swrCards.push({ id: 'swr-mine', fwdKey: null, refKey: null });
    ctl.config.boardCardOrder.push('swr:swr-mine');
    assert.deepEqual(shape(), ['# Hilltop', '- Tower', 'meter:remote|port:a', 'meter:remote|port:b', `swr:swr-site-${ITEM}`,
      '# Not in a site', '- This computer', `meter:${LOCAL}`, '# Comparisons', 'swr:swr-mine']);
    // The Site changes which Meters it compares: the card follows, and keeps its own choices.
    ctl.config.swrCards[0].fwdMetric = 'peak';
    emit({ type: 'sites', success: true, self: main.self, sites: [site([item(ITEM, { k: HOST, m: 'port:b' }, { k: SELF, m: LOCAL })])] });
    assert.deepEqual([ctl.config.swrCards[0].fwdKey, ctl.config.swrCards[0].refKey, ctl.config.swrCards[0].fwdMetric], [remoteKey('port:b'), LOCAL, 'peak']);
  });

  it('makes no card for Meters of a Meter Host that is not paired here, until it is paired', async () => {
    const OTHER = 'Q'.repeat(43);
    const items = [item(ITEM, { k: HOST, m: 'port:a' }, { k: OTHER, m: 'port:z' })];
    emit({ type: 'sites', success: true, self: main.self, sites: [site(items, [HOST, OTHER])] });
    assert.deepEqual(ctl.config.swrCards, []);
    assert.deepEqual(shape().filter((line) => /^[#-]/.test(line)), ['# Hilltop', '- Tower', '- Not paired on this computer: n', '# Not in a site', '- This computer']);
    main.sites = [site(items, [HOST, OTHER])];
    main.hosts.push({ ...link(OTHER, { name: 'Barn' }), meters: [], history: {} });
    await ctl._pairedSubscribe(); // what the window does when told of a Meter Host it does not know
    assert.deepEqual(ctl.config.swrCards.map((cfg) => cfg.id), [`swr-site-${ITEM}`]);
  });

  it('removes the card when the comparison was removed elsewhere, and with its Site when the Site made it', () => {
    const one = [item(ITEM, { k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' })];
    emit({ type: 'sites', success: true, self: main.self, sites: [site(one)] });
    main.calls.length = 0;
    emit({ type: 'sites', success: true, self: main.self, sites: [site([])] });
    assert.deepEqual(ctl.config.swrCards, []);
    assert.deepEqual(main.calls, [], 'the Site is not told what it already said');

    emit({ type: 'sites', success: true, self: main.self, sites: [site(one)] });
    emit({ type: 'sites', success: true, self: main.self, sites: [] });
    assert.deepEqual(ctl.config.swrCards, [], 'a card the Site made is not left behind');

    // A card the user added here, and the Site only kept, stays as this window's own.
    ctl.config.swrCards = [{ id: 'swr-1', fwdKey: remoteKey('port:a'), refKey: remoteKey('port:b'), item: { site: SITE, id: ITEM } }];
    emit({ type: 'sites', success: true, self: main.self, sites: [site(one)] });
    emit({ type: 'sites', success: true, self: main.self, sites: [] });
    assert.deepEqual(ctl.config.swrCards.map((c) => [c.id, c.item]), [['swr-1', undefined]]);
  });

  it('cannot be made to leave cards behind by Sites that come and go', () => {
    // Comparisons of Meters that are not there, in Sites that change every time.
    for (let round = 0; round < 30; round += 1) {
      const items = Array.from({ length: 16 }, (_, i) => item(`${String(round * 16 + i).padStart(8, '0')}-1111-4111-8111-111111111111`, { k: HOST, m: `nope${i}` }, { k: HOST, m: 'port:b' }, i % 2 ? 'gain' : 'swr'));
      const sites = round % 3 === 2 ? [] : [0, 1, 2].map((n) => ({ ...site(items.map((it) => ({ ...it, id: it.id.replace(/^0/, String(n)) })), [HOST]), id: `${n}${String(round).padStart(7, '0')}-1111-4111-8111-111111111111` }));
      emit({ type: 'sites', success: true, self: main.self, sites });
      assert.ok(ctl.config.swrCards.length + (ctl.config.gainCards || []).length <= 32, `round ${round}`);
    }
    emit({ type: 'sites', success: true, self: main.self, sites: [] });
    assert.deepEqual([ctl.config.swrCards.length, (ctl.config.gainCards || []).length], [0, 0]);
    assert.equal(ctl.config.boardCardOrder.filter((t) => /-site-/.test(t)).length, 0, 'nor their places on the board');
  });

  it('draws only so many, however many a Site lists, and draws what a Site says as text', () => {
    const many = Array.from({ length: 16 }, (_, i) => item(`${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`, { k: HOST, m: '"><img src=x>' }, { k: HOST, m: 'port:b' }));
    const sites = Array.from({ length: 4 }, (_, n) => ({ ...site(many.map((it) => ({ ...it, id: it.id.replace(/^0/, String(n)) })), [String(n).repeat(43)]), id: `${n}9999999-1111-4111-8111-111111111111` }));
    emit({ type: 'sites', success: true, self: main.self, sites });
    assert.equal(ctl.config.swrCards.length, 32);
    assert.doesNotMatch(P._swrMeterOptions.call(ctl, ctl.config.swrCards[0].fwdKey, null), /<img/);
    assert.match(P.renderSwrCard.call({ ...ctl, swrSafeId: P.swrSafeId, _swrMeterOptions: P._swrMeterOptions, _swrMetricOptions: P._swrMetricOptions, escapeHtml: ctl.escapeHtml, meterRegistry: ctl.meterRegistry },
      { id: ctl.config.swrCards[0].id, fwdKey: ctl.config.swrCards[0].fwdKey, refKey: null, state: {} }), /swr-card/);
  });

  it('keeps a card in the Site its forward Meter\'s Meter Host is in, once both Meters are chosen', async () => {
    const cfg = { id: 'swr-1', fwdKey: remoteKey('port:a'), refKey: null };
    ctl.config.swrCards = [cfg];
    await ctl._siteItemSave(cfg);
    assert.deepEqual(main.calls, [], 'one Meter is not a comparison yet');
    cfg.refKey = LOCAL;
    main.sites = [site([item(ITEM, { k: HOST, m: 'port:a' }, { k: SELF, m: LOCAL })])]; // what the main process then keeps
    await ctl._siteItemSave(cfg);
    assert.deepEqual(main.calls, [['set-item', SITE, { id: undefined, kind: 'swr', first: { k: HOST, m: 'port:a' }, second: { k: SELF, m: LOCAL } }]]);
    assert.deepEqual(cfg.item, { site: SITE, id: ITEM });

    // Changed again: the same item. Its forward Meter now in no Site: it leaves the Site.
    main.calls.length = 0;
    main.sites = [site([item(ITEM, { k: HOST, m: 'port:a' }, { k: SELF, m: LOCAL })])];
    cfg.refKey = remoteKey('port:b');
    await ctl._siteItemSave(cfg);
    assert.equal(main.calls[0][2].id, ITEM);
    main.calls.length = 0;
    main.sites = [site([])];
    cfg.fwdKey = LOCAL;
    await ctl._siteItemSave(cfg);
    assert.deepEqual(main.calls, [['remove-item', SITE, ITEM]]);
    assert.equal(cfg.item, undefined);
    assert.deepEqual(ctl.config.swrCards.map((c) => c.id), ['swr-1'], 'the card stays');
  });

  it('takes a comparison out of its Site when the card is removed, and never asks in a browser', async () => {
    ctl.config.swrCards = [{ id: 'swr-1', fwdKey: remoteKey('port:a'), refKey: LOCAL, item: { site: SITE, id: ITEM } }];
    ctl.removeSwrCard('swr-1');
    await sleep(5);
    assert.deepEqual(main.calls, [['remove-item', SITE, ITEM]]);
    assert.deepEqual(ctl.config.swrCards, []);

    delete globalThis.window.electronAPI.pairedHostsSetSiteItem;
    main.calls.length = 0;
    await ctl._siteItemSave({ id: 'swr-2', fwdKey: remoteKey('port:a'), refKey: LOCAL });
    assert.deepEqual(main.calls, []);
  });

  const GAIN = 'CCCCCCCC-1111-4111-8111-111111111111';
  const gain = (first, second, id = GAIN) => item(id, first, second, 'gain');
  const sitesSay = (...sites) => emit({ type: 'sites', success: true, self: main.self, sites });

  it('draws a Gain card for a gain item beside the SWR cards, follows it, and removes it', () => {
    sitesSay(site([gain({ k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' }), item(ITEM, { k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' })]));
    assert.deepEqual(ctl.config.gainCards, [{ id: `gain-site-${GAIN}`, inKey: remoteKey('port:a'), outKey: remoteKey('port:b'), metric: 'avg', item: { site: SITE, id: GAIN } }]);
    ctl.config.gainCards.push({ id: 'gain-mine', inKey: null, outKey: null });
    ctl.config.boardCardOrder.push('gain:gain-mine');
    assert.deepEqual(shape(), ['# Hilltop', '- Tower', 'meter:remote|port:a', 'meter:remote|port:b', `swr:swr-site-${ITEM}`, `gain:gain-site-${GAIN}`,
      '# Not in a site', '- This computer', `meter:${LOCAL}`, '# Comparisons', 'gain:gain-mine']);

    ctl.config.gainCards[0].metric = 'peak';
    sitesSay(site([gain({ k: SELF, m: LOCAL }, { k: HOST, m: 'port:b' })], [HOST, SELF]));
    const [followed] = ctl.config.gainCards;
    assert.deepEqual([followed.inKey, followed.outKey, followed.metric], [LOCAL, remoteKey('port:b'), 'peak']);
    assert.deepEqual(ctl.config.swrCards, [], 'the SWR item left the Site');

    main.calls.length = 0;
    sitesSay(site([], [HOST, SELF]));
    assert.deepEqual(ctl.config.gainCards.map((c) => c.id), ['gain-mine']);
    assert.ok(!ctl.config.boardCardOrder.includes(`gain:gain-site-${GAIN}`));
    assert.deepEqual(main.calls, [], 'the Site is not told what it already said');
  });

  it('takes a Gain card a Site made away with the Site, and keeps one the user added', () => {
    sitesSay(site([gain({ k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' })]));
    sitesSay();
    assert.deepEqual(ctl.config.gainCards, []);
    ctl.config.gainCards = [{ id: 'gain-1', inKey: remoteKey('port:a'), outKey: remoteKey('port:b'), metric: 'avg', item: { site: SITE, id: GAIN } }];
    sitesSay(site([gain({ k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' })]));
    sitesSay();
    assert.deepEqual(ctl.config.gainCards.map((c) => [c.id, c.item]), [['gain-1', undefined]]);
  });

  it('an item that changes kind under the same id changes card', () => {
    sitesSay(site([item(ITEM, { k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' })]));
    sitesSay(site([gain({ k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' }, ITEM)]));
    assert.deepEqual([ctl.config.swrCards.length, ctl.config.gainCards.length], [0, 1]);
  });

  it('counts both kinds against one limit', () => {
    const items = Array.from({ length: 40 }, (_, i) => item(`${String(i).padStart(8, '0')}-1111-4111-8111-111111111111`, { k: HOST, m: 'port:a' }, { k: HOST, m: 'port:b' }, i % 2 ? 'gain' : 'swr'));
    sitesSay(site(items));
    assert.deepEqual([ctl.config.swrCards.length, ctl.config.gainCards.length], [16, 16]);
    sitesSay(site(items));
    assert.equal(ctl.config.swrCards.length + ctl.config.gainCards.length, 32);
  });

  it('keeps a Gain card in the Site of its input Meter, input first, and takes it out with the card', async () => {
    const cfg = { id: 'gain-1', inKey: null, outKey: null, metric: 'avg' };
    ctl.config.gainCards = [cfg];
    ctl._handleGainCardChange('gain-1', 'inKey', remoteKey('port:a'));
    await sleep(5);
    assert.deepEqual(main.calls, [], 'one Meter is not a comparison yet');
    main.sites = [site([gain({ k: HOST, m: 'port:a' }, { k: SELF, m: LOCAL }, ITEM)])];
    ctl._handleGainCardChange('gain-1', 'outKey', LOCAL);
    await sleep(5);
    assert.deepEqual(main.calls, [['set-item', SITE, { id: undefined, kind: 'gain', first: { k: HOST, m: 'port:a' }, second: { k: SELF, m: LOCAL } }]]);
    assert.deepEqual(ctl.config.gainCards, [{ id: 'gain-1', inKey: remoteKey('port:a'), outKey: LOCAL, metric: 'avg', item: { site: SITE, id: ITEM } }], 'one card, not two');
    assert.deepEqual(ctl.config.swrCards, []);

    main.calls.length = 0;
    main.sites = [site([])];
    ctl.removeGainCard('gain-1');
    await sleep(5);
    assert.deepEqual(main.calls, [['remove-item', SITE, ITEM]]);
    assert.deepEqual(ctl.config.gainCards, []);
  });

  it('a saved card keeps its place in a Site across a restart only when both ids are ids', () => {
    const source = fs.readFileSync(path.join(root, 'renderer/modules/extensions.js'), 'utf8');
    assert.match(source, /\/\^\[0-9A-F-\]\{36\}\$\/\.test\(c\.item\.site\) && \/\^\[0-9A-F-\]\{36\}\$\/\.test\(c\.item\.id\)/);
  });
});
