/**
 * The relay's behaviour, as one suite that runs against both targets.
 *
 * The Node target and the Cloudflare Workers target are two adapters over
 * the same routing core, so the behaviour they must both show is written
 * once here and run twice — see `test/relay.test.ts`.
 *
 * The suite is deliberately about *behaviour*, not about internals: what a
 * host, a device and a pairing session can see, and what the relay refuses.
 */

import { describe, expect, it } from 'vitest';
import type { RelayEnvelope } from '../src/core/envelope.js';
import type { RelayHarness, TestPeer } from './harness.js';

const MACHINE = 'machine-1';
const ROOM = 'room-1';
const DEVICE = 'device-1';

/** A ciphertext-shaped payload; the relay never looks inside it. */
const CT = 'QUFBQQ==';

/**
 * Wait for the next *frame* envelope.
 *
 * The relay also sends presence messages, which are not part of a session's
 * traffic.
 */
async function nextFrame(peer: TestPeer): Promise<Extract<RelayEnvelope, { op: 'frame' }>> {
  for (;;) {
    const envelope = await peer.next();
    if (envelope.op === 'frame') return envelope;
  }
}

/**
 * Bring a host online with one room and one announced device.
 *
 * The device is only allowed to connect once the relay has processed the
 * host's announcement, so the harness retries the connection briefly — the
 * refusal is legitimate, not a failure.
 */
async function onlineHost(harness: RelayHarness): Promise<TestPeer> {
  const host = await harness.connectHost();
  host.send({ op: 'open', machine: MACHINE, room: ROOM });
  host.send({ op: 'devices', machine: MACHINE, devices: [DEVICE] });
  return host;
}

/** Connect a device, retrying while the relay has not yet seen the announcement. */
async function connectDevice(harness: RelayHarness): Promise<TestPeer> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await harness.connectDevice(MACHINE, DEVICE);
    } catch (err) {
      lastError = err;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('could not connect the device');
}

/** The suite, run against one target. */
export function runRelaySuite(label: string, createHarness: () => Promise<RelayHarness>): void {
  describe(`relay — ${label}`, () => {
    let harness: RelayHarness;

    const withHarness = async (fn: (h: RelayHarness) => Promise<void>): Promise<void> => {
      harness = await createHarness();
      try {
        await fn(harness);
      } finally {
        await harness.close();
      }
    };

    it('accepts a host that presents the token', async () => {
      await withHarness(async (h) => {
        const host = await h.connectHost();
        expect(host.isClosed()).toBe(false);
      });
    });

    it('refuses a host with the wrong token', async () => {
      await withHarness(async (h) => {
        await expect(h.connectHost('not-the-token')).rejects.toThrow();
      });
    });

    it('refuses a device the host has not announced', async () => {
      await withHarness(async (h) => {
        await onlineHost(h);
        await expect(h.connectDevice(MACHINE, 'stranger')).rejects.toThrow();
      });
    });

    it('accepts a device the host has announced', async () => {
      await withHarness(async (h) => {
        await onlineHost(h);
        const device = await connectDevice(h);
        expect(device.isClosed()).toBe(false);
      });
    });

    it('reports the online rooms to a device', async () => {
      await withHarness(async (h) => {
        await onlineHost(h);
        const device = await connectDevice(h);
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM] });
      });
    });

    it('reports a room that opens later', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next(); // the initial rooms report
        host.send({ op: 'open', machine: MACHINE, room: 'room-2' });
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM, 'room-2'] });
      });
    });

    it('reports a room that closes', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        host.send({ op: 'close', room: ROOM });
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [] });
      });
    });

    it('routes a frame from the host to the device', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        host.send({ op: 'frame', room: ROOM, device: DEVICE, ct: CT });
        expect(await nextFrame(device)).toEqual({
          op: 'frame',
          room: ROOM,
          device: DEVICE,
          ct: CT,
        });
      });
    });

    it('routes a frame from the device to the host, tagged with the device id', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        device.send({ op: 'frame', room: ROOM, ct: CT });
        // The relay reports the device joining the room before the payload.
        expect(await host.next()).toEqual({ op: 'deviceJoined', room: ROOM, device: DEVICE });
        expect(await nextFrame(host)).toEqual({
          op: 'frame',
          room: ROOM,
          device: DEVICE,
          ct: CT,
        });
      });
    });

    it('reports a device leaving a room when it disconnects', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        device.send({ op: 'frame', room: ROOM, ct: CT });
        await host.next(); // deviceJoined
        await nextFrame(host); // the frame itself
        device.close();
        expect(await host.next()).toEqual({ op: 'deviceLeft', room: ROOM, device: DEVICE });
      });
    });

    it('takes the rooms offline when the host goes away', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        host.close();
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [] });
      });
    });

    it('drops a frame for a room that is not open', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        device.send({ op: 'frame', room: 'room-unknown', ct: CT });
        // Nothing is forwarded — the host sees no frame.
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(host.received().filter((envelope) => envelope.op === 'frame')).toHaveLength(0);
      });
    });

    it('ignores a malformed envelope', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        // A frame that is not a valid envelope is dropped, and the connection
        // survives it.
        device.send({ op: 'nonsense' } as unknown as RelayEnvelope);
        device.send({ op: 'frame', room: ROOM, ct: CT });
        expect(await nextFrame(host)).toMatchObject({ op: 'frame', ct: CT });
      });
    });

    it('refuses a pairing session the host has not opened', async () => {
      await withHarness(async (h) => {
        await onlineHost(h);
        await expect(h.connectPair(MACHINE, 'pair-unknown')).rejects.toThrow();
      });
    });

    it('routes a pairing frame from the phone to the host', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        host.send({ op: 'pairOpen', machine: MACHINE, pairId: 'pair-1' });
        const pairing = await h.connectPair(MACHINE, 'pair-1');
        pairing.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT });
        expect(await host.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: CT });
      });
    });

    it('routes a pairing frame from the host to the phone', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        host.send({ op: 'pairOpen', machine: MACHINE, pairId: 'pair-1' });
        const pairing = await h.connectPair(MACHINE, 'pair-1');
        host.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT });
        expect(await pairing.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: CT });
      });
    });

    it('closes the pairing channel when the host closes it', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        host.send({ op: 'pairOpen', machine: MACHINE, pairId: 'pair-1' });
        const pairing = await h.connectPair(MACHINE, 'pair-1');
        host.send({ op: 'pairClose', pairId: 'pair-1' });
        // The pairing socket is closed; the phone sees it go away.
        await new Promise((resolve) => setTimeout(resolve, 60));
        expect(pairing.isClosed()).toBe(true);
      });
    });
  });
}
