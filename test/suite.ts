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
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  RELAY_REVISION,
  type RelayEnvelope,
} from '@sqowe/remote-protocol/envelope';
import type { RelayHarness, TestPeer } from './harness.js';

const MACHINE = 'machine-1';
const ROOM = 'room-1';
const DEVICE = 'device-1';

/** A ciphertext-shaped payload; the relay never looks inside it. */
const CT = 'QUFBQQ==';

/** Distinct payloads, for the tests that need to tell frames apart. */
const CT_FIRST = 'QkJCQg==';
const CT_FORBIDDEN = 'Q0NDQw==';
const CT_LAST = 'RERERA==';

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
  // The relay greets a new host before anything else.
  expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
  host.send({ op: 'open', machine: MACHINE, room: ROOM });
  host.send({ op: 'devices', machine: MACHINE, devices: [DEVICE] });
  return host;
}

/**
 * Wait until a device connection is admitted (it is sent the rooms) or
 * refused (it is closed with a code).
 */
async function admitted(peer: TestPeer, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (peer.received().length > 0) return true;
    if (peer.isClosed()) return false;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return !peer.isClosed();
}

/**
 * Connect a device, retrying while the relay has not yet seen the
 * announcement — until then the device is refused as "machine offline",
 * which is legitimate, not a failure.
 */
async function connectDevice(harness: RelayHarness, device = DEVICE): Promise<TestPeer> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const peer = await harness.connectDevice(MACHINE, device);
    if (await admitted(peer)) return peer;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('could not connect the device');
}

/**
 * Connect a pairing session, retrying while the relay has not yet seen the
 * host's `pairOpen` — until then it is refused as an unknown channel.
 *
 * The relay sends a pairing session nothing when it admits it, so a session
 * still open a moment after connecting is admitted; a refused one is closed
 * at once.
 */
async function connectPairing(harness: RelayHarness, pairId: string): Promise<TestPeer> {
  for (let attempt = 0; attempt < 20; attempt++) {
    const peer = await harness.connectPair(MACHINE, pairId);
    if ((await peer.waitClose(50)) === undefined) return peer;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('could not connect the pairing session');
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

    it('greets a host with the relay revision', async () => {
      await withHarness(async (h) => {
        const host = await h.connectHost();
        expect(await host.next()).toEqual({ op: 'welcome', rev: RELAY_REVISION });
      });
    });

    it('refuses a device the host has not announced, saying it is not paired', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        await connectDevice(h); // the announcement has been processed
        const stranger = await h.connectDevice(MACHINE, 'stranger');
        expect(await stranger.waitClose()).toBe(RELAY_CLOSE_NOT_PAIRED);
        // Nothing but the close was sent to it, and the host heard nothing.
        expect(stranger.received()).toEqual([]);
        expect(host.received()).toEqual([]);
      });
    });

    it('tells a device that the machine is offline when no window is', async () => {
      await withHarness(async (h) => {
        const device = await h.connectDevice(MACHINE, DEVICE);
        expect(await device.waitClose()).toBe(RELAY_CLOSE_MACHINE_OFFLINE);
        expect(device.received()).toEqual([]);
      });
    });

    it('tells a device the machine is offline until its window announces the devices', async () => {
      await withHarness(async (h) => {
        const host = await h.connectHost();
        await host.next(); // welcome
        // A window that has just come back opens its room first. A phone
        // that connects before the device list arrives must not be told it
        // was unpaired.
        host.send({ op: 'open', machine: MACHINE, room: ROOM });
        // A pairing channel announced after the open, and admitted, proves
        // the window is online and its open has been dealt with.
        host.send({ op: 'pairOpen', machine: MACHINE, pairId: 'pair-1' });
        await connectPairing(h, 'pair-1');
        const device = await h.connectDevice(MACHINE, DEVICE);
        expect(await device.waitClose()).toBe(RELAY_CLOSE_MACHINE_OFFLINE);
      });
    });

    it('closes a device dropped from the allow-list, saying it is not paired', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        host.send({ op: 'devices', machine: MACHINE, devices: [] });
        expect(await device.waitClose()).toBe(RELAY_CLOSE_NOT_PAIRED);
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
        // And the phone is told the machine went offline, not that it was
        // unpaired.
        expect(await device.waitClose()).toBe(RELAY_CLOSE_MACHINE_OFFLINE);
      });
    });

    it('hands the room to a window that reconnects while its old connection lingers', async () => {
      await withHarness(async (h) => {
        // After a network change the relay often still holds the window's
        // old connection — the keep-alive has not noticed yet — when the
        // window connects again with the same room id.
        const oldHost = await onlineHost(h);
        const device = await connectDevice(h);
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM] });
        device.send({ op: 'frame', room: ROOM, ct: CT });
        await oldHost.next(); // deviceJoined
        await nextFrame(oldHost);

        const newHost = await h.connectHost();
        await newHost.next(); // welcome
        newHost.send({ op: 'open', machine: MACHINE, room: ROOM });
        newHost.send({ op: 'devices', machine: MACHINE, devices: [DEVICE] });

        // The device sees the room go away and come back: its session was
        // with the old connection, and it has to start a new one.
        const reports: RelayEnvelope[] = [];
        for (;;) {
          const envelope = await device.next();
          reports.push(envelope);
          if (envelope.op === 'rooms' && envelope.rooms.includes(ROOM)) break;
        }
        expect(reports.some((e) => e.op === 'rooms' && e.rooms.length === 0)).toBe(true);

        // The old connection is closed, and the room's traffic goes to the
        // new one.
        expect(await oldHost.waitClose()).toBe(1000);
        device.send({ op: 'frame', room: ROOM, ct: CT });
        expect(await newHost.next()).toEqual({ op: 'deviceJoined', room: ROOM, device: DEVICE });
        expect(await nextFrame(newHost)).toEqual({
          op: 'frame',
          room: ROOM,
          device: DEVICE,
          ct: CT,
        });
      });
    });

    // The three tests below prove each forbidden frame was *seen and dropped*,
    // not merely not arrived yet: the relay keeps the order of one
    // connection's messages, so a frame sent after the forbidden one on the
    // same connection arrives only once the forbidden one has been dealt
    // with — and would arrive after it, had it been forwarded.

    it('drops a frame a window sends into a room it does not own', async () => {
      await withHarness(async (h) => {
        await onlineHost(h);
        const device = await connectDevice(h);
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM] });
        const other = await h.connectHost();
        await other.next(); // welcome
        other.send({ op: 'open', machine: MACHINE, room: 'room-2' });
        // The other window is bound and owns room-2 once the device sees it.
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM, 'room-2'] });

        other.send({ op: 'frame', room: 'room-2', device: DEVICE, ct: CT_FIRST });
        other.send({ op: 'frame', room: ROOM, device: DEVICE, ct: CT_FORBIDDEN });
        other.send({ op: 'frame', room: 'room-2', device: DEVICE, ct: CT_LAST });

        expect(await nextFrame(device)).toMatchObject({ room: 'room-2', ct: CT_FIRST });
        expect(await nextFrame(device)).toMatchObject({ room: 'room-2', ct: CT_LAST });
      });
    });

    it('drops a pairing frame a window sends on a channel it does not own', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h); // watches the other window's progress
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM] });
        host.send({ op: 'pairOpen', machine: MACHINE, pairId: 'pair-1' });
        const pairing = await connectPairing(h, 'pair-1');
        // The session is admitted: the owner's frame reaches it.
        host.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FIRST });
        expect(await pairing.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FIRST });

        const other = await h.connectHost();
        await other.next(); // welcome
        other.send({ op: 'open', machine: MACHINE, room: 'room-2' });
        other.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FORBIDDEN });
        other.send({ op: 'open', machine: MACHINE, room: 'room-3' });
        // Once room-3 is reported, the relay has dealt with the forbidden
        // frame before it.
        for (;;) {
          const envelope = await device.next();
          if (envelope.op === 'rooms' && envelope.rooms.includes('room-3')) break;
        }
        // The owner's next frame is the next thing the session gets.
        host.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT_LAST });
        expect(await pairing.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: CT_LAST });
      });
    });

    it('drops a pairing frame sent over a device connection', async () => {
      await withHarness(async (h) => {
        const host = await onlineHost(h);
        const device = await connectDevice(h);
        await device.next();
        // The channel is open — and a session is admitted on it — before the
        // forbidden frame is sent, so a relay that forwarded it would have
        // somewhere to forward it to.
        host.send({ op: 'pairOpen', machine: MACHINE, pairId: 'pair-1' });
        const pairing = await connectPairing(h, 'pair-1');
        host.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FIRST });
        expect(await pairing.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FIRST });
        pairing.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FIRST });
        expect(await host.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FIRST });

        // Pairing has its own connection, admitted for one channel; a
        // device's connection carries room traffic only.
        device.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT_FORBIDDEN });
        device.send({ op: 'frame', room: ROOM, ct: CT_LAST });
        // The next thing the host hears from the device is its joining the
        // room — not a pairing frame.
        expect(await host.next()).toEqual({ op: 'deviceJoined', room: ROOM, device: DEVICE });
        expect(await host.next()).toEqual({ op: 'frame', room: ROOM, device: DEVICE, ct: CT_LAST });
        // And nothing reached the pairing session either: the owner's next
        // frame is the next thing it gets.
        host.send({ op: 'pairFrame', pairId: 'pair-1', ct: CT_LAST });
        expect(await pairing.next()).toEqual({ op: 'pairFrame', pairId: 'pair-1', ct: CT_LAST });
      });
    });

    it('tells a phone the machine is offline while a reconnected window has not announced', async () => {
      await withHarness(async (h) => {
        const oldHost = await onlineHost(h);
        const device = await connectDevice(h);
        expect(await device.next()).toEqual({ op: 'rooms', rooms: [ROOM] });

        const newHost = await h.connectHost();
        await newHost.next(); // welcome
        newHost.send({ op: 'open', machine: MACHINE, room: ROOM });
        // The handover is done once the device sees the room come back.
        let sawOffline = false;
        for (;;) {
          const envelope = await device.next();
          if (envelope.op !== 'rooms') continue;
          if (envelope.rooms.length === 0) sawOffline = true;
          if (sawOffline && envelope.rooms.includes(ROOM)) break;
        }
        expect(await oldHost.waitClose()).toBe(1000);

        // The list the old connection announced is not the new one's: until
        // the window speaks again, the machine is not ready.
        const second = await h.connectDevice(MACHINE, 'device-2');
        expect(await second.waitClose()).toBe(RELAY_CLOSE_MACHINE_OFFLINE);

        newHost.send({ op: 'devices', machine: MACHINE, devices: [DEVICE, 'device-2'] });
        const admittedSecond = await connectDevice(h, 'device-2');
        expect(admittedSecond.isClosed()).toBe(false);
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

    it('refuses a pairing session the host has not opened, saying the channel is unknown', async () => {
      await withHarness(async (h) => {
        await onlineHost(h);
        const pairing = await h.connectPair(MACHINE, 'pair-unknown');
        expect(await pairing.waitClose()).toBe(RELAY_CLOSE_UNKNOWN_PAIRING);
        expect(pairing.received()).toEqual([]);
      });
    });

    it('tells a pairing session that the machine is offline when no window is', async () => {
      await withHarness(async (h) => {
        const pairing = await h.connectPair(MACHINE, 'pair-1');
        expect(await pairing.waitClose()).toBe(RELAY_CLOSE_MACHINE_OFFLINE);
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
