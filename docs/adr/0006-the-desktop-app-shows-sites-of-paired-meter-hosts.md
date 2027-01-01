---
status: accepted
---

# The desktop app shows Sites made of paired Meter Hosts

The phone app groups Meter Hosts into Sites and compares Meters across them. The desktop app could show only the Meters plugged into its own computer. We decided that the desktop app does what the phone does: it pairs with other Meter Hosts on the network and shows them, with its own, grouped into Sites. The main process is the client of the other Meter Hosts; the window keeps talking to the main process only.

## Decisions

- **The name is Site, as on the phone.** The tab that was called "Site View" is a drawing editor and becomes "Schematic", so that Site means one thing in every app.
- **Sites live in the Control tab,** grouped by Site and then by Meter Host. A Meter that belongs to another Meter Host is marked so that this is obvious at a glance.
- **This computer is one of the Meter Hosts in a Site when it is set to be a Meter Host,** whether or not a Meter is plugged in. Otherwise it only shows other Meter Hosts. It is set to be one while network access is on and encrypted (Settings › Network): that is when it has a pairing code, and so a key and addresses a Site can name. There is no separate switch. With network access off, Meters plugged into it are still shown, under "This computer", but it cannot be placed in a Site.
- **A Remote device of this computer sees only this computer's own Meters.** What this computer has paired with is never passed on.
- **The first version views Meters, changes their settings and compares them.** Firmware update and raw commands on another Meter Host follow, until another Site can be controlled in full, on the phone as well.
- **Sites are kept in a file on this computer,** in the shape the phone uses. A Meter Host also keeps Sites for whoever is paired with it (0005), and the desktop app exchanges its Sites with the Meter Hosts they name, as a phone does.

## How another Meter Host is trusted

The same way a phone trusts it (ADR 0003). The user pastes the Meter Host's pairing code and types its password once. The desktop app completes the TLS handshake, compares the server's key with the fingerprint in the code, and creates a request only on a connection that passed. A computer with another key is refused before anything is sent to it. There is no plain-text path: a Meter Host with encryption turned off shows no pairing code and cannot be paired. `lib/host-client/` implements this with Node's built-in modules only and stores nothing.

The fingerprint, addresses and name are not secret and go in a file under the app's data folder. The password is typed in the window, handed to the main process once, and sealed by the operating system's keychain through Electron's `safeStorage`, together with the key fingerprint it belongs to. It is never stored in the window or sent back to it. Where there is no keychain (Linux without a keyring) it is held in memory until the app closes.

## How Sites are shared

The desktop app does what a phone does (0005): it takes each Site a paired Meter Host keeps that is later than its own, and hands each change made in its own window to the Meter Hosts the Site names, where their "Change sites" switch is on. This computer's own record for phones counts as one of those Meter Hosts while it is one, so a Site made on a phone paired with this computer appears in its window, and the reverse.

What another Meter Host says about Sites is acted on, so it is held tighter than the phones' contract requires:

- A Meter Host may change only a Site that names it, or take itself out of one. It cannot change or remove a Site it has no part in. It can still move another Meter Host into its own Site, which 0005 accepts.
- A Site is handed to other Meter Hosts only as this computer's own window made it. A version that came from a Meter Host or a phone is shown here and goes no further, so one Meter Host cannot change what another keeps by way of this computer. A phone paired with both still carries it across, as 0005 describes.
- A Site whose count of changes or time would leave no room to change it again is not taken.
- A Meter Host named by a Site but not paired here is shown as "Not paired on this computer". The window never asks for its password there: pairing is done with the pairing code that Meter Host shows, so a name and address that arrived inside a Site cannot be used to collect a password for another computer.
- Forgetting a Meter Host is about this computer only. The Site still names it, for everyone it is shared with.

## Considered Options

- **The window connects to other Meter Hosts itself.** Rejected: a page cannot check a pinned key, the server refuses cross-origin requests by design, and the passwords would sit in the page.
- **Open another Meter Host's own page in a second window.** Rejected: each Meter Host would stay a separate window, with no Sites and nothing compared across them, and the app would run a page served by another computer.
- **Pass paired Meter Hosts on to this computer's Remote devices.** Rejected: anyone signed in to this computer would act with the passwords it keeps for the others.

## Consequences

- A Meter is named by its Meter Host and its key together. A key alone is unique only within one Meter Host.
- The Remote-control switches on the other Meter Host decide what this computer may do there. An action that is switched off is shown disabled with the reason.
- Signing in tries a Meter Host's addresses together but sends the password to one of them, once, so a wrong password costs one attempt.
