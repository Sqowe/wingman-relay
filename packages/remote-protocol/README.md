# @sqowe/remote-protocol

The Sqowe remote protocol: the relay's wire envelope, frame encryption, the handshake, pairing, the phone's clients, and the host side a host app runs on the computer.

It is the shared kit behind **Sqowe Remote** — the phone's page that continues a session of a Sqowe app (Sqowe Wingman in VS Code, Sqowe Pilot on the desktop) through a relay you host yourself. The relay moves ciphertext it cannot read; this package is what the two ends speak.

## Install

```
npm install @sqowe/remote-protocol
```

## Entry points

| Entry | Runs in | Needs | What it holds |
| --- | --- | --- | --- |
| `@sqowe/remote-protocol` | browser and Node | nothing | The protocol both ends speak: frame encryption, the inner messages and the handshake, pairing, large messages in parts, the UI container, the phone's device and pairing clients, and `loader-api` — the contract between the relay's loader and an app's phone UI. |
| `@sqowe/remote-protocol/envelope` | wherever the relay runs | nothing | The relay's wire envelope alone: the ops, their fields, the id and ciphertext validators, the limits and the close codes. A relay imports this and nothing else. |
| `@sqowe/remote-protocol/host` | Node | `ws`, `web-push`, `qrcode` | What a host app on the computer needs whatever the app is: the relay connection, the per-phone encrypted session, the device list behind a secrets interface, the machine id, pairing, the delivery of the app's phone UI, Web Push. |
| `@sqowe/remote-protocol/testing` | Node, in tests | `ws` | The mock relay — an in-process stand-in held to the real relay's behaviour suite — and the phone's socket in Node. |

`ws`, `web-push` and `qrcode` are optional peer dependencies: install the ones the entry you use needs. The main entry imports none of them, so a phone UI that imports only it bundles nothing else.

The package is **ESM only** (`"type": "module"`). A CommonJS project reaches it with a dynamic `import()`.

## The relay

```ts
import {
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  RELAY_HOST_OPS,
  RELAY_REVISION,
  type RelayEnvelope,
} from '@sqowe/remote-protocol/envelope';
```

The whole contract a relay must follow is [docs/protocol.md](https://github.com/sqowe/wingman-relay/blob/main/docs/protocol.md) in the relay's repository.

## A host app

```ts
import { RemoteSession, resolveMachineId } from '@sqowe/remote-protocol/host';

const session = new RemoteSession({
  machineId: resolveMachineId(storageDir), // created once, kept in a file
  relayUrl: 'https://relay.example.com', // the user's own relay
  token, // its relay token
  devices: () => pairedDeviceIds, // announced on every connection; undefined while the list is not known
  events: {
    onStateChange: (state) => {
      /* 'off' | 'connecting' | 'online' | 'error' */
    },
    onFrame: (room, device, ct) => {
      /* a phone sent a ciphertext for this window's room */
    },
    onDeviceJoined: (room, device) => {
      /* a phone attached to the room */
    },
  },
});
session.start();
```

The session owns the window's room and its connection: it reconnects, and it does not retry a wrong token or a relay that is too old. Around it the app adds `DeviceSession` (one encrypted session per phone), `DeviceStore` (the device list behind a secrets interface the app supplies), `PairingManager` and the push modules.

What stays with the app: its own message set and the allow-list over it, its fan-out and catch-up, its settings and status display, the words of its notices, and its implementation of the secrets interface.

## A phone UI

```ts
import { loaderApi } from '@sqowe/remote-protocol';

const api = loaderApi(); // window.wingmanLoader, published by the relay's loader
if (!api) throw new Error('the loader did not publish its interface');

api.onHostMessages((room, messages) => {
  /* the host's messages, in the order they came */
});

if (api.apiVersion >= 2) {
  const machines = api.machines?.() ?? []; // every computer the phone is paired with
}
```

The UI is delivered by the host app through the encrypted channel, so it always matches the installed app; the loader is served by the user's relay and is updated rarely. The interface is versioned and only grows: check `apiVersion`, and the member, before using what a later version added.

### Push notifications on the phone

```ts
import { PushController } from '@sqowe/remote-protocol';

const push = new PushController(api); // the browser's own push, unless a test gives a platform
push.onChange(() => render(push.view()));
push.start();

// From the tap itself: a browser asks for the permission only then.
turnOnButton.onclick = () => void push.turnOn();
turnOffButton.onclick = () => void push.turnOff();
```

The computer is the one record of "on": the page shows on and off as the computer says, and turning off waits for its word. `view()` says what to show — `checking`, `needs-home-screen` (an iPhone or iPad outside the Home Screen app), `unsupported`, `blocked`, `off` or `on` with an optional `message`, `busy`, or `unavailable` with a `reason`. The message and the reason are codes (`PushMessage`, `PushUnavailableReason`): the words are the app's.

## Tests

```ts
import { MockRelay, testPhoneSockets } from '@sqowe/remote-protocol/testing';

const relay = await MockRelay.start({ token: 'test-token' });
// … drive the host against relay.httpBaseUrl, play the phone with testPhoneSockets() …
await relay.stop();
```

The mock speaks the real envelope over a real socket on an ephemeral port and enforces the routing rules a host depends on. The relay's own behaviour suite runs against it, as it runs against the relay's two targets.

## Requirements

Built and tested on Node 22.12 or later. The main entry uses only what a browser and Node both have — WebCrypto, `TextEncoder`/`TextDecoder`, `URL`, `URLSearchParams` and timers — and the platform's WebCrypto and socket are handed in by the caller.

## Licence

MIT
