---
status: accepted
---

# A phone reaches Meters only through a paired Meter Host

An iPhone app cannot open a Meter's USB serial port: iOS offers no route for a plain USB serial device without Apple's accessory hardware programme (checked December 2026). We decided that the phone app talks only to a Meter Host over the local network, and that it learns which Meter Host to trust by Pairing: scanning a QR code the Meter Host displays, which carries its address and the fingerprint of its certificate. The Meter and its firmware do not change for version 1.

## Considered Options

- **Change the meter firmware to present itself as USB MIDI or USB Ethernet,** which iOS does expose to apps. Not chosen for version 1: unproven, and needs a prototype before anyone commits to it.
- **Add a Bluetooth LE radio to the Meter.** Not chosen: a hardware revision, and Meters already in the field would not gain it.
- **Find Meter Hosts automatically on the network.** Not chosen for version 1: the QR code already carries the address.
- **A cloud relay so the phone connects from anywhere.** Rejected: it changes the security model and adds a service to run. Off-site use is by VPN.
- **Type the address and compare the fingerprint by eye.** Rejected in favour of the QR code: slower and easier to get wrong.

## Consequences

- The phone accepts the self-made certificate without a warning because it pins the one it learned at Pairing. If a Meter Host later presents a different one, the phone refuses to connect, does not send the password, and asks to be paired again.
- Certificate renewal on the Meter Host must keep the same key. When this was decided it generated a new one each time, which would force every phone to pair again at each renewal. Since 1.5.0 a renewal keeps the key, and the QR code carries the fingerprint of the key and not of the certificate, so a renewed certificate is still recognised. Deleting the key file on the Meter Host makes a new key, and every phone must then pair again.
- The password is typed once on the phone and kept in the iPhone Keychain. The QR code never carries it.
- A phone remembers several Meter Hosts and connects to one at a time.
- A phone is a Remote device like any browser: it is bound by the same Remote-control switches, and an action that is switched off is shown disabled with the reason.
