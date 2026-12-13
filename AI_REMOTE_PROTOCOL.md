# AI rules — Protocol Package (TypeScript)

Scope: `packages/remote-protocol/**`, the npm workspace package published as
`@sqowe/remote-protocol`. It holds the wire envelope the relay imports, the protocol both ends
speak, the host side a host app runs on the computer, and the test tools. See
[ARCHITECTURE.md](ARCHITECTURE.md) §3 for where it sits; this file is the coding contract. The
envelope's own rules (backward compatibility, strict parsing, the limits) live in
[AI_CORE.md](AI_CORE.md) and are not repeated here.

## Four entries, and what each may import

| Entry | Source | Runs in | May import |
| --- | --- | --- | --- |
| `.` | `src/*.ts` | browser and Node | its own modules (`./x.js`) and nothing else |
| `./host` | `src/host/` | Node | the protocol, Node's modules, `ws`, `web-push`, `qrcode` |
| `./testing` | `src/testing/` | Node, in an app's tests | the protocol, Node's modules, `ws` |
| `./envelope` | `src/remote-envelope.ts` | wherever the relay runs | nothing (it is one module of `.`) |

- **The main entry stays platform-free.** A phone UI that imports only `.` must bundle nothing
  else. It uses only what a browser and Node both have (WebCrypto, `TextEncoder`/`TextDecoder`,
  `URL`, timers), and the caller hands in the crypto and the socket. Two checks hold the line: the
  main entry is compiled without Node's types (`tsconfig.protocol.json`, `types: []`), so a Node
  global fails the build, and `src/entry-boundary.test.ts` fails on any import that is not a
  sibling module. Never weaken either to make a module compile. Move the module to `host/`
  instead.
- **Dependencies point one way:** `host/` and `testing/` import the protocol, never the other way
  round, and `index.ts` never re-exports `host/` or `testing/`.
- `ws`, `web-push` and `qrcode` are **optional peer dependencies**: an app that uses `./host`
  installs them, and the relay's own image (`npm ci --omit=dev`) does not get them. They are pinned
  in `devDependencies` for the package's tests. A new third-party import in `host/` adds a peer
  dependency here, and an import in the main entry is not allowed at all.
- **A published declaration takes no type from a peer dependency.** `web-push` and `qrcode` ship
  no types of their own, so a declaration that named one would need a type package the consumer
  has not installed. Declare the shape locally, as `remote-crypto` declares `CryptoKey` and
  `push-sender` declares `PushSendOptions`; the `@types` packages stay in `devDependencies`, for
  this package's own compilation.
- `web-push` and `jsqr` are CommonJS. Import the package's default export and read its functions
  from that object (`webPush.sendNotification`, `jsQRModule.default`). Node's ESM loader does not
  find their exports by name, even where the types say it does.

## The build

- `tsc -b tsconfig.json` builds two projects into one `dist/`: `tsconfig.protocol.json` (the main
  entry, without Node's types) and `tsconfig.node.json` (`host/` and `testing/`, with Node's types,
  referencing the first). `tsconfig.test.json` type-checks everything, tests included. Build info
  lives beside the package (`tsconfig.*.tsbuildinfo`), never in `dist/`: everything in `dist/` is
  published.
- `scripts/write-subpath-stubs.mjs` writes the `envelope/`, `host/` and `testing/` directories for
  consumers on the old `moduleResolution: node`. They are build output: never commit or edit them.
  A new subpath entry needs an `exports` entry, a stub, a `files` entry and an ignore line in
  `.gitignore` and `.dockerignore`.
- Every relative import ends in `.js` (NodeNext).

## The seams: what stays with the app

The host side serves whatever app runs it. The app's own parts come in as options and are never
written into the kit:

- **Push wording** (`PushWording`): the app's name, the two bodies, `lang`/`dir`, and the VAPID
  subject to fall back on. The kit decides when a notice goes out and its shape (topic, TTL,
  urgency, the cleaned room name, the link — `#machine=<id>&room=<id>` when the app gives the
  notifier its `machine`, `#room=<id>` otherwise).
- **Question cards** (`QuestionCardClassifier` on `DeviceSessionOptions.questionCards`): which of
  the app's host messages are cards that may wait for the greeting, and which withdraw them. With
  no classifier there are no cards. The session takes only a non-empty string as a question id.
- **How many questions wait** (`DeviceSessionOptions.waitingQuestions`, and
  `DeviceSession.questionsChanged()` when the number changes): the app counts, the session
  decides when the `waiting` message goes — after the greeting's answer, on change, and only to a
  loader that reads it (`REMOTE_LOADER_WAITING_VERSION`).
- **The app's name** (`DeviceSessionOptions.appName`) in the notices the phone is shown.
- **The names sent with the key** (`PairingOptions.appName`, `computerName`): what the phone shows
  for the pairing. The kit makes them fit to show (`toDisplayName`); it never guesses them.
- **The pairing card** (`PairingCard`, `PairingStatus`): reported to the app's `show` callback,
  which maps it to its own UI.
- **The secrets** (`DeviceSecrets`): any promise-like store. VS Code's `SecretStorage` satisfies
  it structurally.
- **The words of a phone's notifications section** (`PushView` of `remote-push-client`): the push
  client says what went wrong as a code (`PushMessage`) and why push is unavailable as a reason
  (`PushUnavailableReason`); the app's phone UI words them, in its language and with its name.

A new app-specific word, message type or setting key goes behind an option like these, never into
the kit as a literal. **Exceptions, kept on purpose:** the secret-key names
(`sqoweWingman.remote.*` in `device-store.ts` and `push-store.ts`) and the key-derivation labels
(`"wingman-session-v1"`, `"wingman-pair-v1"`). Renaming any of them breaks every existing pairing.
They are constants, not names a user sees.

## Moving code in from an app

- Move it, don't rewrite it. Code changes only at the seams. Comments change where they name the
  app's files or would mislead outside it. Section references (`§5.3`) into
  `docs/design/remote-control.md` of the Wingman repository stay as they are.
- Tests move with their module, and every moved test keeps its assertions. A test that needs the
  app (Wingman's `ViewHub`, the `vscode` mock) stays in the app. Compare the per-file test counts
  before and after the move.

## The mock relay

- `src/testing/mock-relay.ts` is held to the relay's behaviour suite: `test/relay.test.ts` runs
  `runRelaySuite('mock relay', …)` against it (see [AI_TESTS.md](AI_TESTS.md)). A change to the
  relay's routing rules is not done until the mock passes too. Never special-case the suite for
  the mock.

## Releasing

- The package is published **by hand, from this repository** — there is no CI. The scope `@sqowe`
  is the owner's user scope: npm grants a scope with the user account, so no organization is
  needed.
- The gates come first: `npm test` and `npm run typecheck` at the repository's root.
- Publish only a **committed** state: `cd packages/remote-protocol && npm publish`. The
  `prepublishOnly` script builds the package, so `dist/` and the three stub directories are the
  build of the sources being published; they are build output and are not in git.
- The package is **public**: `publishConfig.access` is `public`, so no flag has to be remembered.
  Publishing needs two-factor authentication on the account (or a granular access token that
  bypasses it).
- `npm pack --dry-run` in the package directory shows what goes into the tarball: `dist/`, the
  three stub directories, `src/` without its tests (the source maps point at it), `README.md`,
  `LICENSE` and `package.json`.
- A published version cannot be taken back after 72 hours, only deprecated. Every publish is a
  new version number in `package.json`; a number is never reused.
