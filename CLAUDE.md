# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

DWM Control is an Electron desktop app (plain CommonJS, no bundler, no framework, no TypeScript) for the DWM V2 RF power meter. It talks to meters over USB CDC serial using a `key=value` line protocol, flashes firmware via a bundled `dfu-util`, and self-updates from GitHub Releases via `electron-updater`.

## Commands

```bash
npm ci                      # use Node 22 (.nvmrc); no native compile step, serialport ships an N-API prebuild
npm start                   # electron-forge start
npm run dev                 # npx electron .  (plain)
npm run dev:safe            # --safe-mode --disable-gpu --no-sandbox (use if the window is blank/crashes)
DWM_OPEN_DEVTOOLS=1 npm run dev   # open DevTools on launch

npm test                    # node --test "test/**/*.spec.js" (built-in node:test runner)
npm run test:e2e            # real browser against the network server on simulated meters (DWM_E2E_BROWSER=chromium|firefox|webkit; needs `npx playwright install <browser>`)
DWM_E2E_DESKTOP=1 xvfb-run -a node --test e2e/desktop.e2e.js   # the real Electron app with network access on (Linux; drop xvfb-run on a desktop)
DWM_E2E_PACKAGED=dist node --test e2e/packaged.e2e.js           # the packaged app (build first: npx electron-builder --dir); serial library, dfu-util and serving out of app.asar
npm run serve -- run        # headless server from source (lib/web/headless.js); `npm run serve:sim` serves two simulated meters, password "sim-password"
```

Notes on tests: the suite lives in `test/*.spec.js` and is picked up by the glob, so no registration is needed. `.gitignore` excludes `test-*.js`, so never name a test file that way. Renderer code is tested under plain Node through `test/helpers/renderer-harness.js`, which installs browser-shaped globals and runs `renderer.js` plus every module through `vm` in `index.html` order; `makeControlStub()` gives a `this` for calling `DWMControl.prototype` methods without the constructor. Pure main-process helpers in `lib/` are required directly. The simulated meters (`SimMeter`, `SimSerialManager`, and the steady and voice demo signals) live in `lib/core/sim-meter.js` so the packaged app can use them; `test/helpers/sim-meter.js` re-exports them and adds the dwm-core-shaped wrapper tests use. `RELEASE_CHECKLIST.md` lists the manual tiers that run against hardware and packaged builds.

Builds (output in `dist/`; mac targets write to `/tmp/dwm-dist`):

```bash
npm run build:mac:unsigned  # local mac build without signing (CSC_IDENTITY_AUTO_DISCOVERY=false)
npm run build:mac | build:win | build:linux | build:all
```

Release (bumps version, commits, tags `vX.Y.Z`, pushes, creates the GitHub release, and triggers `.github/workflows/release.yml`):

```bash
npm run release:publish -- 1.2.3
npm run release:republish -- 1.2.3   # re-run CI on an existing tag
```

Requires a clean tree and an authenticated `gh`. Maintainer details are in `.internal/release-reference.md`.

CI: `.github/workflows/ci.yml` runs on every PR and push to `main` (GitHub-hosted only): syntax check of every renderer/main/lib file, `npm test`, the browser tests in Chromium, Firefox and WebKit, the desktop app tests under xvfb, the unit, browser, desktop and packaged-app tests again on `windows-latest` and `macos-latest`, and an unpacked Linux packaging dry run that verifies the `files`/`asarUnpack` config, runs the packaged-app tests, and checks that the packaged app starts headless. `release.yml` runs only on `v*` tags and manual dispatch.

## Architecture

### Process split

- `main.js` is the Electron shell: window creation, native app menu, native dialogs, auto-updater, and the `ipcMain.handle` registrations. Everything that is not a window (serial port ownership, dfu-util spawning, Site View file/workspace/log I/O, De-Embed math) lives in `lib/core/` behind `AppCore.invoke(channel, context, ...args)`, so the desktop window and remote browsers run the same code. `SHARED_CHANNELS` in `main.js` forwards those channels to the core; handlers that need a dialog or the updater stay in `main.js` and are not reachable from a browser.
- `preload.js` exposes `window.electronAPI` via `contextBridge`. It is the only bridge; `nodeIntegration` is off and `contextIsolation` is on. Every IPC channel must be listed here, and event channels must also be added to the allowlists in `onMenuAction` and `removeAllListeners`.
- Renderer is classic `<script>` tags loaded in order from `index.html`. There are no ES modules or imports in the renderer.
- Nothing under `lib/` may require `electron`: the same files run under plain Node in tests and in headless mode (`lib/web/headless.js`, started as `dwm-control-server` with `ELECTRON_RUN_AS_NODE=1`).
- Pure, Electron-free helpers used by `main.js` (the polynomial regression math for De-Embed, dfu-util path resolution) live in `lib/` and are unit-tested directly with `node:test`.

### Network access

Settings › Network serves the unmodified renderer to browsers on the local network. Three layers:

- `lib/core/`: `app-core.js` holds the `CHANNELS` table (each channel's handler, the permission a remote client needs, and whether a refusal throws or returns `{ notAllowed: true }`). `serial-hub.js` lets several clients share one port: ref-counted open/close, each client's `req` ids rewritten to hub-unique ids and back, one frame in flight per port, identical read frames coalesced, and a permission check on every frame a remote client writes. `command-policy.js` classifies frames into `meterSettings` / `meterRestart` / `firmware` / `files` / `rawCommands`; anything it does not recognize is `rawCommands`, so a new firmware command is refused remotely until it is classified there.
- `lib/core/meter-service.js` is the Meter Host's own poller (`docs/adr/0001`): it finds meters, connects through the hub as the local client `meter-service` using dwm-core's `Device`, polls `pwr.snap` at one host-wide rate and keeps recent readings. `AppCore.setHostPolling(on)` starts and stops it; `main.js` and `lib/web/headless.js` turn it on at startup, always; there is no setting, and nothing else polls. Viewers call `meters-subscribe`, are sent `meters-event` messages (`enabled`, `meters`, `meter`, `reading`, `rate`), and ask for changes through the `meter-*` channels, each tied to a remote-control switch in `CHANNELS`. `test/meter-viewer.spec.js` fails if a new `meter-*` channel is added without a line there.
- `lib/remote-access/`: an app-agnostic server module using only Node built-ins (no express, no socket library). Password sign-in (scrypt), sessions, rate limiting, HTTPS with a certificate generated per install (`tls-cert.js`), Host/Origin checks, CSP, static file whitelist. It knows nothing about meters; `test/remote-access-module.spec.js` enforces that. Its `README.md` documents the adapter interface and how to port it to another app (D-Win's Master Control is the intended second user). It is loaded lazily: with the feature off, the server and TLS code are never required.
- `lib/host-client/`: the other direction, this computer as a client of another Meter Host (`docs/adr/0006`): reads a pairing code, completes TLS, accepts only the key whose fingerprint the code carries, then signs in, calls channels and follows the event stream. Node built-ins only, no storage, nothing app-specific. Every request is created in `requestOn()` on a connection `connectPinned()` returned; do not give `http.request` an `agent` there, because it would then open its own plain-text connection. `lib/core/paired-hosts.js` uses it to pair: it keeps the paired Meter Hosts in `paired-hosts.json` under userData (0600) and each password only as `safeStorage` sealed it, bound to that host's key pin (in memory only where there is no keychain). Its channels (`paired-hosts-list`, `paired-host-add`, `-set-password`, `-rename`, `-forget`) are plain `ipcMain.handle`s in `main.js`, absent from `CHANNELS` and from the browser bridge on purpose, and none answers with a password; `test/paired-hosts.spec.js` enforces all of that. `lib/core/host-links.js` keeps a connection to each paired Meter Host (sign in, follow events, reconnect with a back-off, stop and ask when the password is refused) and tells the window through `paired-hosts-event`; the window asks for the picture with `paired-hosts-subscribe`. Everything another Meter Host says is rebuilt field by field in `lib/core/host-data.js` before it is kept or sent to the window, and a Meter of another Meter Host is keyed `host:<key pin>|<its key there>`. A `meter-*` request from this window whose key has that form is carried to that Meter Host (`REQUESTS` in `host-links.js` is the whole list: no firmware, no raw commands yet); a browser or phone never reaches this, because only `main.js`'s own handlers look at the key. In the window, `renderer/modules/paired-hosts.js` follows those events: a Meter of another Meter Host is an ordinary record with `record.remoteHost` set, its card is marked Remote with the Meter Host's name, and `_hostSyncMeters(list, history, remoteHost)` keeps each source's list apart. The same module draws Settings › Network › Other Meter Hosts (pair, type a password again, forget). It does nothing in a browser, where the bridge has no `pairedHost*` calls. With a Meter Host paired or a Site made, `refreshMeterBoard` groups the cards under headings (`_boardSections`, `_boardSequence`): each Meter under its Meter Host, each Meter Host under its Site; otherwise the board is unchanged. The desktop's own Sites are `lib/core/local-sites.js`: `sites.json` under userData, in the phone's Site shape and checked by `shared-sites.js`'s code, changed by placing a Meter Host in a Site (`paired-hosts-sites`, `paired-host-set-site`, `paired-hosts-rename-site`, `paired-hosts-remove-site`, window only) and by `lib/core/site-exchange.js`, which keeps them in step with the Meter Hosts they name as a phone would (`docs/adr/0005`): it takes what a paired Meter Host keeps that is later (`sites-list`, `sites-event`; checked in `host-data.js` `sites()`), hands over what this window changed where that Meter Host's `sites` switch is on (`Link.siteSend`, not in `REQUESTS`), and treats this computer's own record for phones as one more of them (`AppCore.keptSites`/`keepSite`/`onSitesChanged`). The rules a Meter Host is held to are listed at the top of `site-exchange.js` and in `docs/adr/0006` (it changes only a Site that already names it, cannot take another Meter Host out of a Site it has no part in, brings only a few new Sites); only a version this window made is handed on (`sites-made-here.json` remembers which; unknown means not handed on); `test/site-exchange.spec.js` holds them. A Meter Host a Site names that is not paired here is shown as not paired, and the window never asks for its password there. This computer counts as a Meter Host there while network access is on and encrypted, because that is when it has a pairing code.
- `lib/web/`: `remote-app.js` is the DWM adapter, `headless.js` the no-window entry point, and `client/bridge.js` the browser-side `window.electronAPI` built on `window.RemoteAccess`, so renderer code cannot tell which it is talking to.

Adding an IPC channel therefore means: `preload.js`, `lib/web/client/bridge.js`, and either `CHANNELS` in `lib/core/app-core.js` plus `SHARED_CHANNELS` in `main.js` (shared), or a plain `ipcMain.handle` in `main.js` with a host-only stub in the bridge. `test/bridge-parity.spec.js` fails if the bridge and preload disagree. A phone app is one more remote client, not a browser: `docs/phone-api.md` is its contract (`API_VERSION` in `lib/web/remote-app.js`; raise it only for a change that is not additive), and Settings › Network shows the pairing code it scans (`status.pairing`, drawn by `lib/remote-access/qr.js`). A certificate renewal keeps the key, because paired phones remember the key's fingerprint. The Meter Host also keeps the phones' Sites (`lib/core/shared-sites.js`, `docs/adr/0005`; `sites-list`, `site-put`, `site-remove`, event `sites-event`, the `sites` switch): it checks and bounds every part, never holds a password, and does not connect to the other Meter Hosts a Site names. Settings are in `network-access.json` under userData (mode 0600; password stored only as a hash); the certificate and key sit beside it. Defaults: off, HTTPS, port 8380, private addresses only, every remote-control switch off (view only).

### Renderer: one class, many prototype-extension files

`renderer.js` defines `class DWMControl` (core: tab switching, theme, the meter registry, serial writes) and instantiates it on `DOMContentLoaded`. Every file in `renderer/modules/` is an IIFE that attaches more methods to `DWMControl.prototype`. Load order in `index.html` matters: dwm-core's browser bundle (`node_modules/dwm-core/dist/dwm-protocol.browser.js`, which defines `window.DWMProtocol`) before `renderer.js`, then the modules, with `site-view-components.js` before `site-view.js`.

Module responsibilities:

- `extensions.js`: auto-updater UI, `loadConfig`/`saveConfig` (persisted in `localStorage` under `dwm-control-config`), output log, native menu wiring.
- `network.js`: the Network settings tab (on/off, password, port, remote-control switches, sign out all).
- `settings.js`: Settings dialog (five tabs: General/Control/Accessibility/Updates/Network), open/close logic, rendering and binding of all settings panels; `openSettings(tab)`.
- `paired-hosts.js`: the Meters of paired Meter Hosts on the Control tab, and the Other Meter Hosts list in Settings › Network (host window only).
- `host-meters.js`: the interface as a viewer of the host's poller; every window and browser is one. `setupHostPolling` subscribes at startup (`_hostFollow`); until the host answers, and whenever it says `enabled: false`, there are no cards and the window asks again every 3 s and says so once in the output log (`_hostWait`). It never polls or scans for itself. `sendApiCommand` answers reads from the host's last description of the meter (`record.hostView`, `record.hostReading`) and turns writes into the `meter-*` requests; readings arrive as `meters-event` messages. `hostIsThisComputer` comes from `electronAPI.isHostWindow()` (true in `preload.js`, false in the browser bridge) and decides who may switch demo mode and whose saved refresh rate is carried to the host at startup; it is a display hint, not a permission. Demo mode (Settings › General, `config.demoMode`) asks the host for its two demo meters (`demo:steady`, `demo:voice`: `lib/core/demo-meter.js`, `MeterService.setDemo`, host-only `meters-set-demo`, `DWM_DEMO=1` headless); their records have `isHostedDemo: true`. A firmware update from a card keeps its steps in `control-api.js`; the first (`_fwEnterDfu`) asks the host through `meter-enter-dfu`, which needs the firmware switch: the service sends `sys.dfu`, lets go of the port, and takes the meter back by itself when it returns to USB.
- `accessibility.js`: live-region announcer, spoken readouts (Web Speech), tuning tone (Web Audio), focused-meter shortcuts and the Accessibility settings group (rendered inside the Settings dialog).
- `control.js`: per-meter state factory (`createMeterState`) and meter card rendering/layouts.
- `control-api.js`: raw commands (the only thing a window opens a serial port for) and their replies, save/restart/update-mode actions, the in-card firmware update, and the reads that fill a card.
- `control-monitor.js`: showing readings on a card (start/stop), snapshot refresh, settings reads and writes, identify, SWR cards.
- `control-gauges.js` / `control-history.js`: canvas gauge and history graph drawing.
- `control-events.js`: DOM event handlers for meter and SWR cards.
- `firmware.js`: DFU tab (device refresh, hex selection, upload, Windows driver install).
- `deembed.js`: De-Embed tab.
- `site-view.js` + `site-view-components.js`: SVG schematic editor (the Schematic tab, called Site View until Sites arrived; the code and file names keep the old name); components export `window.SiteViewComponents`.

Tabs are toggled by `tabSettings` in the `DWMControl` constructor.

### Multi-meter model

The app supports many meters at once. `this.meterRegistry` is a `Map` keyed by the host's device key (`buildMeterKey` in `lib/core/meter-service.js`): `usbmodem:<uid>` from the port path on macOS, `usbserial:<sn>` from the tail of a backslash-separated Windows `pnpId` when it is 4+ alphanumeric characters, else `port:<path>`. On Linux the key is therefore the path, which is not stable across re-enumeration; `port.serialNumber` is not consulted. `isDwmPort` in dwm-core (`src/serial.js`) decides what counts as a DWM V2: the USB product string "DWM V2 ComPort" wherever serialport surfaces it (`manufacturer`, Windows `friendlyName`, or the Linux `pnpId`, where it appears as `DWM_V2_ComPort`), else VID 0483 with one of the PIDs in its `DWM_USB_PRODUCT_IDS` (5740 for older firmware, A59C assigned by ST). macOS listings carry no product string, so there the PID is the only signal; a new PID must be added to that list (then update the pinned dwm-core commit) and to the udev rules in `build/linux-postinstall.sh` and `docs/site/linux-install.html`. The host's `MeterService` scans USB, connects and reconnects; the window's list follows its `meters` events. Each record carries its own `state` (history, display choices, serial buffer for raw replies, protocol version). The main process owns ports through dwm-core's `SerialManager` (one connection per path) and forwards `serial-data` events tagged with `portPath`; the renderer routes them by looking up the record for that path.

### USB API protocol

Reference docs live in `USB API Versions/USB_API_Reference v2.md` (current) and `v1.md` (legacy). Frames are space-separated `key=value` tokens ending in `\r\n`, for example `proto=2 type=cmd cmd=pwr.snap req=101`. Responses echo `req`, which is how dwm-core's `Device` (used by `MeterService`) matches a reply to its request.

- The protocol layer (frame builder, range parser, snapshot decoding) lives in the [dwm-core](https://github.com/SteamingCoax/dwm-core) package, pinned to a commit in `package.json`. The main process requires it; the renderer gets the same code as `window.DWMProtocol` from the package's browser bundle. `test/protocol.spec.js` covers it from the app's side.
- A refused command rejects with an `Error` whose `code` property carries the meter's `ERR_*` code (or `NOT_ALLOWED` when the host's remote-control switches refuse it). Check `error.code`, not the message.
- dwm-core's `Device` sends one command at a time per meter, paces them, and falls back to `proto=1` for a meter that does not answer `proto=2`; the window learns the version from `hostView.protocolVersion`.
- Range values: config `0/1/2` map to multipliers `1x/2x/4x`. Both forms appear on the wire, so always go through the `DWMProtocol` range helpers.

### Firmware upload (DFU)

`get-dfu-devices` and `upload-firmware` (`lib/core/firmware-service.js`) spawn `dfu-util`. `getDfuUtilPath` resolves the binary per platform: bundled under `Programs/dfu-util/` for packaged builds (unpacked from asar via `asarUnpack`), with `linux-<arch>/` subfolders that CI downloads at build time (gitignored). In dev on macOS/Linux it falls back to a system `dfu-util` on PATH. Intel HEX files are converted to `.bin` before flashing. Windows needs a WinUSB driver for the DFU device (VID 0483 / PID DF11). The in-app "install driver" action (`install-winusb-driver` in `main.js`) launches `zadig.exe`, which the NSIS installer (`build/installer.nsh`) copies from `build/zadig.exe` into the install directory. `build/install-winusb-driver.ps1` and `build/dwm-dfu-winusb.inf` are a standalone elevated install script that nothing in the app or installer invokes.

### Auto-update

Update checks are skipped only when `NODE_ENV=development` AND the app is not packaged. Release assets come from the `publish` block in `package.json` (GitHub, `SteamingCoax/DWM-Control`). macOS builds must be signed and notarized for the updater to work; CI imports the cert from `MAC_CERT_P12` / `MAC_CERT_PASSWORD` secrets. Windows and Linux are cross-built on a self-hosted Linux runner (Windows via Wine + NSIS). The renderer stores `updateChannel` (`'beta'`, `'stable'`, or `null` for automatic) in localStorage and sends it to the main process on startup via `set-update-channel` before the 3-second update check, and again whenever it changes. The main-process helper `lib/update-channel.js` exports `normalizeUpdateChannel`, `isPrereleaseVersion`, and `resolveAllowPrerelease` to compute `allowPrerelease` explicitly from the user's choice in the Updates settings tab.

## Workflow

- Never commit directly to `main`. Branch per change (`fix/...`, `feat/...`, `chore/...`, `ci/...`), open a PR with `gh pr create`, squash-merge.
- Commit messages use `type(scope): summary` (`fix:`, `feat:`, `refactor:`, `docs:`, `ci:`, `chore:`). Release notes are generated from them.
- Test tiers: `npm test` for pure logic; `npm run dev` against a real meter for UI and serial; `npm run build:mac:unsigned` and run the `.app` from `/tmp/dwm-dist` before merging anything that touches packaging, native modules, or DFU.
- Releases are deliberate: `npm run release:publish -- X.Y.Z` from a clean `main`. Ship a pre-release first (`X.Y.Z-beta.N`), install it, verify it updates to the next beta, then publish the final. Pre-releases are only offered to installs that have ticked "Accept beta updates" in Settings › Updates (`updateChannel: 'beta'`, which sets `autoUpdater.allowPrerelease`); every other install, including one running a beta, skips any version with a pre-release suffix. Tags with a hyphen are additionally created as GitHub pre-releases so they never become the repo's "Latest" release. There is no rollback, so a bad stable release is fixed by publishing a higher version.
- The self-hosted Linux runner only builds Windows and Linux release artifacts and must never be targeted by a workflow that runs on `pull_request`, because a workflow triggered by a fork's pull request would execute that contributor's code on the build machine (`ci.yml` is GitHub-hosted only). Operational details for it live outside the repo in `CLAUDE.local.md`.

## Things to know before editing

- `package.json` `build.files` excludes `test-*.js`, `build/`, `dist/`, `.env*`, `*.bat`, `setup-*.sh`. Anything new that must ship in the app has to not match those patterns.
- `serialport` is never compiled locally or in CI: `build.npmRebuild` is `false` and the module's N-API prebuild works on any Electron. If a native rebuild is ever needed, `npm run rebuild` exists, but the node-gyp 9 that `electron-rebuild` pulls in needs Python < 3.12.
- Electron 42's npm package has no install script. The binary downloads lazily on the first `npx electron` run (or `npx install-electron`), and the package requires Node >= 22.12 (`engines` in `package.json`). On Node 26 that download's unzip step exits silently after one file, leaving `node_modules/electron/dist` half-extracted, so use Node 22. Both workflows read the Node version from `.nvmrc`.
- `Programs/` is in `build.files` and `dfu-util` is `asarUnpack`ed on every platform. The `mac` and `win` blocks also copy `Programs/` as `extraResources`; the `linux` block does not, so on Linux the binary exists only under `app.asar.unpacked`, which is where `getDfuUtilPath` looks first. If you add a binary, update both `getDfuUtilPath` and the packaging config.
- The renderer's Content-Security-Policy when served over the network is `script-src 'self'` with no inline scripts or handlers. Keep `index.html` free of inline `<script>` bodies and `on*=` attributes or the browser version breaks (the browser tests catch it).
- `deb.afterInstall` / `deb.afterRemove` in `package.json` point at `build/linux-postinstall.sh` and `build/linux-postremove.sh`, and electron-builder uses them **instead of** its default after-install/after-remove templates (it does not append). Those scripts therefore carry the default steps too: the `/usr/bin/dwm-control` launcher link (via `update-alternatives`), `chrome-sandbox` permissions, desktop/mime database refresh, the DWM udev rules, and the headless launcher `/usr/bin/dwm-control-server` with its `dwm-control-server@.service` systemd template. electron-builder substitutes `${executable}` and `${sanitizedProductName}` in them and errors on any other `${name}`, so shell variables in those scripts must be written without braces. `ci.yml` builds the deb and checks the generated `postinst`/`postrm`. `deb.depends` likewise replaces electron-builder's default dependency list, so it repeats that list and adds `libusb-1.0-0`, which the bundled Linux `dfu-util` links against; `ci.yml` checks the list.
- User settings live in renderer `localStorage` (`dwm-control-config` with `updateChannel` and other UI state, `dwm-siteview-*` for Site View), while Site View workspaces, recent files, and stream logs are written by the main process under the app's userData directory.
- `PROJECT_CHECKLIST.md` tracks feature status and open hardware-validation items; `AUTO_UPDATE_GUIDE.md` and `build/CODE_SIGNING_GUIDE.md` cover updater and signing setup.
