---
status: accepted
---

# The Meter Host is the only poller

Until now every viewer polled Meters itself: the desktop window and each browser ran their own loop, and the serial hub merged two identical requests only when they overlapped in time, so traffic to a Meter grew with the number of viewers. We decided that one poller inside the Meter Host talks to Meters, and the desktop window, browsers and phones all receive its readings. A Meter then sees the same traffic whoever is watching, and the meter protocol has one implementation instead of one per kind of viewer.

## Considered Options

- **Each viewer keeps polling, and the phone app does the same in Swift.** Rejected: traffic still grows with viewers, and the polling, request matching and protocol fallback logic would exist twice, in two languages, kept in step by hand.
- **A host poller for phones only, with the desktop window and browsers unchanged.** Chosen first, then rejected: a Meter Host with its window open would still put two pollers on each Meter.

## Consequences

- The poller runs whenever Meters are attached, not only while someone is watching, and the Meter Host keeps recent readings so every viewer shows the same history on connecting. A headless Meter Host therefore holds its Meters' ports all the time.
- Each Meter has one update rate for everyone. It is a Meter Host setting; a Remote device may change it only when the "Change meter settings" Remote-control switch is on.
- Demo mode becomes a Meter Host mode: its simulated Meters go through the same poller and are seen by every viewer.
- Remote devices keep a raw path to a Meter for two things only, each behind its existing Remote-control switch: raw commands and firmware update.
- This replaces the polling code in the desktop UI, which is hardware-tested. It ships through beta releases and is checked on real Meters before the phone app is started.
