# The relay protocol

The relay is a dumb pipe. It routes encrypted frames between a VS Code window
(the **host**) and one or more phones, stores nothing, and understands nothing
about what it carries.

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
and the timing and size of the traffic. Nothing else — every Wingman message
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

- **A host connection is one VS Code window.** A machine with three windows
  open has three host connections, each opening its own room. They share the
  machine's device list, because the devices are paired with the machine
  rather than with a window.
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

The host presents the relay token as `Authorization: Bearer <token>`. Devices
and pairing sessions do not: a device is accepted only when the machine has a
host online **and** that host has announced the device id, so a stranger
cannot open a connection at all.

The token is chosen by whoever deploys the relay. It lives in the extension's
`SecretStorage` and is entered once, with **Wingman: Set Remote Relay
Token**.

### The host's `machine` query parameter

The extension sends its machine id on the host path. The Cloudflare target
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
| `pairFrame` | `pairId`, `ct` | A ciphertext on a pairing channel. |

A device's frame does **not** name the device — the relay knows which
connection it is, and tags the frame with that id when it forwards to the
host.

## What a relay keeps, and for how long

The relay keeps a routing table in memory and nothing else — no transcript,
no device list, no logs of message contents.

The Cloudflare target has to survive being hibernated, so the table is split
in two:

- the machine's **shared** state — its rooms, the devices it allows, the
  pairing channels it has announced — lives in the Durable Object's storage;
- each **socket's** attachment holds only what is about that socket: its
  role, its ids, and the rooms *that* window had opened.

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
| Rooms per machine | 64 | One room per VS Code window. |
| Pairing channels per machine | 64 | A pairing lasts a minute. |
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

The relay is not a website, but it answers three things over plain HTTP:

| Path | What |
|---|---|
| `/pair` | The phone's page — the loader. This is the URL the QR code points at. |
| `/` | The same page. |
| `/healthz` | `ok`, for a container health check. |

Everything else is a 404. The files come from the relay's `loader/` directory,
and a path that would escape it is refused.

## Rules a relay must follow

1. **Store nothing.** No transcript, no device list, no logs of message
   contents. The routing table is in memory and gone when the process ends.
2. **Refuse an unknown device.** A device whose id the host has not
   announced is refused at the HTTP level, before the WebSocket handshake.
3. **Refuse a wrong token.** The host's token is checked before the upgrade.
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
   it; their traffic goes to that window. A second window cannot open a room
   that is already open.
9. **Refuse a message that is too big, before parsing it.** The bound is
   the same on both targets: the ciphertext cap plus the base64 it travels
   in plus the envelope around it.
10. **Revoke a device as soon as it is unpaired.** When a host drops a device
   from its allow-list, that device's connection is closed at once, and its
   frames are refused from then on. A device that is not on the list cannot
   connect in the first place.
11. **Bind every frame to the channel it was admitted for.** A pairing
    socket admitted for one channel may not send frames labelled with
    another.

## Versioning

The envelope version lives in the path (`/ws/v1/…`). It changes only in
backward-compatible ways: new ops are added, existing ones keep their
meaning, and no field is ever repurposed.

This matters because **a self-hosted relay lags behind the Marketplace
extension** — it is updated whenever its owner gets to it. The extension
declares the minimum envelope version it needs and says so plainly when a
relay is older ("update your relay"), rather than failing obscurely.

The phone's UI cannot lag: the extension delivers it through the encrypted
channel, so the phone always runs the UI of the installed extension. The
loader the relay serves is the part that can be old, and it is versioned the
same way.

## Keeping this in step with the extension

The extension's own copy of the envelope is
`src/shared/remote-envelope.ts` in the **Sqowe Wingman** repository. The two
repositories cannot import each other — the extension is published to the
Marketplace, the relay is cloned from source by whoever deploys it — so the
contract is maintained by hand on both sides.

When the envelope changes, change it in both places in the same commit.
