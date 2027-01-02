# The Meter Host's API for the phone app

What a native Remote device (the iPhone and iPad app) may rely on when it talks to a Meter Host. Browsers use the same server through the page it serves; this document is for a client that brings its own screens.

**API number: 1.** The Meter Host sends it as `api` in the answers to signing in and to `GET /api/session`. Changes that keep the number are additive: new channels, new fields, new event kinds, new states. A client ignores what it does not know. A change that removes something or alters its meaning raises the number, and the phone app names the lowest number it works with. A Meter Host older than 1.5.0 sends no `api`.

The numbers and shapes below are implemented in `lib/remote-access/server.js`, `lib/core/app-core.js` (`CHANNELS`) and `lib/core/meter-service.js`. `node test/helpers/sim-server.js` starts a simulated Meter Host to test against.

## Pairing

Settings › Network on the Meter Host shows a QR code while network access is on and encrypted (`dwm-control-server run` prints it). It holds:

```text
dwmcontrol://pair?v=1&k=<key fingerprint>&p=<port>&a=<address>&a=<address>&n=<name>
```

| Part | Meaning |
| --- | --- |
| `v` | Format of this code. 1. |
| `k` | SHA-256 of the certificate's public key (its SubjectPublicKeyInfo, DER), base64url without padding, 43 characters. |
| `p` | Port. |
| `a` | One or more addresses, most often IPv4 addresses and a `.local` name. Try each. |
| `n` | The Meter Host's name, to show the user. |

The code never carries the password. The phone connects with TLS, accepts the certificate only if its public key has fingerprint `k`, and otherwise refuses to connect and does not send the password. The Meter Host keeps its key when it renews its certificate, so the fingerprint outlives the certificate.

## Connection rules

- HTTPS, TLS 1.2 or later, port 8380 unless changed.
- The caller's address must be private, loopback or link-local unless the owner allowed public addresses.
- `Host` must be an IP address, a single-label name, a `.local`-style name or the computer's own name. Other names are refused unless the owner added them.
- Every `POST` carries `X-Remote-Request: 1`. Send no `Origin` header.
- The session is a cookie. Keep it and send it back. It lasts 12 hours idle and 7 days at most; an open event stream keeps it from going idle. A restart of the Meter Host, a password change or "Sign out all" ends it: on `401`, sign in again.

## Signing in

```text
POST /api/login        {"password":"..."}        Content-Type: application/json
```

| Answer | Meaning |
| --- | --- |
| `200 {"ok":true,"api":1}` with `Set-Cookie` | Signed in. |
| `401 {"ok":false,"error":"Incorrect password."}` | Wrong password. |
| `429 {"ok":false,"error":"...","retryAfter":N}` | Too many attempts; wait N seconds. |

`GET /api/session` answers `{"ok":true,"api":1,"app":"DWM Control","version":"1.5.0","hostName":"...","secure":true,"permissions":{...}}`. `permissions` holds the Remote-control switches: `meterSettings`, `meterRestart`, `firmware`, `files`, `sites`, `rawCommands`. A Meter Host older than 1.5.0-beta.10 has no `sites` and keeps no Sites.

`POST /api/logout` ends the session.

## Events

The client invents an id of 16 to 64 characters from `A-Z a-z 0-9 _ -` and uses it for the stream and every call.

```text
GET /api/events?client=<id>          text/event-stream
```

| Event | Data |
| --- | --- |
| `remote-ready` | `{"epoch":"...","permissions":{...}}`. Sent when the stream opens. A new `epoch` means the Meter Host has forgotten this client: subscribe again. |
| `remote-permissions` | The switches, when the owner changes them. |
| `meters-event` | See below. |
| `sites-event` | `{"type":"sites","sites":[...]}`: every Site kept, when one changes. See Sites. Also `{"type":"schematics","schematics":[{site,rev,at}]}` when the schematic of a Site changes; a client that does not draw schematics ignores it. Sent to clients that called `meters-subscribe`. |

A comment line arrives every 15 seconds. On reconnecting, `Last-Event-ID` replays what was missed, up to 256 events. Open the stream, wait for `remote-ready`, then subscribe.

## Calls

```text
POST /api/rpc/<channel>        {"args":[ ... ]}        X-Remote-Client: <id>
```

The answer is `{"ok":true,"result":...}`, or `{"ok":false,"error":"..."}` for a call that failed. A call the switches do not allow answers `ok:true` with `result.notAllowed:true` and `result.error` saying which switch; show the action disabled with that reason.

| Channel | Argument | Switch | Result |
| --- | --- | --- | --- |
| `meters-subscribe` | `{historyMs?}` | none | the snapshot below |
| `meters-unsubscribe` | | none | `{success}` |
| `meter-refresh` | `{key}` | none | `{success,meter}` |
| `meter-set-config` | `{key,name,value,element?}`; `name` is `elem`, `eval`, `etype`, `range`, `avgw` or `bright` | meterSettings | `{success,value,meter}` |
| `meter-rename` | `{key,name}` | meterSettings | `{success,name,meter}` |
| `meter-save` | `{key}` | meterSettings | `{success}` |
| `meter-identify` | `{key}` | meterSettings | `{success}` |
| `meter-connect`, `meter-disconnect` | `{key}` | meterSettings | `{success,meter}` |
| `meters-set-rate` | `{rateMs}`, 10 to 2000, for every viewer | meterSettings | `{success,rateMs}` |
| `meter-restart` | `{key}` | meterRestart | `{success}` |
| `sites-list` | | none | `{success,sites}` |
| `site-put` | `{site}` | sites | `{success,site}` |
| `site-remove` | `{id,rev,at}` | sites | `{success,site}` |
| `site-schematics-list` | | none | `{success,schematics}`: `[{site,rev,at}]` |
| `site-schematic-get` | `{site}` | none | `{success,schematic}`, `null` when the Site has none |
| `site-schematic-put` | `{schematic}` | sites | `{success,schematic}`: `{site,rev,at}` |

A request the Meter Host could not carry out answers `result.success:false` with `error` and often `code` (`NO_METER`, `NOT_CONNECTED`, `BAD_SETTING`, `BAD_REQUEST`, `NOT_RUNNING`, or the meter's own `ERR_*`). Firmware update, files and raw commands are not part of the phone app's version 1.

## Meters

The snapshot answered by `meters-subscribe`:

```json
{"success":true,"enabled":true,"rateMs":100,"demo":false,
 "meters":[ {"...": "a meter"} ],
 "history":{"<key>":[ {"...": "a reading"} ]}}
```

`history` is each Meter's recent readings, oldest first, for the last `historyMs` (30 seconds unless asked; the Meter Host keeps 10 minutes). No event carries history.

`meters-event` data, by `type`:

| `type` | Other fields | Meaning |
| --- | --- | --- |
| `meters` | `meters` | The whole list. A Meter that is not in it has gone. |
| `meter` | `meter` | One Meter changed. |
| `reading` | `key`, `reading` | A new reading. |
| `rate` | `rateMs` | The refresh rate changed. |
| `enabled` | `enabled` | Whether the Meter Host is reading its Meters. |
| `demo` | `demo` | Whether the Meter Host's demo Meters are on. |

A Meter:

```json
{"key":"usbmodem:ABC123","state":"connected","demo":false,"name":"Shack","serialNumber":"...",
 "protocolVersion":"2","firmware":{"raw":"...","version":[2,6,8]},
 "element":{"elem":1,"etype":"30ua","eval":100},"elementProfiles":[{"elem":1,"eval":100,"etype":"30ua"}],
 "range":{"cfg":1,"multiplier":2,"label":"2x"},"maxPowerW":200,"brightness":4,"averagingS":0.5,
 "reading":{"...": "a reading"},"historyEpoch":0,"lastError":null}
```

- `key` identifies the Meter in every call. `state` is `available`, `connecting`, `connected`, `not-configured`, `disconnected` or `released` (handed over for a firmware update).
- Everything but `key`, `state` and `demo` may be null or absent.
- A change of `historyEpoch` means the history kept for that Meter is to be discarded.
- A name is stored with underscores for spaces.

A reading, with power in watts and `t` in milliseconds since 1970 on the Meter Host's clock:

```json
{"t":1798400000000,"inst":12.3,"avg":11.9,"peak":15.0,"max":20.1,"min":0.0,"dev":0.4}
```

## Sites

A Site is a phone's grouping of Meter Hosts and of what compares their Meters (`docs/adr/0005`). A Meter Host keeps the Sites it is handed and gives them to every phone. It keeps no password, and it does not connect to the other Meter Hosts a Site names.

```json
{"id":"6F1E2B7A-1111-4222-8333-444455556666","name":"Home station","rev":3,"at":1798400000000,
 "hosts":[{"k":"<key fingerprint>","p":8380,"a":["10.0.0.5","shack.local"],"n":"Shack-Mac"}],
 "others":[{"k":"<key fingerprint>","p":8380,"a":["10.0.0.9"],"n":"Tower-Pi"}],
 "items":[{"id":"<UUID>","kind":"swr","first":{"k":"<key fingerprint>","m":"usbmodem:ABC123"},
           "second":{"k":"<key fingerprint>","m":"usbmodem:DEF456"},"name":"Antenna"}]}
```

- `id` and each item's `id` are UUIDs, kept in upper case.
- `hosts` are the Meter Hosts that belong to the Site, in order. `others` are Meter Hosts of other Sites whose Meters an item compares. Each is what a pairing code says: `k`, `p`, `a`, `n`.
- An item's `kind` is `swr` (`first` forward, `second` reflected) or `gain` (`first` in, `second` out); a client leaves out a kind it does not know. `k` names one of the Site's `hosts` or `others`, `m` a Meter's `key` there.
- `rev` counts the changes and `at` is the time of the last one, in milliseconds since 1970 on the clock of the phone that made it. Of two versions the higher `rev` wins, then the later `at`. A phone that changes a Site sends `rev` one higher than the one it had.
- Limits: 32 Sites, 8 Meter Hosts and 16 items in a Site, 8 addresses for a Meter Host, 48 characters in a name.

`sites-list` answers every Site kept, and `{"id","rev","at","removed":true}` for each one that was removed. `site-put` keeps a Site unless what is kept is later. `site-remove` removes one for every phone. Both answer `result.success:false` with `code` `BAD_REQUEST`, `STALE` (with the later `site`, which the phone takes), `FULL` or `NOT_SAVED`.

A Meter Host belongs to one Site: keeping a Site removes its `hosts` from every other Site kept there, raising that Site's `rev`; a Site left with no Meter Host at all is marked removed.

What a phone does with them: it takes each Site that is later than its own and adds the Meter Hosts it does not know, without a password. It sends each of its own Sites that is later to the Meter Hosts the Site names, where the `sites` switch allows. It never sends a Meter Host's password anywhere but to that Meter Host.

### The schematic of a Site

Added in January 2027, with the API number unchanged (`docs/adr/0007`). A Site has at most one schematic, kept beside it: `{"site","rev","at","nodes":[...],"connections":[...]}`. The phone app does not draw it yet; the desktop app does.

- `site` is the Site's id. `rev` and `at` work as for a Site: the later version wins, for the whole drawing.
- A node is `{"id","type","x","y","label","flipped","props"}`. `id` is up to 64 of `A-Z a-z 0-9 _ -`, `type` up to 24 of `a-z 0-9 -`, `label` one line of up to 64 characters. A property is a number, `true`, `false`, `null`, or a word of up to 64 of `A-Z a-z 0-9 space . _ -`.
- A property whose name ends in `DeviceKey` (in any case) names a Meter as `host:<k>|<m>`, with `k` and `m` as in a Site's item, or is `null`. One that ends in `DeviceName` is text like a label. One that ends in `DeviceUid` is always kept as `null`.
- A connection is `{"id","fromNodeId","fromPortId","toNodeId","toPortId"}` and joins two nodes of the drawing.
- Limits: 128 nodes, 256 connections, 24 properties to a node, 128 KB for the whole drawing, one schematic to a Site.

`site-schematic-put` keeps one only for a Site the Meter Host keeps, and answers `result.success:false` with `code` `BAD_REQUEST` (a part does not fit: nothing is kept), `NO_SITE`, `STALE` (with the version kept), `FULL` or `NOT_SAVED`. Removing a Site removes its schematic.
