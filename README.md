# DWM Control

DWM Control is a cross-platform desktop app for DWM V2 device workflows.

It provides:
- Firmware upload to DFU devices
- Device control and monitoring
- De-Embed analysis tools
- In-app update checking and installation

Supported platforms:
- macOS
- Windows
- Linux

## What New Users Should Do First

1. Install the latest release for your platform from GitHub Releases.
2. Connect your device.
3. Open the Firmware Upload tab.
4. Click Refresh to detect DFU devices.
5. Choose firmware and upload.

## Main Features

### Firmware Upload
- Detects connected DFU devices
- Supports Intel HEX firmware files
- Lets you either:
  - Download the latest firmware, or
  - Select a local HEX file
- Shows upload progress and output logs

A connected meter can also update itself from its card on the Control tab: **Check Updates** compares the meter's firmware with the latest release, and when a newer one exists the button becomes **Update to vX.Y.Z**. Clicking it downloads the firmware, reboots the meter into DFU mode, waits for the DFU device, uploads, and shows progress in the card. The meter restarts by itself when the upload finishes and the app reconnects to it automatically (if it does not come back within 20 seconds, the app suggests power-cycling it). On Windows the DFU device needs the WinUSB driver first (Firmware tab). The Firmware tab remains available for manual control.

### Control Tab
- Device controls are generated dynamically for supported hardware
- Includes live device discovery and interaction workflow

### Settings
The Settings dialog provides centralized configuration across five tabs:
- **General**: Theme (Dark, Light, Ocean, Carbon, Amber), demo mode (two simulated meters, off by default)
- **Control**: Refresh rate, board layout, serial debug logging, auto-start polling on connect, an "Add SWR / Return Loss Card" button, and an "Add Gain Card" button (an input meter against an output meter, in dB)
- **Accessibility**: Spoken readouts, tuning tone, announcements, keyboard shortcuts
- **Updates**: Version info, "Accept beta (pre-release) updates" checkbox, manual update check
- **Network**: Use DWM Control from a browser on another device (off by default); see [Network Access](#network-access)

Open Settings from the gear button in the title bar or the keyboard shortcut (Ctrl+, on Windows/Linux; Cmd+, on macOS). Press Escape to close and return focus.

An SWR / Return Loss card can also be added from **Edit > Add SWR / Return Loss Card** (Ctrl+Shift+W on Windows/Linux; Cmd+Shift+W on macOS).

### Demo Mode
Settings › General › "Demo mode" adds two simulated meters to the Control tab without any hardware: **Demo Steady** holds a constant carrier around 50 W, and **Demo Voice** produces an SSB-style voice envelope so PEP hold, history graphs and SWR cards can be demonstrated. Demo meters answer the full USB API in-app, so Config, range changes and even the in-card firmware update (simulated) work on them. Off by default.

### Beta Updates
The Updates tab includes a checkbox to control whether the app offers beta (pre-release) versions. With "Accept beta updates" checked, the app offers pre-release versions as they are published. Unchecked, it ignores any newer beta and only installs stable releases. The box is off by default, so the app offers only stable releases until you tick it; this applies even when the installed version is itself a beta.

### Accessibility
- **Screen readers**: NVDA on Windows, VoiceOver on macOS, and Orca on Linux all work without any configuration. The tab strip is a real tab list (use arrow keys to move between tabs). Each meter card is a named region, so NVDA users can press `D` to jump between meters. Each gauge exposes its current reading as text, the output console and upload log are live regions, and connection, range, firmware-upload and De-Embed results are announced automatically.
- **Spoken readouts** (off by default): The app can speak the focused meter's reading using the system voice at a configurable interval, when the value changes, or on demand. Settings live in the Settings dialog's Accessibility tab and include metric selection, interval, change threshold, voice, playback rate, and options to include the meter name and SWR data.
- **Tuning tone** (off by default): A continuous tone whose pitch follows the focused meter's power. By default, it ranges from 100 Hz at zero to 1 kHz at full scale; both ends are adjustable in the Settings dialog's Accessibility tab for flexible tuning of amplifiers by ear.
- **Keyboard shortcuts** (Ctrl+Shift on Windows and Linux, Cmd+Shift on macOS; all are also in the Accessibility menu): Shortcuts never fire while typing in a text field. NVDA users can use browse or focus mode as needed. On Linux, spoken readouts require `speech-dispatcher` to be installed (`sudo apt install speech-dispatcher` on Debian/Ubuntu). If the tone does not start after launch, press Ctrl+Shift+T once to restart it.

| Shortcut | Action |
| --- | --- |
| Ctrl+Shift+S | Toggle spoken readouts |
| Ctrl+Shift+T | Toggle tuning tone |
| Ctrl+Shift+R | Speak the focused meter's reading now |
| Ctrl+Shift+D | Describe the focused meter (name, element, range, full scale) |
| Ctrl+Shift+P | Peak hold on/off (latches the highest reading until turned off) |
| Ctrl+Shift+M | Cycle range 1x → 2x → 4x |
| Ctrl+Shift+A | Cycle readout metric (average → PEP → instantaneous → maximum) |
| Ctrl+Shift+Right / Left | Next / previous meter |
| Ctrl+Shift+1 … 8 | Jump to meter 1 … 8 |

### USB API Migration Note
- Outgoing control frames now default to `proto=2`.
- The app still accepts `proto=1` responses during the transition window, but that compatibility path is temporary.
- If a meter only speaks the original API, the app will fall back to `proto=1` per device automatically.
- When it falls back, the app translates the modern command names to the legacy v1 vocabulary automatically.
- Range values now use `1x`, `2x`, and `4x` in power responses, with config values mapped as `0 = 1x`, `1 = 2x`, and `2 = 4x`.

### De-Embed Tab
- Power and unit configuration
- Measurement and sampling helpers
- Polynomial regression workflow for analysis

### Network Access
DWM Control can serve its own interface to browsers on the same network, so a phone, tablet or another computer can watch and operate the meters attached to this one. It is off by default and nothing listens on the network until it is switched on.

**Turning it on (computer with a screen):** Settings › Network. Set a password (8 characters or more; common ones are refused), tick "Allow access from other devices", then open one of the addresses shown, for example `https://192.168.1.20:8380`, in a browser on the other device.

**What a remote browser may do** is chosen with the switches on the same tab. All are off to begin with, which means a remote browser can watch but change nothing:

| Switch | Allows |
| --- | --- |
| Change meter settings | Range, element, statistics reset, meter name, save to the meter |
| Restart a meter | The restart command |
| Update firmware | Firmware upload and entering update mode |
| Save workspaces and logs | Schematic workspaces and stream logs written on the host |
| Change sites | The sites the iPhone and iPad app keeps on the host for everyone paired with it |
| Send raw commands | Anything else sent to a meter |
| Allow everything | All of the above |

Changes take effect immediately for browsers already connected. Choosing folders on the host, app updates and the Windows driver install are never available remotely.

**Security:**
- The connection is encrypted (HTTPS, TLS 1.2 or newer) with a certificate and private key generated on that computer the first time the feature is switched on. Nothing is shared between installs and no key ships with the app. Because the certificate is self-made, each browser shows a warning once; compare the fingerprint the browser shows with the one in Settings › Network, then continue. To use your own certificate instead, set `tlsCertPath` and `tlsKeyPath` in `network-access.json` in the app's data folder, or on a headless host run `dwm-control-server config --tls-cert <file> --tls-key <file>`.
- One password, stored only as a salted scrypt hash. Five wrong tries lock that address out for 30 seconds, doubling up to 15 minutes.
- Only addresses on the local network are answered. It is not designed to be exposed to the internet; use a VPN to reach it from elsewhere.
- "Sign out all browsers" on the same tab ends every remote session.

**Headless use (Raspberry Pi or any computer with no screen):** the Linux `.deb` also installs a `dwm-control-server` command and a service.

```bash
dwm-control-server set-password            # asks for the password, stores only its hash
dwm-control-server config --allow meterSettings,firmware    # optional; default is view only
sudo systemctl enable --now dwm-control-server@$USER        # start now and at every boot
journalctl -u dwm-control-server@$USER -n 20             # addresses and certificate fingerprint
```

The user running it must be in the `dialout` group (and `plugdev` for firmware updates). Run either the desktop app or the service on one computer, not both, since each would claim the meters. From a source checkout the same server starts with `npm run serve -- run`.

Tested in Chromium, Firefox and WebKit (Safari's engine). Any current browser works; there is nothing to install on the remote device.

### In-App Updates
- Header button lets users check for updates manually
- If an update is available, users can download and install from the app
- If already up to date, the app shows a confirmation notification

## Installation

Download the release asset matching your OS:
- macOS Intel: DMG
- macOS Apple Silicon: ZIP
- Windows: Setup EXE
- Linux: AppImage or DEB

## Usage Guide

### Firmware Upload Workflow

1. Open Firmware Upload.
2. Click Refresh in Device Selection.
3. Select a detected DFU device.
4. Provide firmware:
   - Download Latest Firmware, or
   - Choose Local File and select a HEX file
5. Click Upload Firmware.
6. Watch Upload Output for status and completion.

### Checking for App Updates

1. Click Check Updates in the header.
2. If update is available:
   - Confirm download when prompted
   - Confirm restart when download completes
3. If no update is available:
   - You will see an Up to Date notification

## Troubleshooting

### DFU Device Not Found
- Confirm USB cable supports data (not charge-only).
- Reconnect device and click Refresh again.
- Ensure device is in DFU mode.
- On Windows, use Launch Zadig from Firmware Upload when shown, then install the correct driver.

### Firmware Upload Fails
- Verify the selected file is a valid HEX firmware file.
- Re-check selected DFU target.
- Retry after disconnecting and reconnecting the device.

### Update Check Fails
- Check internet connectivity.
- Retry after a short delay.
- If running in development mode, real update checks are intentionally disabled.

## Development Setup

Prerequisites:
- Node.js 20+
- npm

Install and run:

1. Install dependencies
   npm install

2. Run app in development
   npm start

Optional development run commands:
- npm run dev
- npm run dev:safe
- npm run dev:no-gpu

## Build Commands

From repository root:

- Build current platform
  npm run build

- Build macOS
  npm run build:mac

- Build unsigned macOS
  npm run build:mac:unsigned

- Build Windows
  npm run build:win

- Build Linux
  npm run build:linux

- Build all targets
  npm run build:all

Build outputs are written to dist.

## Release and Publishing

Recommended one-command publish flow:

npm run release:publish -- 1.2.3

This will:
- Update package version
- Commit release version bump
- Create and push git tag
- Create release entry if missing
- Trigger GitHub Actions build and upload pipeline

Internal maintainer checklist is available in:
- .internal/release-reference.md

## Project Structure

- main.js: Electron main process and native integrations
- preload.js: Secure IPC bridge for renderer
- renderer.js: Main renderer application logic
- renderer/modules/extensions.js: UI extension methods (including updater UI logic)
- index.html: App layout and tabs
- styles.css: Main UI styling
- styles-control.css: Additional control-specific styling
- lib/core: Everything the app does that is not a window: meter connections shared between clients, firmware, Site View storage
- lib/remote-access: Self-contained network server module (sign-in, sessions, encryption, permissions); no third-party code
- lib/web: Glue between the two, the headless entry point, and the browser-side bridge
- Programs: Bundled binary resources including DFU tooling

## License

MIT
