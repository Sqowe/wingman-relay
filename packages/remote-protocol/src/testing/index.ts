/**
 * The test tools — `@sqowe/remote-protocol/testing`, for a host app's own
 * tests.
 *
 * - **The mock relay** — an in-process stand-in for a real relay: a
 *   WebSocket server on an ephemeral port that speaks the real envelope and
 *   enforces the routing rules a host depends on, so a host's connection,
 *   handshake, framing and reconnection code is exercised over an actual
 *   socket. It is held to the real relay's behaviour suite, which runs
 *   against it as it runs against both of the relay's targets.
 * - **The phone's socket in Node** (`testPhoneSockets`) — so that a test can
 *   play the phone with its real code against the host over the mock relay.
 *
 * Both need `ws`, which is an optional peer dependency of this package:
 * install it wherever tests that import this entry run.
 */

export { MockRelay } from './mock-relay.js';
export type { HostOpRecord, MockRelayOptions, MockRelayStats } from './mock-relay.js';
export { testPhoneSockets } from './test-phone-socket.js';
export type { TestPhoneSockets } from './test-phone-socket.js';
