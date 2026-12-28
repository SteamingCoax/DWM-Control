// DWM Control's side of the remote-access module: this is everything the module needs
// to know about the app. The module itself (lib/remote-access) knows nothing about meters.
//
//   - which channels a browser may call, and which of the owner's switches each needs
//     (taken from the same table the core uses, lib/core/app-core.js CHANNELS)
//   - the firmware file a browser may upload
//   - where the interface's files are, and the bridge that gives the page window.electronAPI

const path = require('path');
const { CHANNELS } = require('../core/app-core');
const { PERMISSIONS } = require('../core/command-policy');
const { MAX_UPLOAD_BYTES } = require('../core/firmware-service');

const CLIENT_DIR = path.join(__dirname, 'client');
const LARGE_CHANNELS = new Set(['sv-ws-save', 'sv-ws-import-data']); // a workspace carries a thumbnail and the whole schematic
const DEFAULT_PORT = 8380;
// The number a phone app checks before it trusts what it is told (docs/adr/0002).
// Changes that keep the number are additive: new channels, new fields, new event
// kinds. Removing or changing the meaning of one that exists raises it.
const API_VERSION = 1;
const PAIRING_SCHEME = 'dwmcontrol';

// core: an AppCore. options: { staticRoot, version }
function createRemoteApp(core, options = {}) {
  const staticRoot = options.staticRoot || path.resolve(__dirname, '..', '..');
  return {
    name: 'DWM Control',
    version: options.version || core.appVersion,
    apiVersion: API_VERSION,
    pairingScheme: PAIRING_SCHEME,
    permissions: PERMISSIONS,

    hasChannel: (channel) => core.hasChannel(channel),
    channelPermission: (channel) => (CHANNELS[channel] ? CHANNELS[channel].permission : null),
    channelRefusal: (channel) => (CHANNELS[channel] && CHANNELS[channel].refuse) || 'throw',
    isLargeChannel: (channel) => LARGE_CHANNELS.has(channel),
    invoke: (channel, ctx, ...args) => core.invoke(channel, ctx, ...args),

    // Each browser tab is a client of the serial hub, like the desktop window.
    attachClient: (clientId, client) => core.attachClient(clientId, client),
    detachClient: (clientId) => core.detachClient(clientId),

    uploads: {
      firmware: {
        maxBytes: MAX_UPLOAD_BYTES,
        permission: 'firmware',
        handle: (fileName, buffer) => {
          try {
            return core.firmware.saveUploadedHex(fileName || 'firmware.hex', buffer);
          } catch (error) {
            throw new Error(`Not a valid firmware file: ${error.message}`);
          }
        },
      },
    },

    page: {
      root: staticRoot,
      index: 'index.html',
      mode: 'referenced',          // serve only what index.html itself loads
      assetDirs: ['assets'],
      icon: path.join(staticRoot, 'assets', 'icon.png'),
      inject: ['/web/bridge.css', '/web/bridge.js'],
      files: {
        '/web/bridge.js': path.join(CLIENT_DIR, 'bridge.js'),
        '/web/bridge.css': path.join(CLIENT_DIR, 'bridge.css'),
      },
    },
  };
}

module.exports = { createRemoteApp, DEFAULT_PORT, API_VERSION, PAIRING_SCHEME };
