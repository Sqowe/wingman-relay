/**
 * The relay's address — normalising the one the user entered, and deriving
 * the one the host connects to.
 *
 * An app reads the relay's address from its own settings; what makes an
 * address usable is the same for every app, and lives here.
 *
 * Everything here is **pure** — no I/O, no platform module — so that the
 * policy can be tested, and reasoned about, on its own.
 *
 * A hand-edited setting must never put the host into a state the code cannot
 * reason about: an unparsable relay URL falls back to "no relay", and an
 * address that would carry the token in the clear is refused.
 */

import { RELAY_HOST_PATH, RELAY_MAX_ID_CHARS } from '../remote-envelope.js';

/**
 * Whether a host is on this computer.
 *
 * A relay reached over plain HTTP is only allowed **here**: the host presents
 * the relay's token in an `Authorization` header, and a token that travels
 * in the clear can be read by anybody on the path — and then used to open
 * rooms on the user's relay.
 */
export function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  const lower = bare.toLowerCase();
  if (lower === 'localhost' || lower === '::1') return true;
  // The whole of 127.0.0.0/8 is loopback.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower);
}

/**
 * Normalise the relay's base URL.
 *
 * What comes back is the URL the host connects to, without a trailing slash
 * and without a query or a fragment — the host path and the machine id are
 * appended to it. Anything that is not an `http:`/`https:` URL is rejected and
 * becomes "no relay": an unusable address must not become a connection that
 * fails later, with a worse error.
 *
 * **A plain `http:` address is only accepted for a relay on this computer.**
 * The host presents the relay's token in an `Authorization` header, and a
 * token that travels in the clear can be read by anybody on the path — and
 * then used to open rooms on the user's relay. Everywhere else the address
 * must be `https:`.
 *
 * Credentials in the URL are refused too. They would end up in the app's log
 * and in error messages, and the relay's token has a place of its own.
 */
export function normalizeRelayUrl(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) return '';
  if (parsed.username !== '' || parsed.password !== '') return '';
  const path = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${path}`;
}

/**
 * The URL the host's WebSocket client connects to.
 *
 * `http:` becomes `ws:` and `https:` becomes `wss:` — a relay reached over
 * plain HTTP is a relay on a local network, and the host must not silently
 * upgrade it to TLS it cannot verify.
 *
 * Returns null when the base URL is unusable or the machine id is not a
 * valid id: the caller then says so instead of connecting to something
 * wrong.
 */
export function relayWebSocketUrl(base: string, machine: string): string | null {
  const normalized = normalizeRelayUrl(base);
  if (normalized === '') return null;
  if (machine === '' || machine.length > RELAY_MAX_ID_CHARS) return null;
  const scheme = normalized.startsWith('https://') ? 'wss://' : 'ws://';
  const authority = normalized.slice(normalized.indexOf('://') + 3);
  return `${scheme}${authority}${RELAY_HOST_PATH}?machine=${encodeURIComponent(machine)}`;
}
