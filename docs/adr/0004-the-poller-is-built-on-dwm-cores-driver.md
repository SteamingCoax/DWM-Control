---
status: accepted
---

# The Meter Host's poller is built on dwm-core's driver

ADR 0001 put one poller inside the Meter Host. The desktop UI already had a hardware-tested polling loop with its own request queue, reply matching and protocol-1 fallback, and the dwm-core package had a second implementation of the same things in its `Device` driver. We decided that the poller uses dwm-core's driver, and that the driver was changed to accept a connection it is handed instead of always opening the serial port itself. The poller hands it a connection that goes through the Meter Host's serial hub, so the poller is one more client of the hub and a raw command or a firmware update from a viewer still shares the port with it.

## Considered Options

- **Move the desktop UI's polling code into the Meter Host.** Rejected: it was written against the window (timers, card state, the page's globals), so moving it meant rewriting it, and the meter protocol would still have two implementations, one here and one in dwm-core.
- **Write a new poller for the Meter Host from the protocol reference.** Rejected: a third implementation, with none of the hardware testing of the other two.
- **Use dwm-core's driver as it was, opening the port itself.** Rejected: the port would bypass the serial hub, so raw commands and firmware updates from viewers could not share it and the Remote-control switches would not be checked on that path.

## Consequences

- The meter protocol has one implementation, in dwm-core. A protocol fix is made there and reaches this app by updating the pinned commit in `package.json`.
- One command at a time per Meter, the pacing between commands, and the fallback to protocol 1 are the driver's behaviour, not this app's. The desktop UI's own queue and fallback were removed.
- The driver's behaviour with a protocol-1 Meter is covered here by a simulated Meter only until one is checked on real hardware.
- Other programs that use dwm-core get the same driver the app is tested with.
