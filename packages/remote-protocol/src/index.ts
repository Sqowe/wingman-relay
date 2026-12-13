/**
 * The Sqowe remote protocol — the package's main entry, for the browser and
 * for Node.
 *
 * What is here: the relay's wire envelope (`remote-envelope`), frame
 * encryption (`remote-crypto`), the inner messages and the handshake
 * (`remote-messages`, `remote-handshake`), pairing (`remote-pairing`), large
 * messages in parts (`remote-parts`), the UI container (`remote-ui-container`),
 * the phone's own clients (`remote-device-client`, `remote-pair-client`,
 * `remote-phone-link`, and `remote-push-client` for push notifications), the
 * contract between the loader and an app's phone UI (`loader-api`) and the
 * size helper they share (`json-size`).
 *
 * Nothing in this entry imports a platform module or an npm package: the
 * modules use only what a browser and Node both have — WebCrypto,
 * `TextEncoder`, `TextDecoder`, `URL`, `URLSearchParams` and timers — and the
 * phone's socket is handed in by the caller. A phone UI that imports only this
 * entry therefore bundles nothing else. One object reaches for the browser
 * itself, and only when it is called: `browserPushPlatform`, which asks the
 * page for its notifications and service worker — a test, or Node, hands the
 * push client a platform of its own.
 *
 * The relay imports the envelope alone, through
 * `@sqowe/remote-protocol/envelope`, so that its routing core depends on the
 * wire contract and on nothing else.
 */

export * from './json-size.js';
export * from './loader-api.js';
export * from './remote-crypto.js';
export * from './remote-device-client.js';
export * from './remote-envelope.js';
export * from './remote-handshake.js';
export * from './remote-messages.js';
export * from './remote-pair-client.js';
export * from './remote-pairing.js';
export * from './remote-parts.js';
export * from './remote-phone-link.js';
export * from './remote-push-client.js';
export * from './remote-ui-container.js';
