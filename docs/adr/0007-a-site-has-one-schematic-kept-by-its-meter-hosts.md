# 0007. A Site has one schematic, kept by its Meter Hosts

Status: accepted (January 2027)

## Context

A drawing on the Schematic tab could already show a Meter of any paired Meter Host, but the drawing itself lived on one computer. A Site groups Meter Hosts that belong together (ADR 0005, 0006); the people who share a Site want one drawing of it, the same on every computer.

## Decision

A Site has at most one schematic. It is kept by the Meter Hosts that belong to the Site, beside their Sites and not inside them (`lib/core/site-schematics.js`): `site-schematics-list`, `site-schematic-get`, `site-schematic-put` (the `sites` switch), and a `sites-event` of type `schematics` that says only which versions are kept. The desktop app keeps its own copy and exchanges it as it exchanges Sites (`lib/core/schematic-exchange.js`). On the Schematic tab a drawing is kept in a Site with "Keep in a site…", and a Site's schematic is opened from the workspace browser.

- **Beside the Site, not in it.** A Site record is sent whole on every change and is rebuilt from known fields by every device that keeps it, so a drawing inside it would be dropped by any device that does not know the field and would make every Site message large. A device that knows nothing of schematics loses nothing this way.
- **Checked in every part.** A schematic comes from another device and is drawn on other people's screens. A Meter Host and the desktop app keep one only if every part fits: up to 128 nodes and 256 wires, 128 KB in all; ids and types from a small set of characters; a property is a number, yes or no, nothing, or a short plain word; a label is one line of text; a wire joins two nodes of the drawing. Anything else refuses the whole drawing. Text is always drawn as text.
- **A Meter is named by its Meter Host's key pin and its key there** (`host:<key pin>|<key>`), as a Site's item names one, and never by the id a Meter reports, which another computer could copy. That goes for this computer's own Meters too, so a Meter of this computer can be in a Site's schematic only while this computer is a Meter Host.
- **A Meter Host is held to what a Site holds it to.** The desktop app takes a schematic from a Meter Host only for a Site that, as kept here, has that Meter Host as a member, and only a later version that is not far ahead. It hands on only a version this window made. A Meter Host keeps a schematic only for a Site it keeps, and drops it when the Site is removed.
- **The later change wins, for the whole drawing.** `rev` and `at` as for a Site. Two people drawing at once do not merge: whoever saves last is followed. A window does not replace a drawing under its user's hands; it sends theirs instead.

## Considered Options

- **The schematic as a field of the Site, or as an item.** Rejected for the reasons above; an item is also held to a fixed shape of two Meters.
- **Several schematics to a Site.** Not now: one is enough to share a picture of the Site, and it keeps the list, the limits and the interface small. The channels name a Site, so more could be added under their own ids later.
- **Merging changes node by node.** Not now: it needs per-node versions and removals that are remembered, for a drawing few people change at the same moment.

## Consequences

- The viewport, the selection and undo stay per window. Thumbnails are not shared.
- A browser or phone signed in to a Meter Host can read that Site's schematic through the channels, but the browser interface does not offer it yet, and the phone app does not draw it yet (`docs/phone-api.md`).
- A Meter Host on an older version keeps no schematic; the drawing is then shared only among the Site's other Meter Hosts.
- A drawing kept in a Site that is then removed stays on screen as this computer's own.
