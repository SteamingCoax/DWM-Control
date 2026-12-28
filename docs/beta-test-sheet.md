# Beta test sheet: Windows and Linux with a real meter

For a tester with one computer, one DWM V2 meter (two if you have them) and a USB cable.
A phone or second computer on the same network is needed for part 5 only. It takes about
30 minutes. Write "pass" or what you saw beside each step, and send the sheet back with the
output log (step 7.2).

The beta being tested is on the releases page:
<https://github.com/SteamingCoax/DWM-Control/releases>. Use the newest one marked
"Pre-release".

## 1. Install

**Windows**

1. Download `DWM-Control-<version>-Windows-Setup.exe` and run it.
2. Start DWM Control from the Start menu.

**Linux (Debian, Ubuntu, Raspberry Pi OS)**

1. Download the `.deb` for your computer: `amd64` for a PC, `arm64` or `armv7l` for a
   Raspberry Pi.
2. In a terminal, in the folder you downloaded it to:

   ```bash
   sudo apt install ./DWM-Control-*.deb
   ```

3. Start "DWM Control" from the application menu.

Check:

- [ ] 1.1 The app starts and Settings › Updates shows the version you downloaded.

## 2. The meter is read

1. Plug the meter in with the app open.

- [ ] 2.1 A card for the meter appears and shows a reading within about 5 seconds, without
      you pressing anything. On Linux this must work without adding yourself to any group.
- [ ] 2.2 The output log says this computer is reading the meters.
- [ ] 2.3 With a second meter plugged in, it gets its own card and both read.
- [ ] 2.4 Put power through the meter if you can: the reading follows it.

## 3. Settings and refresh rate

- [ ] 3.1 Change the brightness on the card: the meter's screen changes. Put it back.
- [ ] 3.2 Change the range, then the averaging: the card shows the new value and the
      reading carries on. Put them back.
- [ ] 3.3 Settings › Control: set "Refresh Rate (ms)" to 10 ms, then 2000 ms, then back to
      100 ms. The reading follows each time and no failures appear in the output log.
- [ ] 3.4 Press Disconnect on the card, then Connect: readings stop, then return.

## 4. Unplug, replug, restart

- [ ] 4.1 Pull the USB cable: the card goes within a few seconds.
- [ ] 4.2 Plug it back in: the card returns and reads by itself. On Linux, note whether you
      get one card or a second, leftover one.
- [ ] 4.3 Restart the meter from its card: the card says "Not responding. The host computer
      is reconnecting.", then reads again by itself within about 10 seconds.
- [ ] 4.4 Close the app and open it again: the meter reads again without pressing anything.
- [ ] 4.5 Open a second program that uses the meter's serial port (a serial terminal, or an
      older DWM Control) before starting the app. The card says "In use by another
      program." Close that program: the card connects by itself within about 30 seconds.

## 5. From a browser on another device

1. Settings › Network: set a password and switch network access on. Leave every
   remote-control switch off.
2. On the phone or second computer, open the address the app shows. Accept the certificate
   warning and sign in.

- [ ] 5.1 The page shows the same meter and the same reading as the app.
- [ ] 5.2 Changing a setting from the browser is refused with a notice.
- [ ] 5.3 Switch on "Change meter settings" in the app: the same change from the browser now
      works and shows in the app within a second.
- [ ] 5.4 Switch network access off: the page stops answering.

## 6. Firmware update

Only if you are willing to re-flash the meter. It keeps its settings except its name, which
goes back to `DWM_V2`.

**Windows only, first time:** the update needs a driver for the meter's update mode. If the
update says no DFU device was found, open the Firmware tab, install the WinUSB driver from
there, and start the update again.

1. On the meter's card, press "Check Updates", then start the update.

- [ ] 6.1 The card shows progress and says not to unplug the meter.
- [ ] 6.2 The upload reaches 100% and reports success.
- [ ] 6.3 Do not power-cycle the meter. It restarts by itself and the card reads again
      within about 20 seconds.
- [ ] 6.4 Element, range, averaging and brightness are as they were.
- [ ] 6.5 With a second meter: it kept reading throughout.

## 7. Finish

- [ ] 7.1 Leave the app reading for 5 minutes. The reading never freezes and the output log
      shows no errors.
- [ ] 7.2 Copy the output log and send it back with this sheet, the app version, the
      operating system and its version, and the meter's firmware version from its card.
- [ ] 7.3 Linux only: after `sudo apt remove dwm-control` the app is gone from the menu.

## If something goes wrong

Write down the step number, what you expected and what happened, and copy the output log
before closing the app. A screenshot of the card helps.
