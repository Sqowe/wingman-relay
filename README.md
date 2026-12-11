# wingman-relay

A self-hosted relay that lets a **Sqowe app's** session on your computer be
continued from a phone browser: read the transcript, send a prompt, stop the
agent, and answer the questions it asks. One relay serves every Sqowe app:
each app has its own machine id, and so its own paired phones and rooms.
Sqowe Wingman in VS Code is the first; Sqowe Pilot, the desktop app, is
designed to be the second.

The relay is a dumb pipe. It routes encrypted frames between the app on the
computer and one or more phones, stores nothing, and understands nothing
about what it carries.

```
  phone browser                relay (this)              the computer
  ┌────────────┐   wss    ┌────────────────┐   wss    ┌────────────┐
  │ loader +  │ ◄──────► │ routes frames  │ ◄──────► │ a Sqowe    │
  │ the UI    │ ciphertext│ stores nothing │ciphertext│ app        │
  └────────────┘          └────────────────┘          └────────────┘
```

## Why you run your own

Nobody else runs one for you, on purpose.

- The relay serves the phone's page, so it has to be one you trust.
- The app on the computer connects **outbound** to it — no port is opened on
  your computer.
- Everything is **end-to-end encrypted**. The relay sees ids, timing and
  sizes, and nothing else; it cannot read, forge or replay a frame.

Because you deploy it yourself, you can read exactly what it does: it is a
few hundred lines, and the whole contract is in
[docs/protocol.md](docs/protocol.md).

## Deploy it

The recommended target is **Cloudflare Workers** — free, no server to run,
no payment card:

```
npm install -g wrangler
wrangler login
cp src/cf/wrangler.toml.example wrangler.toml
npx wrangler secret put RELAY_TOKEN
npx wrangler deploy
```

Or a Docker container on your own server:

```
docker compose up -d
```

Either way, put it behind HTTPS — Web Push and WebCrypto both need a secure
context — and then point your app at it. In Sqowe Wingman that is **Wingman:
Set Remote Relay Token** and the `sqoweWingman.remote.relayUrl` setting.

The full guide, including the free-tier arithmetic and the troubleshooting
table, is in [docs/self-hosting.md](docs/self-hosting.md).

## The two targets, one core

| Target | Adapters | Notes |
|---|---|---|
| **Node** (`src/node/`) | `ws` | One process holds the whole routing table in memory. Docker image included. |
| **Cloudflare Workers** (`src/cf/`) | Workers WebSocket API, one Durable Object per machine | Uses the Hibernation API, so an idle connection costs nothing — which is what makes the free plan work. |

Both sit on the same routing core in `src/core/router.ts`, and the behaviour
suite in `test/suite.ts` runs against **both** — the Node server over a real
WebSocket, and the Durable Object's session in memory — and against the mock
relay host apps test with.

## Layout

```
src/core/     the routing core — no platform dependencies
src/node/     the Node target: an HTTP server, a WebSocket handshake, a token
src/cf/       the Cloudflare target: a Worker and a Durable Object per machine
packages/     `@sqowe/remote-protocol` — the envelope, the protocol, the host side, the mock relay;
              and `loader` — the phone page's source, built into loader/
test/         one behaviour suite, run against both targets and the mock relay
loader/       the phone page's built files, which the relay serves
docs/         the protocol contract and the self-hosting guide
```

## What the relay serves

| Path | What |
|---|---|
| `/ws/v1/host`, `/ws/v1/device`, `/ws/v1/pair` | The WebSocket endpoints. |
| `/pair` | The phone's page — the loader. This is the URL the QR code points at. |
| `/` | The same page. |
| `/healthz` | `ok`, for a container health check (Node target). |
| `/<file>` | The loader's other files — its script, the manifest, the service worker, the icons. |

Everything else is a 404: the relay is a pipe, not a website. Everything it
serves over plain HTTP carries `Content-Security-Policy: frame-ancestors
'none'`, so no other site can show the phone's page inside its own.

## The keep-alive

A connection whose peer has vanished — a sleeping laptop, a dropped network —
would otherwise stay in the routing table until the TCP stack gives up, and
the phone would show the room as online for all of it. So the relay pings
every connection on an interval and closes the ones that do not answer.

The ping is a **protocol** ping, never an application message: on the
Cloudflare free plan an application message is a Durable Object request, while
a protocol ping is free. The Workers target does not even need it — the
runtime answers pings itself, without waking the hibernated object.

## Development

```
npm install
npm test          # the behaviour suite, against both targets
npm run typecheck # the Node target and the Cloudflare target
npm run build
```

## Security notes

- The relay token is the only secret, and it lives in the app's own secret
  store — VS Code's `SecretStorage` for Sqowe Wingman — never in
  `settings.json`, never in the image.
- A device is refused unless the host has announced its id, so no
  ciphertext is ever exchanged with a stranger. A phone is refused with a
  close code a browser can read — "not paired", "machine offline", "unknown
  pairing channel" — so it can tell its user what to do.
- The relay stores nothing. There is no database, no log of message
  contents, and no state that survives a restart.
- The one thing the relay is trusted with is the loader's JavaScript, which
  it serves. That is the reason this project offers no shared relay.

## Licence

MIT — see [LICENSE](LICENSE).
