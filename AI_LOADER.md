# AI rules — Loader Package (TypeScript)

Scope: `packages/loader/**`, the private npm workspace package `@sqowe/remote-loader`, and the
built `loader/` directory the relay serves. It holds the phone's page — the loader, its service
worker, the web app manifest, the icons and the QR scanner. See [ARCHITECTURE.md](ARCHITECTURE.md)
§3 and §4 for where it sits; this file is the coding contract. The protocol it speaks belongs to
`@sqowe/remote-protocol` and its rules live in [AI_REMOTE_PROTOCOL.md](AI_REMOTE_PROTOCOL.md); the
command that installs the built page into `loader/` is `scripts/copy-loader.ts` at the repository's
root, and its tests are `test/copy-loader.test.ts`.

## What the loader is

- **A pipe for the host's messages.** The loader holds the key, the connection and the sessions; an
  app's UI shows the rooms and the conversation. The loader passes an app's messages on as they
  arrive and never reads them — the two inner messages it reads are `waiting`, which is app-neutral
  for the badge of a computer whose UI is not on screen, and `sessionClosed`, which is the host
  ending a session. The allow-list over an app's messages is the app's.
- **Small, and updated with the relay.** Every user's relay serves this page, and a relay is
  updated whenever its owner gets to it, so the loader does only what has to happen before a UI can
  run: pairing, the connections, and running the UI the host sends.
- **Neutral in its words.** The web app is **Sqowe Remote** (`APP_NAME` in `view.ts`); the page's
  texts name no app and no VS Code. An app's name and the computer's name come from the pairing.

## What it may import

- **`@sqowe/remote-protocol`, root entry only.** Never `/host` or `/testing`: those are Node's.
  `tsconfig.json` has `types: []` and the browser's libs, so a Node global fails the type-check
  instead of failing on a phone. Never add a Node type or a Node module to the page's code.
- **`jsqr`**, for the scanner (it is CommonJS: import its default export).
- **Nothing else.** Node's modules are for the tests and the two Vite configurations
  (`tsconfig.test.json`).
- The **service worker** (`sw/`) is type-checked apart (`tsconfig.sw.json`, the `WebWorker` lib):
  its global scope is not a page's. It imports only `src/push-notice.ts`, which is where what a
  push says and where a tap may lead is decided — and tested.

## The build, and the page the relay serves

- **Two Vite builds write `dist/`.** `vite.config.loader.ts` builds `loader.js` (an IIFE library,
  target `es2020` / `safari16`) and copies `src/static`; a plugin writes `version.txt` from
  `LOADER_VERSION`. `vite.config.sw.ts` then adds `sw.js` without emptying the directory.
  `scripts/check-loader-build.mjs` ends the build and fails it when one of the six files the relay
  takes is missing or empty, when `version.txt` is not a whole number, or when anything else was
  emitted — a stray chunk would be a file the install leaves behind.
- **`npm run build:loader`** (repository root) builds the packages, builds the loader and installs
  it into `loader/`. The tests and the type checks do **not** build or install it.
- **`loader/` is never edited by hand.** It holds exactly the six built files, plus this
  repository's `README.md` and the `VERSION` record the install writes. The relay serves every
  file in that directory, so a stray file there is a URL on the relay's public interface.
  `test/installed-loader.test.ts` ties the record to `LOADER_VERSION` and checks the files are
  there.
- **The page's security policy is in `src/static/index.html`** (`<meta http-equiv="Content-Security-Policy">`):
  scripts and styles from the relay and from `blob:` URLs, nothing inline. `frame-ancestors` cannot
  be set in a `<meta>` tag; the loader refuses to run inside another page instead (`main.ts`), and
  the relay adds the header that forbids framing. `static.test.ts` holds the policy.

## The version

- **`LOADER_VERSION`** (`src/version.ts`) is the number the page sends in `hello`; the host
  compares it with what it needs (`REMOTE_LOADER_MIN_VERSION`, `REMOTE_LOADER_WAITING_VERSION`,
  `REMOTE_LOADER_CLOSED_VERSION` of the host side). Raise it when the loader changes in a way a
  host has to know about — a message it reads, a field it sends — and not for a change no host
  can tell. Raising it and installing the build are one step: the record and the served page
  change together.
- **The interface for a UI** (`loader-api` in the protocol package) is versioned apart and only
  ever grows: what a version adds is optional in the type, a UI checks `apiVersion` and the member,
  and a loader never takes away what an earlier one offered — an old page must keep running every
  newer UI it is sent.

## What a change must not break

- **A pairing made by loader 1.** The IndexedDB database keeps its name (`wingman`) and its
  version, and a pairing is stored under its machine's id — so a v1 pairing is read as it is.
  Never rename the database, never move a pairing, never make a field an old pairing lacks
  required.
- **A UI kept by loader 1**, which has no record of who used it: it counts as every computer's
  until one uses it again (`storage.ts`).
- **Loader 1's addresses.** `#room=<id>` and `#rooms` keep working while the phone has one pairing;
  the forms of version 2 are added, never replace them (`address.ts`). A pairing link is read
  elsewhere and is not an address.
- **A host app older than the loader.** Everything the loader reads of a host is optional: a name
  the pairing does not carry is simply absent.

## One service worker per computer

- **The same script for every registration** (`/sw.js`). The page registers it at the root — a UI
  before interface version 2 subscribes through that one, and WebKit ties it to `window.pushManager`
  — and the loader registers it once per paired computer under `/m/<machine>/`
  (`machineScope` in `platform.ts`): every computer signs its pushes with its own key, and a
  registration holds one subscription.
- **A scope can never be read as the root.** A machine id that is not letters, digits, `-` and `_`
  is encoded behind a `~`; a path segment of dots is not a scope of its own.
- **Forgetting a computer removes its registration and no other**: the registration whose scope is
  that computer's, never the root's that covers its path — and only after a registration of it
  still under way has ended.
- **The worker caches nothing.** It shows a push and opens what it is about; a tap may lead only to
  this relay's own origin (`notificationTarget`).

## The tests

- **Tests live beside their modules** (`src/**/*.test.ts`) and run in Node; the two that need a
  page say so in their first line (`// @vitest-environment jsdom`).
- **Everything that touches the browser is handed in** (`LoaderDeps`, `LoaderStore`, `PushWorkers`,
  `UiTarget`), so the loader runs without one. The store's rules run against the real IndexedDB
  over `fake-indexeddb` as well as against a store in memory.
- **`src/test-fake-computer.ts`** plays the relay and every window for the loader's tests. It is
  not part of the loader: only tests import it.
- **`static.test.ts`** holds what the relay serves as it is: the six files and nothing else, no
  inline script or style, the page's policy, the name, and icons that are **opaque** and of the
  sizes the manifest says — an iPhone fills the transparent parts of a Home Screen icon with black.
  The source image `src/icon-source.png` keeps its transparency; the two files in `src/static`
  are opaque.

## Moving code in from an app

- Move it, don't rewrite it: the code changes only at the seams the move forces (paths, the build
  configuration, a mock type). Comments change where they name the app's files or would mislead
  outside it.
- Tests move with their module and keep their assertions; compare the per-file test counts before
  and after. A test that needs the app stays in the app.
