# Release Checklist

Every release, beta or stable, goes through all four tiers. Tiers 1 and 2 run on
every pull request; tiers 3 and 4 are run by hand and their results are pasted into
the release PR or the GitHub release notes. Nothing ships with an unchecked box.

## Tier 1: automated, on every PR (`ci.yml`)

- [ ] `npm test` passes (unit suite under `test/`).
- [ ] Syntax check of every main and renderer file passes.
- [ ] Linux packaging dry run passes: `app.asar` contains the entry files and the
      dwm-core browser bundle, the serialport prebuild and `Programs/dfu-util` are
      asar-unpacked, network-access files are packaged, the packaged app starts headless.
- [ ] Browser tests pass in Chromium (`npm run test:e2e`); Firefox and WebKit jobs reviewed.
- [ ] Desktop app tests pass (`DWM_E2E_DESKTOP=1 xvfb-run -a node --test e2e/desktop.e2e.js`).
- [ ] `Tests on windows-latest` and `Tests on macos-latest` pass: unit, browser, desktop and
      packaged-app suites on those hosts (packaged: serial library loads, bundled dfu-util runs,
      the interface is served out of `app.asar`).

## Tier 2: dev mode against real hardware (`npm run dev`)

Run from the VS Code terminal only after `unset ELECTRON_RUN_AS_NODE`, otherwise
Electron starts as plain Node and crashes on `app.getVersion()`.

Two meters attached, ideally one on protocol 1 firmware and one on protocol 2.

- [ ] Both meters are discovered and auto-connect within a few seconds.
- [ ] Readings arrive at the configured refresh rate on each meter for at least one minute,
      with no reconnects in the output log.
- [ ] The protocol-1 meter negotiates `proto=1` via the fallback; the other stays on 2.
- [ ] Identify blinks that meter's display, pauses updates on its card, and updates resume
      within 10 s.
- [ ] Unplug one meter: its card goes, the other keeps updating.
      Plug it back in: it reconnects on the same device key and updates resume.
- [ ] History view draws and follows live values.
- [ ] Schematic: the example workspace loads, a meter card bound to a live meter
      updates, save and reload of a workspace round-trips.
- [ ] Firmware tab: Refresh with no meter in DFU mode reports "No DFU devices found"
      without errors.
- [ ] **NVDA on Windows**: Tab list arrows move between tabs, `D` key jumps between meter
      regions, connect and disconnect are each announced once, Ctrl+Shift+R speaks the
      focused meter's reading, Ctrl+Shift+T enables the tuning tone and the pitch follows
      the needle, Ctrl+Shift+M cycles range and the "W FS" label updates, menu items read
      their accelerators without duplication.
- [ ] **VoiceOver on macOS**: Rotor lists four tabs and one region per meter, live regions
      (connection status, snapshot updates, upload log) announce changes without repeating.
- [ ] **Linux + Orca**: Spoken readouts work with `speech-dispatcher` installed, without it
      only the screen reader works, tuning tone plays and follows the needle.

### Network access (needs a second device on the same network)

- [ ] Settings › Network: set a password, switch on; the addresses and fingerprint appear.
- [ ] Phone and a second computer (Safari, Chrome, Firefox between them): certificate
      warning shows the same fingerprint, sign-in works, gauges live on both at once
      while the host window stays live too.
- [ ] All switches off: range change from the browser is refused with a notice and the
      meter does not change. Switch "Change meter settings" on: the same change goes
      through without reloading the browser.
- [ ] Firmware update from the browser with "Update firmware" on, real meter, to completion.
- [ ] Unplug a meter: both the host and the browser show it gone; replug: both recover.
- [ ] With network access on and encrypted, Settings › Network shows "Pair the iPhone or iPad
      app" with a QR code; a phone's camera reads it as a `dwmcontrol://pair?...` link. With
      encryption off the block is gone.
- [ ] "Sign out all browsers" returns every device to the sign-in page. Switch off: the
      address stops answering.
- [ ] Raspberry Pi, no display: install the arm64 `.deb`, `dwm-control-server set-password`,
      enable the service, reboot, the page is reachable and the meter is live.

### Host polling (the host reads the meters, every window and browser watches)

Run with two real meters, one of them on protocol 1 if available, and a second device
signed in over the network. There is no switch: this is the only way meters are read.

- [ ] Start the app: both cards go live within a few seconds, and the output log says
      this computer is reading the meters (in a browser: that the host computer is).
- [ ] Two viewers on one meter (the window and a browser): both show the same reading,
      and opening the browser does not change how often the meter's activity light blinks.
- [ ] Refresh rate at both limits (10 ms and 2000 ms): readings follow, no failures are
      logged, and the rate shown in the browser follows the host's.
- [ ] A setting changed in the window (range, element, averaging, brightness, name) shows
      in the browser within a second, and the other way round with "Change meter settings" on.
- [ ] Unplug a meter: its card goes in the window and the browser; replug: both recover.
- [ ] The protocol-1 meter connects, reads and takes a setting.
- [ ] Disconnect and Connect on a card work from the window; from the browser they are
      refused with a notice unless "Change meter settings" is on.
- [ ] Firmware update from a card, real meter, to completion: the card shows progress,
      the meter restarts by itself and the card returns to live readings. Repeat from the
      browser with "Update firmware" on.
- [ ] Start an update and close the browser that started it once the meter is in update
      mode: finish the flash from the Firmware tab; the meter is polled again on its return.
- [ ] Demo mode on: the two demo meters appear in the window and the browser; off: they
      go from both, real meters untouched.
- [ ] A raw command from a card's details shows its reply while readings continue; from the
      browser it is refused unless "Send raw commands" is on.
- [ ] Restart a meter from its card: it returns to live readings by itself, history kept.
- [ ] With another program holding a meter's port, its card says "In use by another
      program."; close that program and the card connects by itself.
- [ ] Headless (`dwm-control-server run`): a browser shows live meters. Stop and start the
      server with the page open: the page recovers (after signing in again if asked).
- [ ] Update from a version that had the switch turned off: the app reads the meters anyway.

## Tier 3: packaged build on this Mac (`npm run build:mac:unsigned`)

Run the `.app` from `/tmp/dwm-dist/mac` (Intel) or `/tmp/dwm-dist/mac-arm64`
(Apple Silicon). Dev mode cannot cover these: the updater is skipped when running
from source, and `getDfuUtilPath` uses the PATH binary instead of the bundled one.

- [ ] App launches, both meters connect, gauges live.
- [ ] Main-process log shows `getDfuUtilPath - Using bundled dfu-util:` with a
      path inside the `.app`, not `/usr/local/bin`.
- [ ] On launch the auto-updater checks GitHub and reports the current version as
      up to date (or offers the newer stable, if one exists).
- [ ] Per-meter "Check Updates" reports the installed firmware and the latest
      release from `SteamingCoax/DWM-V2_Firmware`.
- [ ] Full flash on a test meter: "Enter DFU Mode & Update Firmware", the meter's
      serial port disappears, Refresh lists it as a DFU device with its serial
      number, "Download Latest Firmware" fetches the `.hex`, Upload reaches 100%
      and ends with "Firmware upload successful."
- [ ] Do NOT power-cycle: the meter restarts into the new firmware by itself, the
      card shows "Update complete, waiting for meter to restart…" then "Reconnected"
      within ~20 s (the power-cycle hint appears only if it times out).
      It reconnects on the same device key, "Check Updates" shows the new version
      as up to date, element rating, range and brightness are unchanged.
- [ ] The meter's stored name resets to `DWM_V2` after a flash. Rename it from the
      card header and confirm the name persists across a reconnect.
- [ ] Settings dialog opens from the gear button in the title bar, from Ctrl+, (Windows/Linux) or Cmd+, (macOS), and from the "Settings…" button above the meter board; Escape closes it and focus returns to the app.
- [ ] Updates tab: with "Accept beta updates" off, a stable install ignores a newer beta; with it on, the beta is offered and installs.

Reference run, 2026-09-26, v1.3.6 + dwm-core, x64 build: all boxes passed;
flash v2.6.3 -> v2.6.5 wrote 399,536 bytes; dfu-util reported "Error during
download get_status" at the leave request, which the app correctly treats as
success.

## Tier 4: pre-release rehearsal (`npm run release:publish -- X.Y.Z-beta.N`)

The only tier that covers signing, notarization, the Windows installer and WinUSB
step, the three Linux architectures, and the update path itself.

- [ ] `release.yml` finished all three jobs; the release holds the mac DMG and ZIP
      for x64 (and for arm64 on a stable release; a pre-release is Intel only for
      now), the Windows Setup EXE, Linux AppImage and deb for x64,
      arm64 and armv7l, and every `latest*.yml`.
- [ ] The GitHub release is flagged as a pre-release and is not marked "Latest".
- [ ] Install beta.N on the Mac, Windows and Linux test machines (`docs/beta-test-sheet.md`
      is the sheet to hand a tester on Windows or Linux). On each, run the
      Tier 3 boxes that apply (at minimum: launch, connect, bundled dfu-util path,
      one flash on Windows to exercise the WinUSB driver step).
- [ ] Linux deb: after `sudo apt install ./DWM-Control-*.deb`, "DWM Control" is in
      the application menu, `dwm-control` starts it from a terminal, a plugged-in
      meter connects without adding the user to `dialout`, and
      `/etc/udev/rules.d/49-dwm.rules` exists. After `sudo apt remove dwm-control`
      the launcher and the rules file are gone.
- [ ] Publish beta.N+1 (no code change needed). Every beta install offers it,
      downloads it, and restarts into it.
- [ ] Only then publish the stable X.Y.Z. Confirm a stable-channel install offers it.

There is no rollback. A bad stable release is fixed by publishing a higher version.
