/**
 * The relay's tests.
 *
 * The behaviour suite runs against both targets — the Node server over a real
 * WebSocket, and the Cloudflare Durable Object's session in memory — so the
 * two adapters are held to the same contract.
 *
 * See `test/suite.ts` for the suite and `test/harness.ts` for the two
 * harnesses.
 */

import { describe, expect, it } from 'vitest';
import { createCloudflareHarness, createNodeHarness } from './harness.js';
import { runRelaySuite } from './suite.js';
import {
  RELAY_MAX_CT_CHARS,
  decodeRelayEnvelope,
  encodeRelayEnvelope,
  parseRelayEnvelope,
} from '../src/core/envelope.js';

runRelaySuite('Node target', createNodeHarness);
runRelaySuite('Cloudflare target', createCloudflareHarness);

describe('envelope', () => {
  it('round-trips through JSON', () => {
    const envelope = { op: 'frame', room: 'r1', device: 'd1', ct: 'AAAA' } as const;
    const parsed = decodeRelayEnvelope(encodeRelayEnvelope(envelope));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.envelope).toEqual(envelope);
  });

  it('rejects text that is not JSON', () => {
    const parsed = decodeRelayEnvelope('{not json');
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toBe('not valid JSON');
  });

  it('rejects an unknown op', () => {
    const parsed = parseRelayEnvelope({ op: 'steal' });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain('unknown op');
  });

  it('rejects a frame without a room', () => {
    expect(parseRelayEnvelope({ op: 'frame', ct: 'AAAA' }).ok).toBe(false);
  });

  it('rejects a frame whose ciphertext is not base64', () => {
    expect(parseRelayEnvelope({ op: 'frame', room: 'r1', ct: 'not base64!' }).ok).toBe(false);
  });

  it('rejects a ciphertext beyond the frame cap', () => {
    expect(
      parseRelayEnvelope({ op: 'frame', room: 'r1', ct: 'A'.repeat(RELAY_MAX_CT_CHARS + 4) }).ok,
    ).toBe(false);
  });

  it('accepts a device frame without a device id', () => {
    const parsed = parseRelayEnvelope({ op: 'frame', room: 'r1', ct: 'AAAA' });
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect('device' in parsed.envelope).toBe(false);
  });

  it('rejects an id that is too long', () => {
    expect(parseRelayEnvelope({ op: 'open', machine: 'x'.repeat(129), room: 'r1' }).ok).toBe(false);
  });
});
