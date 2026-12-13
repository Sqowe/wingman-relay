# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added — the phone's push notifications, in the package

The phone's half of push lived in Sqowe Wingman's phone UI alone, and Sqowe Pilot's phone UI needs
the same: ask the computer how push stands, subscribe the browser on a tap, renew the subscription
at start, turn it off only once the computer confirms, and keep one service worker registration per
computer. It now lives in the package's main entry, `remote-push-client`, for every app's phone UI.

- **Moved, not rewritten** (`docs/design/remote-kit.md`, K6): `PushController`,
  `browserPushPlatform` and the types around them came from `sqowe-wingman`'s
  `webview-ui/src/remote/push.ts` unchanged in their behaviour. The one seam is the words: the
  view says what went wrong as a code (`PushMessage`: `not-ready`, `on-not-sent`, `not-allowed`,
  `on-failed`, `off-not-sent`, `off-no-answer`, `off-failed`, `refused`) and why push is
  unavailable as a reason (`PushUnavailableReason`: `browser`, `computer`,
  `unsupported-service`), where it carried English sentences — one of them naming Wingman. The app
  words them.
- **The main entry stays as it was:** the module imports only its siblings, compiles with the
  entry's `DOM` types and without Node's, and only `browserPushPlatform` reaches for the browser —
  when it is called, never when the module is imported.
- Seventy-seven tests: Wingman's 74, moved with their assertions — the sentences turned into codes
  — and run in Node rather than jsdom; three more for the codes no test had checked. The package's
  suite is 720, was 643. The package's version is `0.1.3`; nothing of the relay changes.

## [0.2.0] — 2026-12-12

### Added — the relay has a version of its own, and says so at `/version`

Until now the relay had no version to speak of: `package.json` said `0.1.0` and nothing read it,
this changelog had never held a released section, and a running relay could not be told apart from
another one — on Cloudflare only the platform's own opaque version ids existed, none of them tied to
a build. The relay is the piece of the system that lags behind, so "which relay is this?" gets
asked from the outside, and it now has an answer.

- **`RELAY_VERSION`** (`src/core/version.ts`) — the relay's own semver. It lives in the
  platform-neutral core because both targets answer with the same words; a test keeps it in step
  with the repository's `package.json`, so there is one number to raise and no second place to
  forget.
- **`GET /version`** on both targets — `{"relay", "loader", "revision"}`: which relay this is,
  which loader it serves, and what the wire speaks. The loader's version is read out of the record
  `npm run copy:loader` writes — from the directory on Node, from the static assets on Cloudflare —
  and a record that is missing or cannot be read says `"unknown"` rather than something half
  understood. The Node target also prints its version when it starts.
- **The loader's own record stays where it was.** `/version` is matched exactly and answered before
  the loader's files, so `/VERSION` still serves that record; every response, this one included,
  forbids other sites to frame it.
- **What a raise means** is written down in `ARCHITECTURE.md` §7: major — a breaking change (the
  envelope's path, or behaviour the peers rely on); minor — a new revision or op, a newer loader, a
  new HTTP path; patch — a fix that changes no contract. The relay's version is independent of the
  version of `@sqowe/remote-protocol` and of the wire revision, and it is **not on the wire**: an app
  decides what it may expect from the path and the revision, never from the relay's number.
- The version is **`0.2.0`** — the new HTTP path makes this a minor raise under the policy it
  introduces. Deploying is unchanged: `npx wrangler deploy` on Cloudflare, `docker compose up -d
  --build` with Docker.
- Nineteen tests: `test/version.test.ts` is new — the number, the record it reads and the report it
  builds; the Node target answers `/version`, reports the loader out of the record, says
  `"unknown"` without one and still serves `/VERSION`; the Durable Object's core asks the assets for
  the record and survives a missing binding, a missing record and assets that fail; and the Worker in
  workerd answers `/version` from real assets. The relay's suite is 257 tests, was 238.

### Added — the computer tells the phone that it closed the session

A session the computer closed was not told to the phone: its connection to the relay stayed, its
next frame reached a host that had forgotten the key, and its requests were answered by nothing
until the connection dropped or the page was reloaded. Sqowe Pilot's design records it (its §12,
2026-12-11); `docs/design/remote-kit.md` §9 holds the decision and what was weighed.

- **`DeviceSession.close` sends a sealed `sessionClosed`** — the last frame of the session. The
  session is closed first, so that nothing can leave after the notice; the notice itself is
  sealed and sent on its own, not behind the send queue — a queue that is long, or stalled (a
  catch-up that did not leave in time), must not hold it back. It takes the next counter, so it
  never shares one with a frame that is still being sealed; when a frame was reserved and did not
  leave, the notice does not open, and the phone starts the session again by the rule it already
  has — a frame that does not open ends the session.
- **Only to a loader that reads it** (`REMOTE_LOADER_CLOSED_VERSION = 3`): a loader of version 1
  or 2 is sent nothing and behaves as it does today — it would hand a message it does not know to
  the app's UI. The phone's client reads it, does not pass it to the UI, and greets the room again
  after the room's wait.
- **Only when it can go**: the session has a key, the phone has greeted, and the frame can be
  sealed and sent. A close where the host cannot seal — a seal that fails — still leaves the
  phone waiting; a liveness check on the phone would cover it and is not built.
- **Loader 3** — `LOADER_VERSION` is 3, built and installed into `loader/`. Neither the relay nor
  `docs/protocol.md` changes.
- Twelve tests: `src/host/phone-session.test.ts` is new — the real client against the real
  session over the mock relay, where a session the computer closes is told to the phone, which
  greets the room again and is ready, and where a loader of version 2 is sent nothing and is not
  broken. The package's suite is 643, was 631. The package's version is `0.1.2`.

### Fixed — the phone does not retry a computer in a loop

The phone's retries against a computer that cannot serve it were bounded by nothing. Sqowe
Pilot's design records the symptom (its §12, 2026-12-11): a page paired with a host that has no
phone UI "is reconnected to in a loop".

- **The path that remark names never retried.** Checked with the real `DeviceClient` against the
  real `DeviceSession` over the mock relay: a host without a phone UI answers `versionNotice`
  (`update-extension`) and closes, and the phone fails the room and leaves it — one greeting, and
  no more.
- **A room whose session broke is greeted again after a wait that doubles** — from `roomRetryMs`
  (5 s) to the new `roomRetryCapMs` (60 s), with the jitter the connection's waits have. The
  waits start again from the first one when the room becomes ready. Before: a fixed 5 s, for
  ever. The wait is kept **per room in the client**, not on the session: a room that leaves the
  relay's list and comes back is a new session, and it waits out what is left of its wait
  instead of being greeted at once.
- **A connection that was listed rooms and dropped at once no longer restarts its wait from the
  beginning.** Being listed rooms says nothing about whether the connection lasts; only a session
  that becomes ready, or a connection that stayed up 30 s, does.
- **A room that failed is not greeted again the moment it comes back in the relay's list** — it
  shows why and waits, the wait doubling across sessions as well as within one, and the memory
  runs out after ten minutes. A window whose room opens and closes had the phone greet it as
  fast as it flapped; a host that refused it was greeted again at the first wait. **A greeting
  also reserves the room's next one**: a room that leaves the list and comes back while a
  greeting is still under way waits, instead of being greeted on every flap.
- Eight tests in `src/remote-device-client.test.ts`; the package's suite is 631, was 623. No
  change to the wire contract, and the loader's version stays 2. The package's version is
  `0.1.1`.

### Added — the Sqowe remote kit, stage K5: the first publish

`@sqowe/remote-protocol@0.1.0` is on npm, public:
<https://www.npmjs.com/package/@sqowe/remote-protocol>.

- The four entries — the protocol, the envelope, the host side and the test
  tools — install from the registry; a phone UI that imports the main entry
  bundles nothing else. Checked from a clean project: all four import in
  Node, and a consumer's `tsc` with `skipLibCheck` off passes under
  `NodeNext` and under the old `node` resolution.
- Published from a clean tree at `ac849de`, through npm's staged publishing:
  the registry holds the placeholder version `0.0.0-stage` beside `0.1.0`.

### Added — the Sqowe remote kit, stage K5, preparation: the package is ready to publish

`@sqowe/remote-protocol` can be published to npm as it is; the first publish is
the owner's step.

- **A README for the package** — what the four entries hold, what each needs,
  and a short example of each side — and the **LICENSE** text beside it: the
  licence was named in `package.json`, the file was not in the package.
- **`publishConfig.access: "public"`**: a scoped package is private by default,
  and the flag must not have to be remembered. **`repository`** points at the
  public mirror, with the package's directory.
- **`prepublishOnly` builds the package**, so `dist/` and the stub directories
  are the build of the sources being published.
- **`src/` is published, without its tests**: the source maps in `dist/` point
  at `../src`, and those files were not in the tarball. `npm pack --dry-run`:
  172 files, 308 kB.
- **`PushSendFunction` takes the package's own `PushSendOptions`** — the shape
  `web-push` takes, declared in the package, as `remote-crypto` declares
  `CryptoKey` — so a consumer's TypeScript reads the host entry without a
  type package. Checked with a consumer installed from the tarball: all four
  entries import in Node, and `tsc` with `skipLibCheck` off passes under both
  `NodeNext` and the old `node` resolution.
- **`AI_REMOTE_PROTOCOL.md` gains "Releasing"**: by hand, from a committed
  state, after the gates.

### Changed — the Sqowe remote kit, stage K4: the documents

The documents speak of a host app, not of one extension: the relay serves
every Sqowe app, and each app has its own machine id, its own paired phones
and its own rooms.

- **A host app everywhere.** `README.md`, `ARCHITECTURE.md`, `CLAUDE.md`,
  `docs/protocol.md` and `docs/self-hosting.md` say "a host app" and "a
  window or instance of the app" where they said "the extension" and "a VS
  Code window". Sqowe Wingman stays where the steps are its own — its
  commands, its settings, its `SecretStorage`.
- **Sqowe Pilot is named as the second app**, with what is true of it: its
  Remote Control is designed, not built. Sqowe Wingman's side is built but
  not released.
- **What was false is corrected.** `ARCHITECTURE.md` no longer says the
  extension keeps its own copy of the envelope — it imports the package;
  `AI_CORE.md` no longer shows an import of `./envelope.js`, which does not
  exist. The status paragraphs no longer say a manual test on a phone is
  still to be made: the owner has it working on an Android phone and an iPad.
  The test counts are 238 / 623 / 139.
- **Two strings in the code** named Wingman: the line the Node target prints
  at start, and the mock relay's answer to plain HTTP.
- **`CLAUDE.md` on the semantic index**: a clone of the repository has none;
  when an `.index/` directory is there, search it first.
- `package.json`'s description.

### Added — the Sqowe remote kit, stage K3, step 4: the relay serves loader 2

The phone's page the relay serves is loader 2, built here, and stage K3 is
complete.

- **`loader/` holds loader 2**, built from `packages/loader` and installed
  with `npm run build:loader`; `VERSION` says `loader 2`. The web app is
  Sqowe Remote, and its icon is the ring on the grey glow — opaque, because
  an iPhone fills the transparent parts of a Home Screen icon with black.
- **A test ties the record to the loader's own number**: the first line of
  `loader/VERSION` is `loader <LOADER_VERSION>`, and the six files the relay
  serves are there and not empty. The relay's suite has 238 tests, was 235.
- **`AI_LOADER.md`** — the coding rules of the loader package — with its
  entry in the two lists of rule files (`CLAUDE.md`, `ARCHITECTURE.md`).
- **The documents that still said the loader was copied in from the
  extension** are corrected: it is built here.
- **The design document records what stage K3 settled**: the shape of the
  `waiting` message, that a loader before version 2 ignores the names sent
  with a pairing, and the result of the device test.
- **The device test** (`docs/design/push-probe/`, committed with its result):
  on Android Chrome, opened from the Home Screen, three registrations of one
  worker on one origin keep three subscriptions with three different
  endpoints, each with its own key; removing one leaves the others. An
  iPhone or iPad Home Screen app has not been tried.

### Added — the Sqowe remote kit, stage K3, step 3: loader 2, Sqowe Remote

The phone's page keeps a pairing for every computer it is paired with, and is
called Sqowe Remote. It is built here; the relay serves it from step 4.

- **Several pairings.** One per computer, kept under its machine id as
  loader 1 kept its only one — so a phone paired today keeps its pairing.
  Pairing a computer again replaces its pairing and no other. A pairing keeps
  the app's and the computer's names when the host sends them; one made
  before loader 2 is shown as Sqowe Wingman. While another computer is
  paired — from the list, or from a pairing link — the computers paired
  already stay connected, and every way out of the pairing leads back to
  them.
- **A connection to every computer, one UI at a time.** The page opens the
  computer the address names, else the only one; with several and none
  named, it shows the list of the computers — with each one's state and the
  number of questions waiting in it (`waiting`). Another computer, or the
  list, is reached by starting the page again there. New addresses:
  `#machine=<id>`, `#machine=<id>&room=<id>`, `#machine=<id>&rooms`,
  `#machines`; loader 1's `#room=<id>` and `#rooms` keep working while the
  phone has one pairing.
- **On screen, per computer.** The page tells a computer it is on screen
  only while its UI — or the list — is shown, so that a question in another
  computer still reaches the phone as a push.
- **A service worker for every computer**, registered under its own scope
  (`/m/<machine>/`; an id that is not letters, digits, `-` and `_` is
  encoded, so that no scope can be read as the root) besides the page's own
  at the root, so that every computer's push subscription, made with its own
  key, has a registration of its own. Forgetting a computer removes its
  registration — only that one, never the root's that covers its path — and
  after any registration of it still under way.
- **The UIs are kept per computer** — the two each paired computer used
  last — so that one app's UIs do not push another's out. A UI kept by
  loader 1 counts as every computer's until one of them uses it again. The
  store's rules are tested on the IndexedDB store too, over `fake-indexeddb`
  (a new dev dependency of the loader package).
- **The interface for an app's UI is version 2** (`loader-api`): the
  computers (`machines()`, `onMachines()`), the way to another one or to the
  list (`openMachine()`), and this computer's own registration for push
  (`pushRegistration()`). `forget()` forgets the open computer only. The new
  members are optional in the type, so that a UI checks for them.
- **Sqowe Remote**: the web app's name, its title and its texts, which no
  longer name VS Code or Wingman; a new icon, made opaque (an iPhone fills a
  transparent Home Screen icon with black) and placed on white; the purple
  of the icon's ring as the page's colour.
- `LOADER_VERSION` is 2. The loader has 139 tests, the protocol package 623.

### Added — the Sqowe remote kit, stage K3, step 2: what loader 2 needs from the protocol

What a phone paired with several computers needs to hear from them. Every
addition is optional: an app that passes none of the new options behaves as
before, and a loader before version 2 is never sent anything it cannot read.

- **`waiting`** — a new inner message, host to phone: how many questions wait
  for an answer in the room (0 to 10 000). App-neutral, so that the loader
  can show a badge for a computer whose UI is not the one on screen. The
  phone's client keeps it on the room (`RoomInfo.waiting`) and does not pass
  it to the UI.
- **The host session sends it** when the app says how many there are
  (`DeviceSessionOptions.waitingQuestions`, then `questionsChanged()` on
  every change): right after the greeting's answer, after the cards that
  waited for it; on a change, only when the number is new; again when the
  conversation is replaced; and only to a loader of version 2 or later
  (`REMOTE_LOADER_WAITING_VERSION`), because an older one hands a message it
  does not know to the UI. Callers of a number still on its way share that
  send's outcome, and a send queued before a new connection or conversation
  changes nothing when it ends.
- **`pairAccepted` may carry `appName` and `computerName`**, under the rule
  of a device name, so that the phone can tell its pairings apart. The host
  sends them when the app gives them (`PairingOptions`), made fit to show by
  the new `toDisplayName`; the phone's pairing client hands them to `keep`.
  A loader before version 2 keeps only the fields it knows of this message,
  so they are safe to send to every phone.
- **Push links may name the machine** — `#machine=<id>&room=<id>` when the
  notifier is given its `machine`. A loader before version 2 reads only
  `room`, so this link too suits every phone.
- 34 new tests; the package has 622.

### Changed — the Sqowe remote kit, stage K3, step 1: the loader is built here

The phone's page — the loader, its service worker, the manifest and the
icons — moved in from the extension, so that the relay builds the page it
serves:

- **A new workspace package, `packages/loader`** (`@sqowe/remote-loader`,
  private, not published), with the loader's sources, its build and its
  tests, moved as they were: 7 test files and 68 tests, the same count in
  each file. Only what the move forces changed: import paths, the build
  configuration (Vite 8, which the workspace already had), a
  `// @vitest-environment jsdom` line in the two tests that need a page
  (Vitest 4 has no per-folder setting), and the type of one mock.
- **`npm run build:loader`** builds the loader and installs it into
  `loader/` through `npm run copy:loader`, whose default source is now
  `packages/loader/dist`; `--from` still installs a loader built elsewhere.
  `npm test` and `npm run typecheck` do not build the loader; they check it.
- The loader's page code is type-checked without Node's types, the service
  worker with a worker's, and the tests with Node's.
- `loader/` still serves the loader that was copied in from the extension
  (version 1): its static files are byte-for-byte the same as this build's.
- The relay's message for a missing page, and the documents that said the
  loader is copied in from the extension, now point to `npm run build:loader`.

### Added — the Sqowe remote kit, stage K2

The host side — what a host app on the computer needs, whatever the app is —
moved in from the extension, as `@sqowe/remote-protocol/host`:

- **The modules:** the relay connection (`relay-client`, `remote-session`, and
  `relay-url` — the three URL helpers of the extension's `settings.ts`), the
  per-phone session (`device-session`), the device list and its lock
  (`device-store`, `store-lock`), the machine id, pairing (`pairing`, `qr`),
  the UI bundle (`ui-bundle`) and Web Push (`push-store`, `push-subscription`,
  `push-sender`, `push-policy`, `push-notifier`). They are moved, not rewritten,
  with the tests they came with: 16 files and 315 tests, 19 of them the URL
  tests of the extension's `settings.test.ts`. 5 new tests cover the seams.
- **The app's parts come in as options**, where the extension had them written
  in: the words of a push notice and the VAPID subject to fall back on
  (`PushWording`), which host messages are question cards
  (`QuestionCardClassifier`), the app's name in the phone's notices
  (`appName`), and the pairing card as the kit's own type (`PairingCard`)
  instead of the extension's webview message. The secrets interface takes any
  promise-like store; VS Code's `SecretStorage` still fits it. The VS Code
  context key stays with the extension. The secret-key names and the
  key-derivation labels are kept: renaming them would break every pairing.
- **`ws`, `web-push` and `qrcode` are optional peer dependencies**, needed only
  by `./host` and `./testing`. The main entry imports none of them. It is
  compiled without Node's types, and a new test (3 cases) fails on any import
  that is not one of its own modules.
- **`@sqowe/remote-protocol/testing` exports `testPhoneSockets`**, so an app's
  tests can play the phone with its real code.
- **The mock relay is held to the relay's behaviour suite.**
  `test/relay.test.ts` runs the suite against it as against both targets: 27
  more tests, 235 in the relay's suite. The package has 586.
- The package builds as two TypeScript projects, the main entry without Node's
  types and the host side and test tools with them. Its build info lives beside
  the package, outside the published `dist/`.
- New: `AI_REMOTE_PROTOCOL.md`, the package's coding rules.
- **`loader-api`'s own tests** (2), which stage K1 left in the extension's
  webview, moved in beside their module. The package has 588.

### Changed — the Sqowe remote kit, stage K1

The envelope and the protocol now live in a workspace package, so that a
second app can use the relay without a third hand-kept copy:

- **The envelope moved.** `src/core/envelope.ts` is now
  `packages/remote-protocol/src/remote-envelope.ts`, in the package
  `@sqowe/remote-protocol`; the relay imports it through
  `@sqowe/remote-protocol/envelope`, and nothing else from that package.
- **There is no copy to keep in step any more**, so `npm run check:envelope`,
  its script and its 16 tests are gone. The relay's own suite is 208 tests.
- **The protocol moved in with it** — frame encryption, the inner messages, the
  handshake, pairing, messages in parts, the UI container, the phone's device
  and pairing clients, the pairing link, `json-size` and `loader-api` — with
  the tests they came with: 263 in the package, 53 of them the mock relay's.
- **The mock relay moved too** (`@sqowe/remote-protocol/testing`): two of the
  protocol's test files run against it.
- `npm test`, `npm run typecheck` and `npm run build` build the packages first;
  `npm test` then runs the relay's suite and each package's own.
- The Docker image builds the package and ships its `dist`.

### Changed — revision 1 of the `v1` contract

From an audit of the relay against the extension's design, before anything
was published:

- **A window that reconnected lost its room.** After a network change the
  extension connects again at once with the same room id, while the relay
  still holds the old connection (the keep-alive notices only after up to two
  intervals). The new connection's `open` was dropped as "a room another
  window already owns", the phone's frames went to the dead connection, and
  when that connection was finally closed the room disappeared — with the
  window still believing it was online. A newer connection of the same
  machine now takes the room over: the phones see the room go offline and
  come back, and the old connection is closed once it holds no room.
- **A phone could not tell why it was refused.** A browser does not show a
  page the HTTP status of a refused WebSocket upgrade, so "unpaired" looked
  exactly like "the computer is off" and the phone would retry for ever. A
  phone is now accepted and closed at once with a close code it can read:
  `4503` machine offline (also while no connected window has announced its
  devices on its current connection — a reconnecting window that was the
  only announcer does not inherit the readiness of the connection it
  replaced), `4403` not paired,
  `4404` unknown pairing channel (also a channel restored from storage whose
  window did not come back). The same codes close a connected phone when the
  same thing becomes true of it.
- **The relay greets a host with its revision** (`welcome`, revision 1), so
  the extension can tell an older relay apart — the path alone cannot, since
  an older `v1` relay silently drops an op it does not know.
- **A window could write into another window's room**, and send on another
  window's pairing channel; the extension's test relay already refused both,
  so the real relay was the weaker of the two. Both are dropped now.
- **A device's connection could carry pairing frames** to any open pairing
  channel of its machine. Pairing has its own connection, admitted for one
  channel; `RELAY_DEVICE_OPS` is `frame` only, and the new `RELAY_PAIR_OPS`
  lists what a pairing session sends.
- The free-plan arithmetic in the self-hosting guide counted every WebSocket
  message as a request; it is every twenty *incoming* ones, and outgoing
  messages are free. The guide also notes that refused requests for made-up
  machine ids still count.
- The copy of the extension's design document under `docs/design/` is gone:
  it was a third description of the contract, and it would have published a
  private document. `docs/protocol.md` is the one full description now.

### Added

- The relay: a self-hosted dumb pipe that routes encrypted frames between a
  Sqowe Wingman session and one or more phones.
- Two deployment targets over one routing core:
  - **Node** — a single process with the routing table in memory, shipped as
    a Docker image.
  - **Cloudflare Workers** — a Worker and one Durable Object per machine,
    using the WebSocket Hibernation API so an idle connection costs nothing.
- A host token, checked before the WebSocket upgrade, so a stranger cannot
  open a room.
- A device allow-list: a device whose id the host has not announced is
  refused at the HTTP level, before any ciphertext is exchanged.
- A 1 MiB frame cap, a per-IP rate limit, and presence reporting
  (`deviceJoined` / `deviceLeft`).
- One behaviour suite, run against both targets.
- A **keep-alive** on the Node target: the relay pings every connection on an
  interval and closes the ones that do not answer. A peer that has vanished —
  a sleeping laptop, a dropped network — otherwise stays in the routing table
  until the TCP stack gives up, and the phone shows the room as online for
  all of it. The ping is a **protocol** ping, never an application message:
  on the Cloudflare free plan an application message is a Durable Object
  request, while a protocol ping is free. The Workers target needs none of
  it — the runtime answers pings itself, without waking the hibernated object.
  The interval is `RELAY_PING_INTERVAL_MS` (30 seconds by default); `0` turns
  the keep-alive off.
- `docs/protocol.md` — the whole contract with the extension — and
  `docs/self-hosting.md` — how to deploy it, with the free-tier arithmetic
  and the date it was checked.
- An **envelope check**: `npm run check:envelope` compares this repository's
  `src/core/envelope.ts` with the extension's copy of it and fails when
  their bodies drift apart. The two cannot import each other — the
  extension is published to the Marketplace, the relay is cloned from source
  by whoever deploys it — so the contract is kept in step by hand, and this
  is the guard on that. The other copy is looked for at
  `../sqowe-wingman/src/shared/remote-envelope.ts`; `--path` and `--url`
  point it elsewhere.
- The relay's `src/core/envelope.ts` is now the **source** of the contract
  and the extension's file is the copy — the two headers used to claim the
  opposite of each other.
- A **loader copy command**: `npm run copy:loader` installs the phone's page
  — the loader, the manifest, the service worker and the icons — from the
  Sqowe Wingman repository into `loader/`. It refuses an incomplete loader,
  copies exactly the loader's files, removes the files of an older loader,
  and writes `loader/VERSION`: what was installed and when. That is the
  first thing to look at when the phone says "update your relay".
  The installation is **staged and swapped into place**, so a failure
  anywhere leaves the relay serving the loader it served before — never
  half of one loader and half of another. One installation runs at a time
  (the lock is a directory, and creating one is atomic), and an
  installation that was cut short is recovered by the next run — before it
  looks at anything else. The lock itself is never taken over
  automatically: that would leave the path free for a second installer,
  and the operator is told how to remove it instead.
- **The phone's page itself.** `loader/` now holds the built loader from the
  Sqowe Wingman repository — version 1, recorded in `loader/VERSION` — in
  place of the placeholder that said it was not built. A relay deployed from
  the repository serves the page as it is.
- **The relay forbids framing.** Everything both targets serve over plain
  HTTP carries `Content-Security-Policy: frame-ancestors 'none'`, so another
  site cannot show the phone's page inside its own. The page's own policy is
  a `<meta>` tag, which cannot carry that rule. On Cloudflare the Worker now
  runs before the assets (`run_worker_first = true` in
  `wrangler.toml.example`): without it, a file that exists is served without
  the Worker running, and the header would never reach the page at `/`.

### Fixed

- **The pairing link did not open on Cloudflare.** The QR code points at
  `/pair`; the static assets have no file of that name, and the Worker passed
  the request on unchanged, so the phone got a 404. The Worker now asks the
  assets for `/`, where they serve `index.html` — not for `/index.html`,
  which they answer with a redirect.
- **The Node target said the phone page was not built for any missing
  file** — a browser's own request for `/favicon.ico`, say. It says so now
  only when the loader's `index.html` is missing; any other missing file is a
  plain `not found`.
- **A test claimed a unit test covered the asset forwarding, and none did.**
  `serveStatic` has unit tests now, and the workerd test serves real assets,
  routed the way the deployed relay routes them.
- **The relay's list of the ops a host may send was missing `pairFrame`.**
  The host does send it — a pairing frame on its way to the phone — and the
  router forwards it; only the list, the contract's own summary of what may
  be sent, was stale. The two copies of the envelope had drifted apart, and
  the envelope check is what showed it. The op lists are pinned by a test
  now, so an op added to the parser but not to a list fails the suite.
- **The contract did not say what the relay sends to a pairing session.**
  The host's answer on the pairing channel — the device id and the device
  key — travels back to the phone as a `pairFrame`, and no list said so.
  `RELAY_TO_PAIR_OPS` says it now, and the protocol document has the row.

- **The Node target bound a host to a machine the contract said it ignored.**
  The host's `?machine=` query binds the host at the upgrade, so its first
  `open` must name that machine — but `docs/protocol.md` said the Node target
  ignores the query. The behaviour is kept: it is the stricter of the two,
  and the extension always sends the query. The contract, the code comments
  and the rules now say what the code does, and the path is covered by a test
  on both the core and the Node target.
  *The design document in the extension repository says the same thing the
  contract did — it should be corrected in the same round, there.*

Found by the automated review, before anything was published:

- **The Cloudflare Worker dispatched to a Durable Object that does not
  exist.** The Worker's third `fetch` argument is an `ExecutionContext`, not
  a `DurableObjectState`, so `ctx.get()` and `ctx.idFromName()` were not the
  namespace accessors at all — every `/ws/v1` request failed. The namespace
  comes from the `MACHINE_ROOM` environment binding now.
- **The Durable Object created a new socket wrapper for every callback.** The
  session keys its peers by the socket object, so a fresh wrapper per
  callback made every peer unrecognisable and every message was dropped. The
  raw socket is now the key.
- **The Durable Object used its own id as the machine id.** An object created
  with `idFromName(machine)` exposes a *generated* id, so admission consulted
  one id and persistence another, and every device was refused. The
  canonical machine id — the one from the request and from the attachments —
  is used throughout now.
- **The Durable Object admitted connections before restoring its state.** An
  object that had been hibernated woke with an empty table, so a legitimate
  device reconnecting to it was refused. It restores from the sockets'
  attachments first now.
- **One host could touch another machine's rooms.** Room and pairing ids are
  only unique within a machine, and `close` and `pairClose` went through
  every machine. A host is bound to one machine now, and every machine-scoped
  operation it sends applies to that machine alone.
- **The Node relay served nothing over HTTP**, so the `/pair` URL the startup
  message points at did not exist. It serves the phone's page and a health
  check now.
- **The Docker build failed**: the image copied a `loader/` directory that
  the build context did not contain.
- **The rate limit only covered the host's endpoint**, and the Cloudflare
  target never applied it at all. Every endpoint is limited now, and the
  entries expire.
- **The frame limit was applied to the wrong thing.** The protocol caps the
  *ciphertext* at 1 MiB, but the socket capped the whole *message* at 1 MiB —
  and the ciphertext travels as base64, so a valid frame was refused before
  it was ever parsed. The socket's limit is now the ciphertext's, plus the
  base64 and the envelope around it.
- **The example Wrangler configuration declared a non-SQLite Durable
  Object**, which the free plan does not allow.
- **The Durable Object upgraded a WebSocket the way no runtime does.**
  `ctx.acceptWebSocket()` takes the *server* half of a `WebSocketPair` and
  returns nothing; the adapter destructured a `{response, socket}` object
  that never existed, so an authorised upgrade could not have worked. The
  upgrade now creates the pair, hands the server half to the object, and
  answers with the client half.
- **The Cloudflare Worker never served the phone page.** The assets binding
  was declared in the example configuration but never used; every request
  that was not a WebSocket got a hard-coded 404.
- **A pairing session outlived the host that opened it.** When a host went
  away, the device connections were closed but the pairing sockets were left
  open and registered — and a pairing socket admitted by the old host could
  send frames to the next host without a new `pairOpen`.
- **A new connection silently replaced an old one.** A second connection with
  a device id or pairing id that was already taken overwrote the entry
  while the older peer stayed registered and authorised.
- **A closed room stayed in every device's membership**, so a device that
  was already in it was never reported as joining it again when it reopened.
- **The room and pairing limits were never enforced**, so a host could open
  more rooms than the protocol allowed — and the relay then emitted an
  envelope its own parser rejected.
- **The Cloudflare target read rate-limit settings it never used**, and the
  Worker dispatched every `/ws/v1/` request — including plain HTTP ones —
  to a Durable Object.
- **The restore order made the room report wrong.** A device restored before
  its host was told the machine had no rooms, and was never told otherwise.
  The restore is two phases now, hosts first.
- **The engine floor did not match the toolchain**: Vite 8 needs Node 20.19+
  or 22.12+, and `--experimental-strip-types` needs 22.6+.

### Added

- A **Workers-runtime integration test**: the real Worker runs in `workerd`
  (through Miniflare), with a real Durable Object, a real `WebSocketPair`
  upgrade and real messages — which is what caught the upgrade adapter
  above.
- Tests for the paths the review asked for: a peer that is replaced, the
  pairing sessions that go with the host, a room that closes and opens
  again, the restore order, a device that leaves while the object is
  asleep, and the protocol limits.

### Fixed

The second round of review, before anything was published:

- **Frames went to the wrong window.** The traffic of a room went to
  whichever host happened to be first in a list, so with two windows open a
  device's frame for one room was delivered to the other. Every room and
  pairing channel now has an owner, and its traffic goes to that owner.
- **A device stayed connected after it was unpaired.** A host could drop a
  device from its allow-list and the device kept sending and receiving
  frames until it happened to disconnect. It is revoked at once now, and its
  frames are refused from then on.
- **The machine's state did not fit in a socket's attachment.** A Durable
  Object's attachment may hold at most 16 KiB, and the allow-list, the
  pairing channels and the rooms together are larger than that — so the
  state was silently not written, and a hibernation restored a stale
  version of it. The machine's shared state lives in the Durable Object's
  storage now, and each attachment holds only its own socket's data.
- **Every window's attachment claimed every room.** With two windows open, a
  hibernation made each of them own all the rooms, and disconnecting one took
  the other's rooms offline. A window's attachment now holds the rooms *it*
  opened.
- **The example's development commands did not work.** `engines.node` did not
  match the toolchain (Vite 8 needs Node 20.19+ or 22.12+), `npm run dev`
  relied on a flag that cannot run this source tree, and `esbuild` — which
  the integration test imports — was not declared at all.
- **The Cloudflare typecheck checked nothing.** The config inherited
  `exclude: ["src/cf"]` from the base one, so the Worker, the Durable
  Object and the session adapter were never compiled against the Workers
  types.
- **A pairing socket could send frames for another channel.** The admitted
  pair id was checked, but the id on the frame was not, so a socket admitted
  for one channel could have the relay forward a spoofed id.
- **The frame cap was checked on the wrong number.** The protocol caps the
  *ciphertext* at 1 MiB, but the check was on the base64 length — which is a
  third larger, so a string at the encoded limit could decode to more than
  the protocol allows.

### Fixed

The third round of review, before anything was published:

- **The storage write was never awaited.** The persistence chain resolved
  before the write finished, so a caller could believe the routing state was
  on disk when it was not — and two writes could complete out of order. The
  write is awaited now, and a failure is reported to the caller.
- **The stored state outlived the machine.** When the last window of a
  machine went away, the allow-list and the pairing channels stayed in the
  Durable Object's storage, and a hibernation restored them. They are
  deleted with the machine now.
- **Restored host ids could collide.** The ids came from a counter that
  restarts after a hibernation, so a restored host and a new host could both
  be `host-1` — and the pairing traffic went to the wrong window. The ids
  carry a random part now.
- **Every frame wrote the whole state.** An encrypted frame that changed
  nothing still wrote the machine state and every socket's attachment, which
  on the free plan is a Durable Object storage write per frame. Only a real
  change of state is written now.
- **The Cloudflare target had no message-size limit before parsing.** The
  Node target refuses an oversized frame at the socket; the Cloudflare one
  decoded and parsed it first. The bound now lives in the shared code and
  is checked before the message is touched.
- **A second window could take over or close another window's pairing
  channel.** The channel's ownership is enforced now, like a room's.
