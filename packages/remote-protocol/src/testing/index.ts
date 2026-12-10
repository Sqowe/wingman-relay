/**
 * The mock relay — a test double for a host app's own tests.
 *
 * An in-process stand-in for a real relay: a WebSocket server on an ephemeral
 * port that speaks the real envelope and enforces the routing rules a host
 * depends on, so a host's connection, handshake, framing and reconnection code
 * is exercised over an actual socket.
 *
 * It needs `ws`, which is an optional peer dependency of this package: install
 * it wherever tests that import this entry run.
 */

export { MockRelay } from './mock-relay.js';
export type { HostOpRecord, MockRelayOptions, MockRelayStats } from './mock-relay.js';
