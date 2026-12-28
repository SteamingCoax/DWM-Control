# Remote access

Lets browsers on the local network use a desktop app's own interface: signed in, encrypted,
and limited to what the owner allows. Off until the owner turns it on.

This folder is self-contained. It uses Node's built-in modules only (no npm packages), knows
nothing about the app it sits in, and can be copied into another Electron or Node app as it is.
`test/remote-access-module.spec.js` enforces all three and plugs a second, unrelated app into it.

## What it does for the app

| | |
|---|---|
| Sign-in | One password, set by the owner. Stored only as a salted scrypt hash (N=2^16, r=8, p=2, one of OWASP's listed settings). Common passwords and the app's own name are refused. |
| Guessing | Five wrong tries lock that address out for 30 seconds, doubling to 15 minutes. A flood from many addresses slows every sign-in. Password checks run one at a time. |
| Sessions | A random 256-bit token in a cookie that scripts cannot read (`HttpOnly`, `SameSite=Strict`, `Secure` and `__Host-` when encrypted). The server keeps only its hash. Ends after 12 idle hours or 7 days. |
| Encryption | HTTPS by default, TLS 1.2 or newer. The computer makes its own key (ECDSA P-256) and certificate on first use; the key never leaves the settings folder and is readable by the owner only. The owner can supply a certificate instead, or turn encryption off. |
| One address | A browser that arrives over plain `http://` on an encrypted server is redirected to `https://` on the same port. |
| Who may connect | Private and loopback addresses only, unless the owner allows public ones. The `Host` header must name this machine (stops DNS rebinding). |
| Forged requests | Anything that changes state needs a matching `Origin` and a header a cross-site form cannot send. No CORS. |
| Permissions | Named switches the app defines. All off (view only) until the owner turns them on. Checked on the host for every call. |
| Files served | Only the app's interface files; never a hidden file, a path outside the page folder, or an unlisted file type. |
| Abuse limits | Size limits on every request, deadlines for slow or silent connections, a cap on connections and open tabs. |
| Cost | Nothing is loaded, listening or scheduled while it is off. Files are cached in memory, compressed once, and revalidated with `ETag`. |

What it does not do: accounts for several users, access from the internet (put a VPN in front),
or a certificate browsers trust without asking (supply one for that).

## Plugging an app in

The app describes itself with one object, the adapter:

```js
const { RemoteAccessService, createPermissionSet } = require('./lib/remote-access');

const permissions = createPermissionSet({
  keys: ['relays', 'presets'],
  // Each label is a gerund phrase completing: "Not allowed from a remote connection: <label> is turned off on the host."
  labels: { relays: 'switching relays', presets: 'changing presets' },
});

const app = {
  name: 'My App',                      // sign-in page, messages, cookie name
  version: '1.0.0',
  apiVersion: 1,                       // optional: a number a client that is not this page (a phone app) checks;
                                       // sent as `api` in the answers to signing in and to /api/session
  pairingScheme: 'myapp',              // optional: with it, getState() carries a pairing code for a phone app
  permissions,

  // Channels a browser may call: the same names the desktop window uses over IPC.
  hasChannel: (channel) => channel in channels,
  channelPermission: (channel) => channels[channel].permission || null,   // null = reading, always allowed
  channelRefusal: (channel) => 'throw',   // or 'result' to answer { success: false, error, notAllowed: true }
  isLargeChannel: (channel) => false,     // true lifts the body limit from 256 KB to 10 MB
  invoke: (channel, ctx, ...args) => channels[channel].run(ctx, ...args),
  //   ctx = { clientId, remote: true, getPermissions(), send(channel, payload) }

  // Optional: called when a browser tab appears and after it has gone.
  attachClient: (clientId, { send, getPermissions }) => {},
  detachClient: (clientId) => {},

  // Optional: files a browser may send. POST /api/upload/<name>
  uploads: { preset: { maxBytes: 65536, permission: 'presets', handle: (fileName, buffer, ctx) => ({ ok: true }) } },

  page: {
    root: path.join(__dirname, 'renderer'),  // where the interface lives
    index: 'index.html',
    mode: 'referenced',   // serve only what index.html loads (+ assetDirs); or 'directory' (see below)
    assetDirs: ['assets'],
    icon: path.join(__dirname, 'assets/icon.png'),          // optional, for the sign-in page
    inject: ['/web/bridge.js'],                              // added to the page ahead of its own scripts
    files: { '/web/bridge.js': path.join(__dirname, 'bridge.js') },
  },
};

const remote = new RemoteAccessService({ app, dataDir: app.getPath('userData'), defaultPort: 8380 });
await remote.init();                      // starts only if the owner turned it on
```

`page.mode`:

- `'referenced'`: only files the index page refers to in a `<script>`, `<link>` or `<img>` tag,
  plus the folders in `assetDirs`. Use it when the page root also holds things a browser must
  not get (main-process code, `package.json`).
- `'directory'`: any file under `page.root` with a web file type. Needed when scripts import
  each other (ES modules). `page.root` must then contain browser code only.

### The owner's controls

The app's settings window drives the service; these four calls are all it needs. Keep them
reachable from the desktop window only (in Electron, `ipcMain` handlers), never as channels.

```js
remote.getState()                    // { config: { enabled, port, encrypt, hasPassword, permissions, ... },
                                     //   status: { running, port, secure, addresses, sessions, clients, certificate, error } }
remote.update({ enabled, port, encrypt, permissions: { relays: true }, allowedHosts, ... })
remote.setPassword('...')            // every browser is signed out
remote.signOutAll()
remote.broadcast(channel, payload)   // an event for every connected browser
await remote.dispose()               // on quit
```

With a `pairingScheme`, and only while running encrypted, `status.pairing` is
`{ code, qr: { size, rows } }`: `code` is `<scheme>://pair?v=1&k=<key fingerprint>&p=<port>&a=<address>...&n=<name>`
and `rows` is the same text as a QR code (strings of `1` and `0`, drawn by `qr.js` with no
dependency). The key fingerprint is the SHA-256 of the certificate's public key, base64url. A
phone app that scans the code can recognise this computer without a certificate warning, and a
renewed certificate keeps the key, so it is still recognised afterwards. The code never
carries the password.

`getState()` never contains the password hash or the private key. `update` and `setPassword`
answer with the new state, plus `error` (a sentence for the owner) when they refuse.

### The browser side

The server adds `/web/remote-client.js` to the page. It defines `window.RemoteAccess`:

```js
RemoteAccess.rpc('gpio:setRelay', 2, true)        // Promise; rejects as the desktop call would
RemoteAccess.on('gpio:relay', (payload) => {})    // returns an unsubscribe function
RemoteAccess.off('gpio:relay', callback)          // removes that one listener; without a callback, every listener for the channel
RemoteAccess.upload('preset', file)
RemoteAccess.pickFile('.json'), .readText(file), .download(name, text), .notify(text)
RemoteAccess.session()                            // { app, version, hostName, secure, permissions }
RemoteAccess.onPermissions((permissions) => {})   // the owner changed a switch
RemoteAccess.installBadge('.titlebar-actions')    // "Remote" badge and Sign out button
RemoteAccess.start()                              // call once, from the app's bridge
```

The app's bridge (the file in `page.inject`) uses it to give the page whatever the desktop
preload gives it, usually `window.electronAPI`, and does nothing when that already exists.
While a permission is off, `<html>` carries the class `remote-no-<permission>` so the app's own
stylesheet can dim the controls it covers. The server refuses the action either way.

### Without a window

```js
const { runCli } = require('./lib/remote-access');
runCli({
  commandName: 'my-app-server', appName: 'My App', permissions, defaultPort: 8380,
  createApp: ({ options, dataDir, log }) => ({ app, dispose: async () => {} }),
}).then((code) => process.exit(code));
```

gives `run`, `set-password` and `config`, with `--port`, `--bind`, `--allow`, `--allowed-host`,
`--tls-cert`/`--tls-key`, `--no-encrypt` and `--data-dir`. It runs under plain Node, or under a
packaged Electron app started with `ELECTRON_RUN_AS_NODE=1`, so no display is needed.

## Carrying it to another app

1. Copy this folder.
2. Write the adapter (above). Take the channel list from the app's preload: every
   `ipcRenderer.invoke('x')` is a channel, and every one that changes something needs a permission.
3. Write the bridge on `window.RemoteAccess`, one line per preload method.
4. Register the four owner controls with `ipcMain` and add them to the settings window.
5. Copy `test/remote-access-module.spec.js` and point its second half at the new adapter.

### D-Win's Master Control

It already serves its renderer with `src/main/remote-server.js` (Express and Socket.IO) and
`src/renderer/remote-api.js`. That server has no sign-in, accepts any origin, and is not
encrypted; its own first line says so. This module replaces both files:

- **Adapter**: `page.root` is `src/renderer` with `mode: 'directory'` (the renderer is ES
  modules). Channels are the names in `src/main/preload.js` (`device:list`, `gpio:setRelay`,
  `preset:activate`, ...). The handlers now registered one by one with `ipcMain.handle` in
  `src/main/index.js` move into one table that both `ipcMain` and `invoke` read, as
  `SHARED_CHANNELS` does in this app's `main.js`.
- **Events**: where `remote-server.js` forwards `deviceManager`, `gpio`, sequencer, interlock and
  temperature events with `io.emit`, call `remote.broadcast` with the same names.
- **Bridge**: `remote-api.js` becomes a thin file of `RemoteAccess.rpc` and `RemoteAccess.on` lines.
- **Permissions**, suggested: `relays` (relays and fan), `sequencer`, `presets`, `meterSettings`,
  `firmware`, `settings`. Interlock rules are a safety feature: give them their own switch or
  leave them host-only.
- **Dependencies**: `express` and `socket.io` are no longer needed.
