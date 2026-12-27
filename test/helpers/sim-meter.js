'use strict';
// Test-side wrapper around the simulated meters in lib/core/sim-meter.js: adds a
// dwm-core-shaped object (with a pretend firmware updater) for tests that build an
// AppCore.
const { SimMeter, SimSerialManager, parseFrame } = require('../../lib/core/sim-meter');

// A dwm-core-shaped object backed by simulated meters, enough for AppCore.
function makeSimDwmCore(meters, real = require('dwm-core')) {
  const serialManager = new SimSerialManager(meters);
  const dfu = { devices: [], uploads: [] };
  class SimFirmwareUpdater {
    async upload(hexPath, options = {}) {
      dfu.uploads.push({ hexPath, serial: options.serial });
      for (const pct of [10, 55, 100]) if (options.log) options.log(`Download\t[=====] ${pct}%`);
      return { success: true, output: 'File downloaded successfully', size: 1024 };
    }
  }
  return {
    serialManager,
    dfu,
    core: {
      ...real,
      SerialManager: function SimManagerFactory() { return serialManager; },
      listPorts: async () => serialManager.listPorts(),
      listDfuDevices: async () => ({ success: true, devices: dfu.devices, output: '' }),
      FirmwareUpdater: SimFirmwareUpdater,
      checkWinUsbDriver: async () => ({ installed: true }),
    },
  };
}

module.exports = { SimMeter, SimSerialManager, makeSimDwmCore, parseFrame };
