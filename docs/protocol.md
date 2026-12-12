# The relay protocol

The relay is a dumb pipe. It routes encrypted frames between a window or
instance of a host app (the **host**) and one or more phones, stores nothing,
and understands nothing about what it carries.

This document is the whole contract. Everything a relay implementation has to
do is here.

## The threat model

The relay is assumed to be able to **observe and drop traffic**. It cannot
read or forge frames, and it cannot replay them:

- every frame is sealed with AES-256-GCM under a key derived per connection;
- the additional data binds a frame to one room and one device;
- the counter in the IV must grow by exactly one, so a replayed or reordered
  frame fails.

What the relay *does* learn: the machine id, the room ids, the device ids,
and the timing and size of the traffic. Nothing else — every message of the app
travels inside the ciphertext.

Because the relay serves the phone's page, it is also trusted not to alter
the loader's JavaScript. That is the reason every user runs their own relay
and the project offers no shared one.

## Connections

| Endpoint | Path | Query |
|---|---|---|
| Host | `/ws/v1/host` | `machine` — the machine the host belongs to. Required by the Cloudflare target, and it binds the host on the Node target too. |
| Device | `/ws/v1/device` | `machine`, `device` |
| Pairing | `/ws/v1/pair` | `machine`, `pair` |

### The order of a host's messages

A host's **first** message must be `open`. Every machine-scoped operation it
sends — `devices`, `pairOpen`, `pairClose`, `close` — must name the machine
it is bound to, and is refused otherwise.

The host usually names its machine twice: in the `?machine=` query of the
upgrade, and in the `open` it sends. When the query carries one, the host is
**bound at the upgrade**, and its `open` must name that same machine — an
`open` for another one is dropped. When the query carries none, the `open`
does the binding. Either way the binding happens once, and it never changes.

### Who is connected

- **A host connection is one window or instance of the app.** A machine with
  three of them open has three host connections, each opening its own room.
  They share the machine's device list, because the devices are paired with
  the machine rather than with a window.
- **A device connection is one phone.** It carries frames for *several* rooms
  at once — the phone attaches to every window the machine has open.
- **A pairing session is one phone, pairing.** It is machine-scoped.

A host is bound to one machine — by its `?machine=` query, or by its first
`open` — and every machine-scoped operation it sends afterwards applies to
that machine alone. Room and pairing ids are only unique *within* a machine,
so without the binding one host's `close` would close every machine's room
with that id.

When a connection claims a name that is already taken — a device id or a
pairing id — the older connection is **revoked**: it is closed and
unregistered, so a superseded peer cannot keep sending frames.

The same holds for a **room**. A room id is created once per window or
instance and kept across its reconnects, so a newer host connection of the
same machine that opens a room an older connection holds is the window
coming back — after a network change the relay often still holds the old
connection, because the keep-alive has not noticed yet. The newer connection
takes the room over: the devices see the room go offline and come back (their
encrypted sessions were with the old connection, and they start new ones),
and the older connection is closed with `1000 replaced` once it holds no
room. Room ids must therefore be random per window; two windows that shared
one would take it from each other.

The host presents the relay token as `Authorization: Bearer <token>`. Devices
and pairing sessions do not: a device is admitted only when the machine has a
host online **and** that host has announced the device id, so a stranger
never exchanges a single frame with the relay.

### The greeting

As soon as a host is connected, the relay sends it `welcome` with its
**revision** — the additions to `v1` it has (see Versioning). It is the first
thing on the connection. A relay that sends no `welcome` predates it, which
is revision 0.

### How a phone is refused

A browser does not show a page the HTTP status of a refused WebSocket
upgrade: the page sees an abnormal closure (1006), exactly what a dropped
network looks like. A phone refused that way could not tell "this phone was
unpaired" from "the computer is off", and would retry for ever.

So a phone — a device or a pairing session — that may not connect is
**accepted and closed at once** with a close code, which a browser does
show. Nothing but the close is ever sent on such a connection, and it is
never registered with the routing table. The same codes close a phone that
is already connected when the same thing becomes true of it.

| Code | Reason | When | What the phone does |
|---|---|---|---|
| `4503` | `machine offline` | The machine has no window online, or no window connected right now has announced its devices. Also sent to every phone when the machine's last window goes away. | Tries again later. |
| `4403` | `not paired` | The machine is online and does not allow this device. Also sent to a connected device the moment the host drops it from the allow-list. | Asks the user to pair again. |
| `4404` | `unknown pairing channel` | The machine is online and has no such pairing channel — the code expired, was used, or the window that showed it went away. | Asks for a new pairing code. |

"Not announced yet" counts as offline on purpose: a window that has just
come back opens its room before it sends its device list, and a phone that
connects in between must not be told it was unpaired.

The device list is the **machine's**, not a window's: every window reads it
from the same secret store (VS Code's `SecretStorage` for Sqowe Wingman) and
announces the same list, so the relay keeps one, and the latest announcement
replaces it. When two windows' lists differ, one has not caught up with a
change yet, and the latest announcement is the newer truth. What belongs to
live connections is the **readiness**: the
machine admits phones only while at least one window that has announced on
its current connection is still connected. A reconnecting window has not
announced on its new connection, so if it was the only announcer, phones are
told the machine is offline until it does.

The host, a malformed request (a missing `machine`, `device` or `pair`) and
a request over the rate limit are refused at the HTTP level, before the
upgrade: the host is not a browser and its WebSocket client reads the
status, and a request over the limit must not cost an accepted connection.

The token is chosen by whoever deploys the relay. It lives in the host app's
secret store and is entered once — in Sqowe Wingman, VS Code's `SecretStorage`,
with **Wingman: Set Remote Relay Token**.

### The host's `machine` query parameter

The host app sends its machine id on the host path. The Cloudflare target
**needs** it, because there the Durable Object that owns a machine is chosen
by name — the upgrade cannot be routed without it.

The Node target does not need it — one process holds every machine — but it
**uses** it: a host that names its machine in the query is bound to that
machine at the upgrade, and its first `open` must name the same machine. The
binding therefore happens before a single frame is exchanged, and an `open`
for another machine is dropped rather than accepted.

## The envelope

Every frame is a JSON **text** frame. Text rather than binary, so that a
relay's own log stays readable and anyone auditing their relay can see
exactly what it does.

### Host → relay

| Op | Fields | Meaning |
|---|---|---|
| `open` | `machine`, `room` | This window is online as `room` of `machine`. |
| `close` | `room` | The window is going away. |
| `devices` | `machine`, `devices[]` | The device ids allowed for this machine. |
| `frame` | `room`, `device`, `ct` | A ciphertext for one device. |
| `pairOpen` | `machine`, `pairId` | A pairing channel is open. |
| `pairClose` | `pairId` | The pairing channel is closed. |
| `pairFrame` | `pairId`, `ct` | A ciphertext on a pairing channel. |

### Relay → host

| Op | Fields | Meaning |
|---|---|---|
| `welcome` | `rev` | The relay's revision; the first thing on a new host connection. |
| `frame` | `room`, `device`, `ct` | A ciphertext from a device. |
| `deviceJoined` | `room`, `device` | A device attached to a room. |
| `deviceLeft` | `room`, `device` | A device detached from a room. |
| `pairFrame` | `pairId`, `ct` | A ciphertext on a pairing channel. |

### Relay → device

| Op | Fields | Meaning |
|---|---|---|
| `rooms` | `rooms[]` | The machine's online rooms. |
| `frame` | `room`, `device`, `ct` | A ciphertext for this device. |

### Relay → pairing session

A pairing session is the phone, while it pairs.

| Op | Fields | Meaning |
|---|---|---|
| `pairFrame` | `pairId`, `ct` | The host's answer on the pairing channel — the device id and the device key. |

### Device → relay

| Op | Fields | Meaning |
|---|---|---|
| `frame` | `room`, `ct` | A ciphertext for the host. |

A device's frame does **not** name the device — the relay knows which
connection it is, and tags the frame with that id when it forwards to the
host. A device's connection carries room traffic only: a `pairFrame` on it is
dropped.

### Pairing session → relay

| Op | Fields | Meaning |
|---|---|---|
| `pairFrame` | `pairId`, `ct` | A ciphertext for the window that opened the channel. Its `pairId` must be the one the session was admitted for. |

## What a relay keeps, and for how long

The relay keeps a routing table in memory and nothing else — no transcript,
no device list, no logs of message contents.

The Cloudflare target has to survive being hibernated, so the table is split
in two:

- the machine's **shared** state — the devices it allows (and which
  windows, by host id, have announced them), the pairing channels it has
  announced and which window owns each — lives in the Durable Object's
  storage;
- each **socket's** attachment holds only what is about that socket: its
  role, its ids, and the rooms *that* window had opened. The machine's rooms
  are rebuilt from the windows' attachments.

The split is not a preference. A socket's attachment may hold at most
16 KiB, and the shared state can be larger than that; and putting the shared
state in every window's attachment would make two windows claim each other's
rooms after a hibernation.

## Limits

| Limit | Value | Why |
|---|---|---|
| Ciphertext per frame | 1 MiB | Comfortably inside a base64 payload; bounds what one peer can push through. |
| WebSocket message | ~1.34 MiB | The ciphertext travels as base64, so the message limit has to allow for that — otherwise a valid frame is refused before it is ever parsed. The same bound is checked *before* the message is decoded, on both targets. |
| Devices per machine | 64 | A phone has a handful of sessions, not hundreds. |
| Rooms per machine | 64 | One room per window or instance of the app. |
| Pairing channels per machine | 64 | A pairing code lives for five minutes and is used once. |
| Id length | 128 characters | Ids are random, not human-written. |
| Connections per IP | 20 per minute | Stops a stranger from opening rooms in bulk. The limit applies to **every** endpoint, not only the host's. |

A frame beyond the size cap is **refused**, not truncated: a truncated frame
is a corrupt frame, and the receiver could not tell the difference.

Behind a reverse proxy the socket's address is the proxy's, so the limit would
be one shared bucket for everybody behind it. A relay that is deployed behind
a proxy should therefore be told to trust `X-Forwarded-For` — and the proxy
must overwrite that header rather than appending to it, or a stranger could
forge its address.

## Keep-alive

The relay keeps a connection alive with **protocol** pings — never with
application messages. A peer that has vanished (a sleeping laptop, a dropped
network) would otherwise stay in the routing table until the TCP stack gives
up, which can take minutes, and the phone would show the room as online for
all of it.

- **Node** — the relay pings every connection on an interval and closes the
  ones that do not answer. The interval is `RELAY_PING_INTERVAL_MS`
  (30 seconds by default); `0` turns the keep-alive off.
- **Cloudflare Workers** — the runtime answers protocol pings itself, and
  does not even wake the hibernated object for them. The target needs no
  keep-alive code of its own.

A protocol ping is free on the Cloudflare free plan, while an application
message is a Durable Object request — so the keep-alive is never an
application message.

## HTTP

The relay is not a website, but it answers a few things over plain HTTP:

| Path | What |
|---|---|
| `/pair` | The phone's page — the loader. This is the URL the QR code points at. |
| `/` | The same page. |
| `/healthz` | `ok`, for a container health check (Node target). |
| `/version` | JSON: `{"relay": "<semver>", "loader": "<loader version>", "revision": <number>}` — what this relay is. Both targets answer it, and answer it before the loader's files. |
| `/<file>` | Any other file in the relay's `loader/` directory — the loader script, the manifest, the service worker, the icons. |

Everything else is a 404. A path that would escape `loader/` is refused, and
the loader copy command keeps nothing in that directory but the loader's own
files, its `VERSION` record and the repository's `README.md` — every file
there is a public URL. The loader's own record is therefore reachable at
`/VERSION`; `/version` is a path of the relay's own, matched exactly, and
the two do not collide.

`/version` says `loader: "unknown"` when the relay cannot read that record.
It is for whoever operates the relay — an app never reads it, and nothing in
the wire contract depends on it (see Versioning).

Every response on these paths carries
`Content-Security-Policy: frame-ancestors 'none'`: no other site may show the
phone's page inside a frame of its own. The page's own security policy is a
`<meta>` tag in `index.html`, and a `<meta>` tag cannot set that rule. The
browser enforces both policies, so the header adds the framing rule and
loosens nothing.

## Rules a relay must follow

1. **Store nothing.** No transcript, no device list, no logs of message
   contents. The routing table is in memory and gone when the process ends.
2. **Refuse an unknown device, and say why.** A device whose id the host
   has not announced never gets a frame through: it is accepted and closed
   at once with `4403`, or with `4503` while the machine is offline — see
   "How a phone is refused". A pairing session for a channel that is not
   open is closed the same way, with `4404`.
3. **Refuse a wrong token.** The host's token is checked before the upgrade.
   A new host connection is greeted with `welcome` before anything else.
4. **Keep the counter discipline.** The relay does not see counters — it
   cannot read the IV — but it must not reorder frames: forward them in the
   order they arrive.
5. **Report presence.** A device that attaches to a room is reported to the
   host as `deviceJoined`, and again as `deviceLeft` when it detaches.
6. **Take the rooms offline when the host goes.** The phones show the room
   as offline and come back when it returns.
7. **Bind each host to one machine.** A host's `?machine=` query binds it at
   the upgrade; without one, its first `open` binds it. Every machine-scoped
   operation it sends afterwards applies to that machine alone, and an `open`
   for another machine is dropped. Room and pairing ids are only unique
   *within* a machine, so without the binding one host's `close` would close
   every machine's room with that id.
8. **Give every room and pairing channel an owner.** A room belongs to the
   window that opened it, and a pairing channel to the window that announced
   it; their traffic goes to that window, and only that window may send on
   them — a host frame labelled with another window's room, or a pairing
   frame on another window's channel, is dropped. A newer connection of the
   same machine that opens a room takes it over (the window reconnecting);
   another window cannot take over or close an announced pairing channel.
9. **Refuse a message that is too big, before parsing it.** The bound is
   the same on both targets: the ciphertext cap plus the base64 it travels
   in plus the envelope around it.
10. **Revoke a device as soon as it is unpaired.** When a host drops a device
   from its allow-list, that device's connection is closed at once with
   `4403`, and its frames are refused from then on. A device that is not on
   the list cannot connect in the first place.
11. **Bind every frame to the channel it was admitted for.** A pairing
    socket admitted for one channel may not send frames labelled with
    another, and a device's connection may not carry pairing frames at all.

## Versioning

The envelope version lives in the path (`/ws/v1/…`). It changes only in
backward-compatible ways: new ops are added, existing ones keep their
meaning, and no field is ever repurposed.

This matters because **a self-hosted relay lags behind the host app** — it is
updated whenever its owner gets to it. The app declares the minimum it needs
and says so plainly when a relay is older ("update your relay"), rather than
failing obscurely.

The path alone cannot say that: a relay that is older but still speaks `v1`
would silently drop an op it does not know. So within `v1` the relay also has
a **revision**, which it sends in `welcome` as the first thing on a host
connection. A relay that sends no `welcome` is revision 0.

| Revision | What it added |
|---|---|
| 0 | The `v1` envelope. |
| 1 | `welcome`; a reconnecting window takes its room over; phones refused with close codes `4403` / `4404` / `4503`; host frames and pairing frames limited to the window's own rooms and channels; no pairing frames over a device connection. |

The phone's UI cannot lag: the host app delivers it through the encrypted
channel, so the phone always runs the UI of the installed app. The
loader the relay serves is the part that can be old, and it is versioned the
same way.

The relay also has a **version of its own** (`RELAY_VERSION` in
`src/core/version.ts`, kept in step with `package.json`), which it reports at
`/version`. That version is deliberately **not on the wire**: an app decides
what it may expect from the path and the revision, never from the relay's
number, so a relay that reports a version means only "this is which build is
running". What a raise of that version means is written down in
`ARCHITECTURE.md` §7.

## Where the envelope lives

The envelope is `remote-envelope.ts` in the **`@sqowe/remote-protocol`** package,
in `packages/remote-protocol` of this repository. The relay imports it through
`@sqowe/remote-protocol/envelope`, and a host app imports it from the package
too — so there is one copy, and a change to it reaches both sides at once.

Sqowe Wingman imports the package. A host app that still carries a copy of the
envelope's body has to change that copy together with the package until it
goes.
