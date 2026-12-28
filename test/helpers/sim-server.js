'use strict';
// Starts the real network server on top of simulated meters. Used by the server and
// browser tests, and handy for trying the browser interface without hardware:
//
//   node test/helpers/sim-server.js            # https://127.0.0.1:8399, password "sim-password"
//
// The password above exists only for these simulated meters; nothing in the app ships with one.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { AppCore } = require('../../lib/core/app-core');
const { RemoteAccessService } = require('../../lib/remote-access');
const { createConfigStore } = require('../../lib/remote-access/config');
const { hashPassword } = require('../../lib/remote-access/auth');
const { createRemoteApp } = require('../../lib/web/remote-app');
const { PERMISSIONS } = require('../../lib/core/command-policy');
const { SimMeter, makeSimDwmCore } = require('./sim-meter');

const ROOT = path.resolve(__dirname, '..', '..');

// Hashing is deliberately slow; tests that start many servers hash each password once.
const hashes = new Map();
function hashOnce(password) {
  if (!hashes.has(password)) hashes.set(password, hashPassword(password));
  return hashes.get(password);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// The simulated host reads its meters, as a real one does, and browsers watch.
// options: { password, permissions, port, meters, config, serverOptions, hubOptions, meterOptions, hostDemo }
async function startSimServer(options = {}) {
  const password = options.password || 'sim-password';
  const meters = options.meters || [
    new SimMeter({ path: '/dev/ttyACM0', uid: '1A2B3C4D5E6F7A8B9C0D1E2F', name: 'forward', watts: 48.2 }),
    new SimMeter({ path: '/dev/ttyACM1', uid: '7F9E1A20AABBCCDDEEFF0011', name: 'reflected', watts: 1.7 }),
  ];
  const sim = makeSimDwmCore(meters);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dwm-sim-'));
  const dataDir = path.join(tmp, 'data');
  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const port = options.port || await freePort();

  createConfigStore({ dataDir, permissions: PERMISSIONS }).save({
    enabled: true,
    port,
    bindAddress: options.bindAddress === undefined ? '127.0.0.1' : options.bindAddress,
    password: await hashOnce(password),
    permissions: options.permissions || {},
    ...(options.config || {}),
  });

  const logs = [];
  const core = new AppCore({
    dwmCore: sim.core,
    serialManager: sim.serialManager,
    userDataDir: dataDir,
    documentsDir: path.join(homeDir, 'Documents'),
    homeDir,
    appDir: ROOT,
    appVersion: '0.0.0-test',
    getDfuUtilPath: () => 'dfu-util',
    hubOptions: options.hubOptions,
    meterOptions: options.meterOptions,
    log: (m) => logs.push(m),
  });
  const service = new RemoteAccessService({
    app: createRemoteApp(core, { staticRoot: ROOT, version: '0.0.0-test' }), dataDir, hostName: 'sim-host',
    log: (m) => logs.push(m), serverOptions: options.serverOptions,
  });
  if (options.hostDemo) core.setHostDemo(true);
  await core.setHostPolling(true);
  await service.init();
  if (!service.server) throw new Error(`sim server did not start: ${service.lastError}`);

  const secure = service.server.secure;
  return {
    core, service, sim, meters, port, password, dataDir, homeDir, tmp, logs,
    origin: `${secure ? 'https' : 'http'}://127.0.0.1:${port}`,
    async stop() {
      await service.dispose();
      await core.dispose();
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

module.exports = { startSimServer, freePort, ROOT };

if (require.main === module) {
  const allowAll = !process.argv.includes('--view-only');
  startSimServer({ port: Number(process.env.PORT) || 8399, permissions: { allowAll }, bindAddress: process.env.BIND || '127.0.0.1' }).then((s) => {
    console.log(`Simulated DWM Control at ${s.origin}  (password: ${s.password}, ${allowAll ? 'full control' : 'view only'})`);
    const pairing = s.service.getState().status.pairing;
    if (pairing) console.log(`Pairing code for the phone app: ${pairing.code}`);
  }, (error) => { console.error(error); process.exit(1); });
}
