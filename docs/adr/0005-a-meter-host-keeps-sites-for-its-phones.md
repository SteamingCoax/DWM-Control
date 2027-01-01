---
status: accepted
---

# A Meter Host keeps Sites for the phones paired with it

A Site was something one phone made up for itself: which Meter Hosts belong together and which of their Meters are compared. A second person had to build the same Site again by hand. We decided that a Site is also kept on the Meter Hosts it names, and that every phone paired with one of them is given it. A Site is written to a Meter Host only when its owner has turned on a new Remote-control switch, "Change sites", which is off like the others. A phone can also show a Site to another phone as a code, which works with no change on any Meter Host.

What is kept is the structure: the Site's name, its Meter Hosts as a pairing code describes them, and the comparisons. A password is never part of it, on a Meter Host or in a code. What a person chooses for their own eyes (readout, history ranges, sound) stays on their phone.

## Considered Options

- **A cloud account that holds a person's Sites.** Rejected for the same reasons as a cloud relay (0003): a service to run and a different security model.
- **The code alone, phone to phone.** Kept as the way to hand over a Site, but not enough: a later change would never reach the other phone.
- **Share the Meter Hosts' passwords with the Site.** Rejected. Each Meter Host's password is typed once on each phone, so having one password never opens another Meter Host.
- **Merge changes field by field.** Rejected as more than the problem needs: Sites are small and change rarely. Each change carries a count and the time; the higher count wins, then the later time.
- **Let any paired phone write, with no switch.** Rejected: everything else a Remote device can change sits behind a switch, and what one phone writes here is acted on by the others.

## Consequences

- A Site that spans Meter Hosts is kept on each of them. A phone that sees two copies takes the later and, where it is allowed, brings the other Meter Host up to date. A phone that reaches only one of them may see an older Site until then.
- A Meter Host belongs to one Site. When a Site that takes a Meter Host is kept, the Meter Host leaves any other Site kept there, and a Site left with nothing is marked removed. Removals are kept so that a phone still holding the Site learns of it.
- Whoever has a Meter Host's password, with "Change sites" on, decides which other computers every paired phone lists as Meter Hosts, by key and address. A false entry cannot learn a password unless a person types that Meter Host's password for it, so the phone says where a Meter Host it did not pair itself came from before it asks. The switch stays off unless the owner trusts everyone who has the password that far.
- The Meter Host checks every part of what it is sent and keeps a bounded number of Sites of bounded size; phones check it again on the way in.
- The Meter Host does not connect to the other Meter Hosts a Site names. The desktop app is one more reader and writer of the same record, under the same switch (0006).
- The channels and fields are additions, so the API number stays 1. A phone tells a Meter Host that keeps Sites by the `sites` switch in its permissions.
