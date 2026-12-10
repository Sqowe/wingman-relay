/**
 * The host side of the Sqowe remote kit — `@sqowe/remote-protocol/host`, for
 * Node.
 *
 * What a host app on the computer needs, whatever the app is:
 *
 * - the relay connection — `relay-client` (one socket) and `remote-session`
 *   (the room, the reconnects and the policy), with the relay's address
 *   (`relay-url`);
 * - the per-phone encrypted session (`device-session`);
 * - the device list behind a secrets interface the app supplies
 *   (`device-store`, `store-lock`), and the machine id (`machine-id`);
 * - pairing (`pairing`, `qr`);
 * - the delivery of the app's phone UI (`ui-bundle`);
 * - Web Push (`push-store`, `push-subscription`, `push-sender`,
 *   `push-policy`, `push-notifier`).
 *
 * What stays with each app: its inner message set and the allow-list over
 * it, its fan-out and catch-up over its own messages, its settings and
 * status display, the words of its notices (`PushWording`), which of its
 * messages are question cards (`QuestionCardClassifier`), and its
 * implementation of the secrets interface (`DeviceSecrets`).
 *
 * This entry needs `ws`, `web-push` and `qrcode` — optional peer
 * dependencies of this package, which a host app installs. The package's
 * main entry imports none of them.
 */

export * from './device-session.js';
export * from './device-store.js';
export * from './machine-id.js';
export * from './pairing.js';
export * from './push-notifier.js';
export * from './push-policy.js';
export * from './push-sender.js';
export * from './push-store.js';
export * from './push-subscription.js';
export * from './qr.js';
export * from './relay-client.js';
export * from './relay-url.js';
export * from './remote-session.js';
export * from './store-lock.js';
export * from './ui-bundle.js';
