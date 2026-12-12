# Self-hosting the relay

The relay is the one piece of infrastructure Remote Control needs. You deploy
your own, on your own hardware or hosting, and point your Sqowe app at it.
One relay serves every Sqowe app.

Nobody else runs one for you, on purpose: the relay serves the phone's page,
so it has to be one you trust.

## What you need

- A machine that stays awake and reachable **over HTTPS**.
- A relay token: a long random string you choose and keep secret.

That is all. The relay holds no state, stores nothing, and needs no database.

## 1. Pick a target

### Cloudflare Workers (free, recommended)

No server to run, no payment card, one command to deploy. The free plan
covers a personal relay comfortably.

```
npm install -g wrangler
wrangler login
cd wingman-relay
cp src/cf/wrangler.toml.example wrangler.toml
npx wrangler secret put RELAY_TOKEN
npx wrangler deploy
```

Your relay is at `wss://<your-worker>.workers.dev`. The phone's page is at
`https://<your-worker>.workers.dev/pair`.
Three things to know about the free plan:

- **Durable Object requests.** 100 000 per day. Every twenty *incoming*
  WebSocket messages count as one request; outgoing messages and protocol
  pings are free. The host sends frames only while a phone is connected — at
  most about 20 per second per phone while output streams. That is roughly
  3 600 requests per hour of continuous output, so the daily allowance lasts
  about 27 hours of streaming. In practice a session is nothing like that.
  One thing counts against it that you do not control: anyone who knows the
  relay's address can send upgrade requests for made-up machine ids. Each is
  refused, but each wakes a Durable Object and is counted — and the relay's
  own per-address limit lives inside each machine's object, so it does not
  cover ids that belong to no machine.
- **Durable Object duration.** 13 000 GB-s per day. This is why the relay
  uses the **WebSocket Hibernation API**: an idle connection costs nothing,
  while an object that stays resident all day would use most of the
  allowance on its own.
- **Worker requests.** 100 000 per day. Each WebSocket connection counts as
  one; the messages on it do not. Each file of the phone's page counts too:
  the example configuration has the Worker handle every request
  (`run_worker_first = true`), so that the page goes out with the header
  that keeps other sites from showing it inside their own. Opening the page
  costs fewer than ten requests. Past the daily limit Cloudflare refuses the
  page with a 429 — and the connections as well, so the relay is out of
  service until the next day either way.

The protocol's rules follow from those limits: frames stay under 1 MiB, and
keep-alive uses WebSocket protocol pings, never application messages.

### Node in Docker (your own server)

Suits an own server, a small VM, a home server, or your own computer behind
a tunnel.

```
git clone <your-fork> wingman-relay
cd wingman-relay
docker compose up -d
```

Or without Docker:

```
npm install
npm run build
RELAY_TOKEN=... RELAY_PORT=8080 npm start
```

`docker-compose.yml` binds the relay to `127.0.0.1` on purpose — put a
TLS-terminating reverse proxy in front of it rather than publishing the port.

### Free tiers, checked 2026-11-19

Free hosting shrinks without notice, so treat these as a starting point
rather than a promise:

| Provider | Free offer | Note |
|---|---|---|
| Cloudflare Workers | 100 000 requests/day, no card | The best option by a distance. |
| Oracle Cloud Always Free | Small ARM VM | **Oracle reclaims instances whose CPU, network and memory stay under 20 % for 7 days** — and a relay is exactly that idle. Do not put a relay on it. |
| Google Cloud e2-micro | One small VM, 1 GB outbound/month | Fine, but the outbound cap is the limit that bites. |
| Fly.io, Railway | — | No free tier for new accounts. |
| Render, Vercel, Netlify | — | Sleep when idle (Render) or have no shared routing point (the serverless ones). A relay needs a single routing point. |

A tunnel whose address changes on every start does not work either: the
phone's push subscription and the installed web app are bound to the address.

## 2. Put it behind HTTPS

**This is not optional.** Web Push needs a secure context, and so does
`crypto.subtle` — the phone's end of the encrypted channel.

- **Cloudflare Workers**: HTTPS is automatic.
- **Your own server**: use Caddy, nginx, or a Cloudflare Tunnel in front of
  the relay.

A minimal Caddyfile:

```
relay.example.com {
    reverse_proxy 127.0.0.1:8080
    # The relay speaks WebSocket; Caddy forwards the upgrade itself.
}
```

The relay also serves the phone's page at `/pair` and answers `/healthz` for a
container health check. Everything it serves over plain HTTP carries
`Content-Security-Policy: frame-ancestors 'none'`, so no other site can show
the page inside its own; a reverse proxy should pass that header on.

### Behind a proxy, tell the relay who the client is

With a reverse proxy in front, the socket's address is the proxy's — so the
per-IP rate limit would be one shared bucket for everybody behind it. Set
`RELAY_TRUST_PROXY=true` (or `trustProxy` when starting the relay from
code) and the relay will believe `X-Forwarded-For` instead.

Only do that when the proxy is the **only** thing that can reach the relay,
and when the proxy **overwrites** the header rather than appending to it —
otherwise a stranger could forge its address and slip past the limit.

### The relay's settings

Everything the relay reads comes from the environment. There is no config
file and no admin UI.

| Variable | Meaning | Default |
|---|---|---|
| `RELAY_TOKEN` | The token the host app presents. **Required** — the relay refuses to start without it. | — |
| `RELAY_PORT` | The port to listen on. | `8080` |
| `RELAY_HOST` | The address to bind. | `0.0.0.0` |
| `RELAY_TRUST_PROXY` | Believe `X-Forwarded-For` for the rate limit. | `false` |
| `RELAY_PING_INTERVAL_MS` | How often to ping a connection, in milliseconds. `0` turns the keep-alive off. | `30000` |

The keep-alive is what closes a connection whose peer has gone away — a
sleeping laptop, a dropped network — instead of keeping it in the routing
table until the TCP stack gives up. The default suits almost every
deployment; only a proxy that closes idle connections sooner than 30 seconds
would need a shorter interval.

A value that is not a whole number of milliseconds falls back to the default
rather than being used — a mistyped variable must not turn the keep-alive
into a 1 ms ping storm.

## 3. Point your app at it

One relay serves every Sqowe app. Each app has its own machine id, so each
gets its own paired phones and its own rooms; they all point at the same
address with the same token.

**Sqowe Wingman** (VS Code) — built, not yet released:

1. **Wingman: Set Remote Relay Token** — paste your token. It is stored in
   VS Code's `SecretStorage`, not in `settings.json`.
2. Set `sqoweWingman.remote.relayUrl` to `https://relay.example.com`.
3. Turn on `sqoweWingman.remote.enabled`.
4. **Wingman: Start Remote Control**.

The status bar shows the relay item while it runs.

**Sqowe Pilot** (the desktop app): its Remote Control is designed, not built;
there is nothing to point at yet.

## 4. Pair a phone

In Sqowe Wingman, **Wingman: Pair a Phone** shows a QR code. On the phone,
open the relay's page and scan it.

On iOS there is one wrinkle: a Home Screen web app has storage separate
from Safari, so a key stored while the page was open in Safari is not visible
to the installed app. Pair **from inside the installed app**:

1. Open the relay's page in Safari.
2. Add to Home Screen.
3. Open the installed app.
4. Pair from inside it — by scanning the QR code with the camera, or by
   pasting the pairing link.

On Android, Chrome and the installed app share storage, so the system camera
works directly.

## 5. Check it works

The relay logs every refusal and every dropped frame to stdout. A healthy
relay logs nothing at all.

```bash
docker compose logs -f relay
```

If the phone cannot connect, the app's own output channel (in Sqowe Wingman:
**Wingman: Show Log**, or the "Sqowe Wingman" output panel) has the reason.

### Which relay is running?

Ask it. Both targets answer `/version` with the same JSON:

```bash
curl https://<your-address>/version
```

```json
{ "relay": "0.2.0", "loader": "3", "revision": 1 }
```

- **`relay`** — the relay's own version, in semver. It says which build is
  running; it is not what an app checks (the app checks the envelope path and
  the revision). A major raise means something broke for the peers, a minor
  one means something was added, a patch one that nothing in the contract
  changed.
- **`loader`** — the loader this relay serves, the same number `loader/VERSION`
  records. `"unknown"` means the relay cannot read that record.
- **`revision`** — what the wire speaks, the number the relay sends in
  `welcome`; `docs/protocol.md` lists what each revision added.

`/VERSION` (uppercase) is a different thing: it is the loader's own record
file, served like every other file of the loader directory.

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| The phone shows "update your relay" | The relay is older than the app needs. Check `curl https://<your-address>/version` — `loader` says which loader is served — and update the relay; the envelope version is in the path. |
| The phone connects but sees no transcript | The host is not online, or the phone attached to a different room. Check the room list on the phone. |
| The phone cannot be paired | The pairing request timed out (5 minutes), or the pairing secret was already used. Pair again. |
| Push notifications do not arrive | iOS: the page must be a Home Screen web app, and permission needs a tap. Android: the page must be open once to subscribe. |
| The relay refuses every connection | The token in the app and the relay do not match. |
| The log says `closed a connection that did not answer the keep-alive ping` | The peer behind it is gone — a sleeping laptop, a dropped network. The connection is closed on purpose; the client reconnects on its own. |
| `/pair` says "The phone page has not been built into this relay yet" | The `loader/` directory has lost `index.html`. Install the loader again — see "Building the loader" below. |

## Where the loader comes from

The relay serves the phone's page — the loader, the manifest, the service
worker and the icons — from its `loader/` directory, at `/pair`. Those files
are built from the source in `packages/loader` of this repository and
installed into `loader/` when the loader changes, which should be rare.

The repository carries the built loader, so a relay deployed from it serves
the phone's page as it is — there is nothing to build. `loader/VERSION` says
which loader it is and when it was installed.

### Building the loader

When the loader's source changes, build it and install it with one command:

```
npm run build:loader
```

It builds `packages/loader` and installs the result into `loader/`. A loader
built elsewhere is installed with `copy:loader` and `--from`; state its
version with `--version`:

```
npm run copy:loader -- --from ~/Downloads/remote-loader --version 2
```

The installation refuses an incomplete loader — a loader installed half-way would
break the phone's page, and the relay would say nothing about it — and it
writes `loader/VERSION`, which records what was installed and when. That is
the first thing to look at when the phone says "update your relay": the
notice means the loader served here is older than the app expects.

The running relay picks the new files up only once it is deployed again:
`npx wrangler deploy` on Cloudflare, `docker compose up -d --build` with
Docker. A relay started with `npm start` reads the files from disk, so it
serves the new loader at once.

The copy is rare on purpose: the phone's UI never lags behind, because the
app delivers it through the encrypted channel. The loader is the one part of
the system that can be old, and it is versioned so that an old loader is told
to update rather than failing.
