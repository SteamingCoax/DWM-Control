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

`GET /api/session` answers `{"ok":true,"api":1,"app":"DWM Control","version":"1.5.0","hostName":"...","secure":true,"permissions":{...}}`. `permissions` holds the Remote-control switches: `meterSettings`, `meterRestart`, `firmware`, `files`, `rawCommands`.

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
