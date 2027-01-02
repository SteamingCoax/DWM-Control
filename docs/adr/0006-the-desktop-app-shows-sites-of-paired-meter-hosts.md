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

Without a pairing code, the user types the Meter Host's address and port. The desktop app completes the TLS handshake with whatever answers there, sends nothing, closes the connection and shows the fingerprint of the certificate it was given. The user compares it with the fingerprint that Meter Host shows in its own Settings › Network and says whether they match. Only then is the password asked for, and it is sent over a new connection that accepts that key alone, exactly as with a pairing code. The comparison by the user is what stands in for the code: an address by itself proves nothing, so nothing is kept and no password is asked for before it.

The fingerprint, addresses and name are not secret and go in a file under the app's data folder. The password is typed in the window, handed to the main process once, and sealed by the operating system's keychain through Electron's `safeStorage`, together with the key fingerprint it belongs to. It is never stored in the window or sent back to it. Where there is no keychain (Linux without a keyring) it is held in memory until the app closes.

## How Sites are shared

The desktop app does what a phone does (0005): it takes each Site a paired Meter Host keeps that is later than its own, and hands each change made in its own window to the Meter Hosts the Site names, where their "Change sites" switch is on. This computer's own record for phones counts as one of those Meter Hosts while it is one, so a Site made on a phone paired with this computer appears in its window, and the reverse.

What another Meter Host says about Sites is acted on, so it is held tighter than the phones' contract requires:

- A Meter Host may change a Site only if the Site, as kept here, already names it; writing itself into a Site does not count. It may bring new Sites that name it, a few and no more, and some room is always left for Sites made in this window.
- A Meter Host may not take another Meter Host out of a Site it has no part in, which 0005 allows a phone to do. That Meter Host's own word, or this window, moves it.
- A Site is handed to other Meter Hosts only as this computer's own window made it. A version that came from a Meter Host or a phone is shown here and goes no further, so one Meter Host cannot change what another keeps by way of this computer. A phone paired with both still carries it across, as 0005 describes.
- A Meter Host that has been told a Site no longer names it is told nothing more about that Site, except that it was removed.
- A Site whose count of changes or time would leave no room to change it again is not taken.
- This computer's own record for phones is checked by the same rules, since a phone wrote it.
- A Site made here that names this computer goes into that record, so every phone or browser signed in to this computer can read which other Meter Hosts the Site names: their names, addresses and key fingerprints, never a password. That is what sharing a Site means, and it happens only for a Site this computer was placed in.
- A Meter Host named by a Site but not paired here has no heading and no cards on the Control tab, and neither has a card that compares its Meters. One line under its Site names it as "Not paired on this computer"; the line's menu can take it out of the Site, and nothing there asks for its password: pairing is done with Add a Meter Host and what that Meter Host itself shows (its pairing code, or its address and the fingerprint on its screen), so a name and address that arrived inside a Site cannot be used to collect a password for another computer. (Until January 2027 this was a list in Settings › Network; the list was removed when each Meter Host's heading on the Control tab got its own menu.)
- Forgetting a Meter Host is about this computer only. The Site still names it, for everyone it is shared with.

## Raw commands and firmware updates

A raw command typed on the card of a Meter of another Meter Host is sent by that Meter Host, on the port it gave for the Meter, and its answer is passed back as text. A firmware update from such a card is done by that Meter Host on its own computer: it downloads the firmware, puts the Meter into update mode, finds it and uploads. This computer only asks for each step and shows the progress; it never sends a file, and where the file is on the other computer is not given to the window. The other Meter Host's raw commands and firmware switches decide every step, as they do for a phone. The card offers an update only while that Meter Host says its firmware switch is on, and asks before starting, because a Meter that does not restart by itself needs someone there. Update mode by hand, which ends on this computer's Firmware tab, stays refused for such a Meter.

## Drawings that name a Meter of another Meter Host

A part of a drawing on the Schematic tab can be bound to a Meter of another Meter Host. It is bound by this computer's name for that Meter, which starts with the Meter Host's key fingerprint, never by the id the Meter reports: a Meter Host cannot make its Meter stand in for one of this computer's own, or for another Meter Host's. A saved drawing therefore holds that name. A browser or phone signed in to this computer can open saved drawings, so it can read which Meter Host a drawing names and what the Meter is called. That is the one place where what this computer has paired with can be seen from outside the window. It carries no password and lets nothing be controlled, and taking it out would lose the binding whenever a drawing is saved from a browser.

## Comparisons

An SWR or Gain card is kept in a Site as one of its items (0005), so it is there on every device the Site is shared with. The desktop app keeps a card in the Site of its first Meter's Meter Host (the forward one, or the input) once both Meters are chosen, and takes it out when the card is removed or its Meters no longer fit. It draws a card for each comparison a Site keeps, a bounded number of them, under that Site on the Control tab. Which value is compared and how the card is laid out stay in this window's settings. A Meter of this computer can be named only while this computer is a Meter Host; until then a card of its Meters is this window's own. An item of a kind this app does not draw yet is left in the Site as it is.

## Considered Options

- **The window connects to other Meter Hosts itself.** Rejected: a page cannot check a pinned key, the server refuses cross-origin requests by design, and the passwords would sit in the page.
- **Open another Meter Host's own page in a second window.** Rejected: each Meter Host would stay a separate window, with no Sites and nothing compared across them, and the app would run a page served by another computer.
- **Pass paired Meter Hosts on to this computer's Remote devices.** Rejected: anyone signed in to this computer would act with the passwords it keeps for the others.

## Consequences

- A Meter is named by its Meter Host and its key together. A key alone is unique only within one Meter Host.
- The Remote-control switches on the other Meter Host decide what this computer may do there. An action that is switched off is shown disabled with the reason.
- Signing in tries a Meter Host's addresses together but sends the password to one of them, once, so a wrong password costs one attempt.
