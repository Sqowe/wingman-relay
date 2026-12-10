/**
 * The relay's tests.
 *
 * The behaviour suite runs against both targets — the Node server over a real
 * WebSocket, and the Cloudflare Durable Object's session in memory — so the
 * two adapters are held to the same contract. It runs a third time against
 * the mock relay of `@sqowe/remote-protocol/testing`, the test double host
 * apps test against, so that it cannot drift from the relay it stands in for.
 *
 * See `test/suite.ts` for the suite and `test/harness.ts` for the
 * harnesses.
 */

import { describe, expect, it } from 'vitest';
import { createCloudflareHarness, createMockRelayHarness, createNodeHarness } from './harness.js';
import { runRelaySuite } from './suite.js';
import {
  RELAY_DEVICE_OPS,
  RELAY_HOST_OPS,
  RELAY_MAX_CT_CHARS,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PAIR_OPS,
  RELAY_REVISION,
  RELAY_TO_DEVICE_OPS,
  RELAY_TO_HOST_OPS,
  RELAY_TO_PAIR_OPS,
  byteLengthOfText,
  decodeRelayEnvelope,
  decodedLengthOf,
  encodeRelayEnvelope,
  isFrameWithinLimit,
  parseRelayEnvelope,
} from '@sqowe/remote-protocol/envelope';

runRelaySuite('Node target', createNodeHarness);
runRelaySuite('Cloudflare target', createCloudflareHarness);
runRelaySuite('mock relay', createMockRelayHarness);

describe('envelope', () => {
  it('lists every op each side may send', () => {
    // The lists are the contract's own summary of what may be sent. They
    // are the part two copies of the envelope drift apart on — the relay's
    // list of the host's ops was once missing `pairFrame`, an op the host
    // does send. Pinning them exactly means a new op has to be listed
    // deliberately, in both copies.
    expect([...RELAY_HOST_OPS].sort()).toEqual([
      'close',
      'devices',
      'frame',
      'open',
      'pairClose',
      'pairFrame',
      'pairOpen',
    ]);
    // A device's connection carries room traffic only; pairing has its own
    // connection and its own list.
    expect([...RELAY_DEVICE_OPS].sort()).toEqual(['frame']);
    expect([...RELAY_PAIR_OPS].sort()).toEqual(['pairFrame']);
    expect([...RELAY_TO_HOST_OPS].sort()).toEqual([
      'deviceJoined',
      'deviceLeft',
      'frame',
      'pairFrame',
      'welcome',
    ]);
    expect([...RELAY_TO_DEVICE_OPS].sort()).toEqual(['frame', 'rooms']);
    // The pairing session — the phone, while it pairs — gets the host's
    // answer on the pairing channel. The behaviour suite routes it in both
    // directions, against both targets.
    expect([...RELAY_TO_PAIR_OPS].sort()).toEqual(['pairFrame']);
  });

  it('counts a message in bytes, not in characters', () => {
    // Multi-byte characters make a message larger than it looks: the limit
    // is on the bytes, so a message that fits in characters can still be
    // over the cap.
    const text = `{"op":"frame","room":"r1","ct":"${'é'.repeat(RELAY_MAX_MESSAGE_BYTES - 100)}"}`;
    expect(text.length).toBeLessThan(RELAY_MAX_MESSAGE_BYTES);
    expect(byteLengthOfText(text)).toBeGreaterThan(RELAY_MAX_MESSAGE_BYTES);

    const parsed = decodeRelayEnvelope(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain('size limit');
  });

  it('computes the size of a text in bytes', () => {
    expect(byteLengthOfText('abc')).toBe(3);
    expect(byteLengthOfText('é')).toBe(2);
    expect(byteLengthOfText('')).toBe(0);
  });

  it('accepts a message that is exactly at the size limit', () => {
    // The limit is inclusive, and the trailing spaces are what make the
    // message exactly that long — JSON ignores them.
    const envelope = '{"op":"frame","room":"r1","device":"d1","ct":"AAAA"}';
    const text = envelope + ' '.repeat(RELAY_MAX_MESSAGE_BYTES - envelope.length);
    expect(byteLengthOfText(text)).toBe(RELAY_MAX_MESSAGE_BYTES);

    const parsed = decodeRelayEnvelope(text);
    expect(parsed.ok).toBe(true);
  });

  it('refuses a message that is one byte over the size limit', () => {
    const envelope = '{"op":"frame","room":"r1","device":"d1","ct":"AAAA"}';
    const text = envelope + ' '.repeat(RELAY_MAX_MESSAGE_BYTES - envelope.length + 1);

    const parsed = decodeRelayEnvelope(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain('size limit');
  });

  it('refuses an oversized message before it parses it', () => {
    // The size is checked first, so the reason is the size and not the
    // syntax: an oversized message must not cost a parse.
    const text = 'x'.repeat(RELAY_MAX_MESSAGE_BYTES + 1);
    const parsed = decodeRelayEnvelope(text);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toContain('size limit');
  });

  it('computes the size of a base64 string without decoding it', () => {
    expect(decodedLengthOf('AAAA')).toBe(3);
    expect(decodedLengthOf('AAA=')).toBe(2);
    expect(decodedLengthOf('AA==')).toBe(1);
    expect(decodedLengthOf('')).toBe(0);
  });

  it('says whether a ciphertext is within the frame cap', () => {
    expect(isFrameWithinLimit('AAAA')).toBe(true);
    expect(isFrameWithinLimit('A'.repeat(RELAY_MAX_CT_CHARS + 4))).toBe(false);
    expect(isFrameWithinLimit('****')).toBe(false);
  });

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

  it('parses the welcome, and rejects one without a usable revision', () => {
    expect(parseRelayEnvelope({ op: 'welcome', rev: RELAY_REVISION })).toEqual({
      ok: true,
      envelope: { op: 'welcome', rev: RELAY_REVISION },
    });
    for (const rev of [0, -1, 1.5, '1', null, undefined, 65_536]) {
      expect(parseRelayEnvelope({ op: 'welcome', rev }).ok).toBe(false);
    }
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
