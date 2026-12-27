---
status: accepted
---

# The phone app is native Swift, in its own repository

Everything else in DWM Control is one web UI shown in three places: the desktop window, browsers, and the headless server's pages. The iPhone and iPad app breaks that pattern on purpose: it is written in Swift with its own screens, in a separate repository, and shares no UI code with the desktop app. We chose this for four reasons: it should feel like an iPhone app and not a web page in a frame, it has the best chance of passing App Review, native VoiceOver is the most dependable, and Lock Screen readouts, widgets and Apple Watch support stay possible later.

## Considered Options

- **Ship the existing Control tab inside the app in a web view, with native networking.** Rejected despite reusing the tested UI, the accessibility work and demo mode: App Review can refuse an app that reads as a repackaged website, and it closes off the native features listed above.
- **A thin app that loads the UI from the Meter Host.** Rejected: accepting a self-made certificate inside a web view is unreliable, and App Review refuses bare website wrappers.
- **A folder in this repository.** Rejected: this repository's `v*` tags trigger desktop releases, and the app needs its own version numbers, CI and release schedule.

## Consequences

- The phone never handles the meter's own protocol. It receives decoded readings and sends intents such as "set range" (see ADR 0001), so there is no second protocol implementation to maintain in Swift.
- The two apps update on different schedules. The Meter Host reports an API number, changes within a number are additive, and the phone app names a minimum; below it the app asks the user to update DWM Control on the Meter Host.
- The API contract and the simulated Meter Host stay in this repository, and the phone app's automated tests run against that simulated Meter Host.
- The phone app has its own built-in demo mode with simulated Meters, so it works before Pairing and App Review can test it without hardware.
- The app's UI and UX follow the design principles the owner already set for another of his iPhone apps, adapted for DWM Control, and are not designed afresh from general iOS defaults. In short: the system's own structure (tab bar, navigation bars, grouped lists, sheets) with DWM Control's own colours; one accent colour; the system font with Dynamic Type; a state shown by colour, icon and words together, never colour alone; tap targets of at least 44 pt; motion only where it has a purpose; and no screen is done until its empty, loading and error states are designed and it works with VoiceOver and at the largest text size. Those principles live outside this repository; read their current version before any design work on the app.
- Version 1 covers the Control tab only, on iOS and iPadOS 18 and later. Firmware update, De-Embed and Site View are not on the phone.
