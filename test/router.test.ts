/**
 * The routing core's own tests.
 *
 * The shared suite (`test/suite.ts`) drives the two targets end to end; this
 * file covers the core's rules directly — above all that **one host is bound
 * to one machine**, and that ids which collide across machines stay apart.
 */

import { describe, expect, it } from 'vitest';
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  RELAY_MAX_PAIRS,
  RELAY_MAX_ROOMS,
  RELAY_REVISION,
} from '@sqowe/remote-protocol/envelope';
import { RelayRouter, type RelayPeer } from '../src/core/router.js';
import { encodeRelayEnvelope, type RelayEnvelope } from '@sqowe/remote-protocol/envelope';

/** A peer that records what it was sent. */
class TestPeer implements RelayPeer {
  public readonly sent: RelayEnvelope[] = [];
  public closed = false;
  /** The code the router closed this peer with. */
  public closeCode: number | undefined;

  public send(envelope: RelayEnvelope): void {
    this.sent.push(envelope);
  }

  public close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }
}

/** Build a host, a device and a pairing peer for a machine. */
function setup(router: RelayRouter): {
  host: TestPeer;
  device: TestPeer;
  pair: TestPeer;
} {
  const host = new TestPeer();
  const device = new TestPeer();
  const pair = new TestPeer();

  router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
  router.register(device, { role: 'device', machine: 'machine-1', device: 'device-1', pairId: '' });
  router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

  return { host, device, pair };
}

/** Send an envelope from a peer. */
function send(router: RelayRouter, peer: TestPeer, envelope: RelayEnvelope): void {
  router.handleMessage(peer, encodeRelayEnvelope(envelope));
}

describe('machine binding', () => {
  it('binds a host to the machine it opens', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });

    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    expect(router.rooms('machine-1')).toEqual(['room-1']);

    // A second machine from the same host is refused.
    send(router, host, { op: 'open', machine: 'machine-2', room: 'room-9' });
    expect(router.rooms('machine-2')).toEqual([]);
    expect(router.rooms('machine-1')).toEqual(['room-1']);
  });

  it('refuses machine-scoped operations before the host has opened one', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });

    send(router, host, { op: 'close', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    expect(router.mayConnectDevice('machine-1', 'd1')).toBe(false);
  });

  it('refuses a device list for another machine', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });

    send(router, host, { op: 'devices', machine: 'machine-2', devices: ['d1'] });
    expect(router.mayConnectDevice('machine-2', 'd1')).toBe(false);
    expect(router.mayConnectDevice('machine-1', 'd1')).toBe(false);
  });

  it('refuses an open for another machine from a host bound at the upgrade', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    // The adapter named the machine when the host arrived — the Node target
    // does that with the host's `?machine=` query.
    router.register(host, { role: 'host', machine: 'machine-1', device: '', pairId: '' });

    send(router, host, { op: 'open', machine: 'machine-2', room: 'room-9' });
    expect(router.rooms('machine-2')).toEqual([]);
    expect(router.rooms('machine-1')).toEqual([]);

    // The host is still bound to its own machine — the dropped `open` did
    // not move it to the other one.
    send(router, host, { op: 'devices', machine: 'machine-2', devices: ['d1'] });
    expect(router.mayConnectDevice('machine-2', 'd1')).toBe(false);

    // The machine it was bound to still works.
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    expect(router.rooms('machine-1')).toEqual(['room-1']);
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    expect(router.mayConnectDevice('machine-1', 'd1')).toBe(true);
  });
});

describe('machine isolation', () => {
  it('keeps colliding room ids apart', () => {
    const router = new RelayRouter();

    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });

    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'shared-room' });
    send(router, hostB, { op: 'open', machine: 'machine-2', room: 'shared-room' });

    // Both machines have a room with the same name.
    expect(router.rooms('machine-1')).toEqual(['shared-room']);
    expect(router.rooms('machine-2')).toEqual(['shared-room']);

    // Closing it on one machine leaves the other one alone.
    send(router, hostA, { op: 'close', room: 'shared-room' });
    expect(router.rooms('machine-1')).toEqual([]);
    expect(router.rooms('machine-2')).toEqual(['shared-room']);
  });

  it('keeps colliding pairing ids apart', () => {
    const router = new RelayRouter();

    const hostA = new TestPeer();
    const hostB = new TestPeer();
    const pairA = new TestPeer();
    const pairB = new TestPeer();

    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });

    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, hostB, { op: 'open', machine: 'machine-2', room: 'room-2' });
    send(router, hostA, { op: 'pairOpen', machine: 'machine-1', pairId: 'shared-pair' });
    send(router, hostB, { op: 'pairOpen', machine: 'machine-2', pairId: 'shared-pair' });

    router.register(pairA, { role: 'pair', machine: 'machine-1', device: '', pairId: 'shared-pair' });
    router.register(pairB, { role: 'pair', machine: 'machine-2', device: '', pairId: 'shared-pair' });

    // Closing the pairing channel on one machine leaves the other alone.
    send(router, hostA, { op: 'pairClose', pairId: 'shared-pair' });
    expect(pairA.closed).toBe(true);
    expect(pairB.closed).toBe(false);
  });

  it('routes a frame only to the device of its own machine', () => {
    const router = new RelayRouter();

    const hostA = new TestPeer();
    const hostB = new TestPeer();
    const deviceA = new TestPeer();
    const deviceB = new TestPeer();

    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, hostB, { op: 'open', machine: 'machine-2', room: 'room-2' });
    send(router, hostA, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    send(router, hostB, { op: 'devices', machine: 'machine-2', devices: ['d1'] });
    router.register(deviceA, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });
    router.register(deviceB, { role: 'device', machine: 'machine-2', device: 'd1', pairId: '' });

    send(router, hostA, { op: 'frame', room: 'room-1', device: 'd1', ct: 'AAAA' });
    expect(deviceA.sent.map((envelope) => envelope.op)).toContain('frame');
    expect(deviceB.sent.map((envelope) => envelope.op)).not.toContain('frame');
  });
});

describe('presence', () => {
  it('reports a device joining a room, and leaving it', () => {
    const router = new RelayRouter();
    const { host, device } = setup(router);

    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['device-1'] });
    send(router, device, { op: 'frame', room: 'room-1', ct: 'AAAA' });

    const joined = host.sent.find((envelope) => envelope.op === 'deviceJoined');
    expect(joined).toEqual({ op: 'deviceJoined', room: 'room-1', device: 'device-1' });

    router.unregister(device);
    const left = host.sent.find((envelope) => envelope.op === 'deviceLeft');
    expect(left).toEqual({ op: 'deviceLeft', room: 'room-1', device: 'device-1' });
  });

  it('reports the rooms to a device when it connects', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });

    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });
    expect(device.sent[0]).toEqual({ op: 'rooms', rooms: ['room-1'] });
  });
});


describe('a peer that is replaced', () => {
  it('revokes the older device when a new connection takes its id', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });

    const first = new TestPeer();
    router.register(first, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    const second = new TestPeer();
    router.register(second, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    // The older connection is closed and no longer authorised.
    expect(first.closed).toBe(true);

    // And it cannot keep sending frames.
    first.sent.length = 0;
    second.sent.length = 0;
    send(router, first, { op: 'frame', room: 'room-1', ct: 'AAAA' });
    expect(first.sent).toHaveLength(0);
    expect(second.sent).toHaveLength(0);
  });

  it('revokes the older pairing session when a new one takes its id', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });

    const first = new TestPeer();
    router.register(first, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });
    const second = new TestPeer();
    router.register(second, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

    expect(first.closed).toBe(true);
  });

  it('does not let a superseded host take a room back', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    expect(router.rooms('machine-1')).toEqual(['room-1']);

    // The host goes away and comes back as a new connection.
    router.unregister(host);
    expect(router.rooms('machine-1')).toEqual([]);

    const returning = new TestPeer();
    router.register(returning, { role: 'host', machine: 'machine-1', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-2' });
    expect(router.rooms('machine-1')).toEqual([]);
  });
});

describe('the last host going away', () => {
  it('closes the pairing sessions with it', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });

    const device = new TestPeer();
    const pair = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });
    router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

    router.unregister(host);
    expect(device.closed).toBe(true);
    expect(pair.closed).toBe(true);
  });

  it('leaves the other windows of the machine alone', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });

    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    router.unregister(hostA);
    // The machine is still online — the other window is.
    expect(device.closed).toBe(false);
    expect(router.rooms('machine-1')).toEqual(['room-b']);
  });
});

describe('a room that closes and opens again', () => {
  it('reports the device as leaving and joining again', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });

    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    send(router, device, { op: 'frame', room: 'room-1', ct: 'AAAA' });
    expect(host.sent.filter((e) => e.op === 'deviceJoined')).toHaveLength(1);

    // The window closes the room.
    send(router, host, { op: 'close', room: 'room-1' });
    expect(host.sent.filter((e) => e.op === 'deviceLeft')).toHaveLength(1);

    // The window opens it again, and the device joins again.
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, device, { op: 'frame', room: 'room-1', ct: 'CCCC' });
    expect(host.sent.filter((e) => e.op === 'deviceJoined')).toHaveLength(2);
  });

  it('only lets the host that opened a room close it', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-2' });

    // The second window cannot close the first one's room.
    send(router, hostB, { op: 'close', room: 'room-1' });
    expect(router.rooms('machine-1')).toEqual(['room-1', 'room-2']);
  });
});

describe('the protocol limits', () => {
  it('refuses to open more rooms than the limit allows', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-0' });

    for (let i = 1; i < RELAY_MAX_ROOMS; i++) {
      send(router, host, { op: 'open', machine: 'machine-1', room: `room-${i}` });
    }
    expect(router.rooms('machine-1')).toHaveLength(RELAY_MAX_ROOMS);

    // One beyond the limit is refused.
    send(router, host, { op: 'open', machine: 'machine-1', room: 'one-too-many' });
    expect(router.rooms('machine-1')).toHaveLength(RELAY_MAX_ROOMS);
    expect(router.rooms('machine-1')).not.toContain('one-too-many');
  });

  it('refuses to open more pairing channels than the limit allows', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });

    for (let i = 0; i < RELAY_MAX_PAIRS; i++) {
      send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: `pair-${i}` });
    }
    // One beyond the limit is refused.
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'one-too-many' });
    expect(router.mayConnectPair('machine-1', 'one-too-many')).toBe(false);
    expect(router.mayConnectPair('machine-1', 'pair-0')).toBe(true);
  });
});


describe('two windows of one machine', () => {
  it('sends the traffic of a room to the window that owns it', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostA, { op: 'devices', machine: 'machine-1', devices: ['d1'] });

    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    // A frame for room B goes to the window that owns room B.
    send(router, device, { op: 'frame', room: 'room-b', ct: 'AAAA' });
    const toB = hostB.sent.find((envelope) => envelope.op === 'frame');
    expect(toB).toEqual({ op: 'frame', room: 'room-b', device: 'd1', ct: 'AAAA' });
    expect(hostA.sent.find((envelope) => envelope.op === 'frame')).toBeUndefined();

    // And a frame for room A goes to the other one.
    send(router, device, { op: 'frame', room: 'room-a', ct: 'BBBB' });
    const toA = hostA.sent.find((envelope) => envelope.op === 'frame');
    expect(toA).toEqual({ op: 'frame', room: 'room-a', device: 'd1', ct: 'BBBB' });
  });

  it('hands a room to a newer connection that opens it, and closes the old one', () => {
    // A room id is kept across a window's reconnects, so a newer connection
    // opening a room is that window coming back.
    const router = new RelayRouter();
    const oldHost = new TestPeer();
    const newHost = new TestPeer();
    router.register(oldHost, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, oldHost, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, oldHost, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });
    send(router, device, { op: 'frame', room: 'room-a', ct: 'AAAA' });
    device.sent.length = 0;

    router.register(newHost, { role: 'host', machine: 'machine-1', device: '', pairId: '' });
    send(router, newHost, { op: 'open', machine: 'machine-1', room: 'room-a' });

    expect(router.rooms('machine-1')).toEqual(['room-a']);
    expect(oldHost.closed).toBe(true);
    expect(oldHost.closeCode).toBe(1000);
    // The device saw the room go away and come back.
    const reports = device.sent.filter((envelope) => envelope.op === 'rooms');
    expect(reports[0]).toEqual({ op: 'rooms', rooms: [] });
    expect(reports.at(-1)).toEqual({ op: 'rooms', rooms: ['room-a'] });
    // The device left the room, so its next frame is a join again — to the
    // new connection.
    send(router, device, { op: 'frame', room: 'room-a', ct: 'BBBB' });
    expect(newHost.sent.filter((envelope) => envelope.op !== 'welcome')).toEqual([
      { op: 'deviceJoined', room: 'room-a', device: 'd1' },
      { op: 'frame', room: 'room-a', device: 'd1', ct: 'BBBB' },
    ]);
    // The old connection cannot take it back: it is no longer registered.
    send(router, oldHost, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, device, { op: 'frame', room: 'room-a', ct: 'CCCC' });
    expect(oldHost.sent.find((envelope) => envelope.op === 'frame' && envelope.ct === 'CCCC'))
      .toBeUndefined();
  });

  it('keeps an older connection that still holds another room', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-x' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-a' });

    expect(hostA.closed).toBe(false);
    expect(router.rooms('machine-1').sort()).toEqual(['room-a', 'room-x']);
    // Room A is B's now; room X is still A's.
    send(router, hostA, { op: 'close', room: 'room-a' });
    expect(router.rooms('machine-1').sort()).toEqual(['room-a', 'room-x']);
    send(router, hostA, { op: 'close', room: 'room-x' });
    expect(router.rooms('machine-1')).toEqual(['room-a']);
  });

  it('drops a frame a window sends into a room it does not own', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostA, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    send(router, hostB, { op: 'frame', room: 'room-a', device: 'd1', ct: 'AAAA' });
    expect(device.sent.find((envelope) => envelope.op === 'frame')).toBeUndefined();
    expect(router.stats.framesDropped).toBe(1);

    // Into its own room, it is forwarded.
    send(router, hostB, { op: 'frame', room: 'room-b', device: 'd1', ct: 'BBBB' });
    expect(device.sent.find((envelope) => envelope.op === 'frame')).toEqual({
      op: 'frame',
      room: 'room-b',
      device: 'd1',
      ct: 'BBBB',
    });
  });

  it('sends a pairing frame to the window that opened the channel', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostB, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });

    const pair = new TestPeer();
    router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

    send(router, pair, { op: 'pairFrame', pairId: 'pair-1', ct: 'AAAA' });
    expect(hostB.sent.find((envelope) => envelope.op === 'pairFrame')).toBeDefined();
    expect(hostA.sent.find((envelope) => envelope.op === 'pairFrame')).toBeUndefined();
  });

  it('does not let a second window take over a pairing channel', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostA, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });

    // The second window cannot take the channel over...
    send(router, hostB, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });

    // ...nor close it.
    send(router, hostB, { op: 'pairClose', pairId: 'pair-1' });
    expect(router.mayConnectPair('machine-1', 'pair-1')).toBe(true);

    // The window that opened it still can.
    send(router, hostA, { op: 'pairClose', pairId: 'pair-1' });
    expect(router.mayConnectPair('machine-1', 'pair-1')).toBe(false);
  });

  it('drops a pairing frame a window sends on a channel it does not own', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostA, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    const pair = new TestPeer();
    router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

    send(router, hostB, { op: 'pairFrame', pairId: 'pair-1', ct: 'AAAA' });
    expect(pair.sent).toEqual([]);

    send(router, hostA, { op: 'pairFrame', pairId: 'pair-1', ct: 'BBBB' });
    expect(pair.sent).toEqual([{ op: 'pairFrame', pairId: 'pair-1', ct: 'BBBB' }]);
  });

  it('drops a pairing frame sent over a device connection', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    send(router, device, { op: 'pairFrame', pairId: 'pair-1', ct: 'AAAA' });
    expect(host.sent.find((envelope) => envelope.op === 'pairFrame')).toBeUndefined();
    expect(router.stats.framesMalformed).toBe(1);
  });

  it('refuses a pairing frame for another channel', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-2' });

    const pair = new TestPeer();
    router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

    // The socket was admitted for pair-1 and may not send for pair-2.
    send(router, pair, { op: 'pairFrame', pairId: 'pair-2', ct: 'AAAA' });
    expect(host.sent.find((envelope) => envelope.op === 'pairFrame')).toBeUndefined();
  });
});

describe('a device that is unpaired', () => {
  it('loses its connection when it is dropped from the allow-list', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1', 'd2'] });

    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });

    // The host drops it from the list.
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d2'] });
    expect(device.closed).toBe(true);
    expect(device.closeCode).toBe(RELAY_CLOSE_NOT_PAIRED);
    expect(router.connectedDevices('machine-1')).not.toContain('d1');

    // And it cannot send anything any more.
    device.sent.length = 0;
    send(router, device, { op: 'frame', room: 'room-1', ct: 'AAAA' });
    expect(device.sent).toHaveLength(0);
  });

  it('is refused at the door when it is not on the list', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: [] });
    expect(router.mayConnectDevice('machine-1', 'd1')).toBe(false);
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('not-paired');
  });
});

describe('why a phone is refused', () => {
  it('says offline with no window, and until the window announces its devices', () => {
    const router = new RelayRouter();
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('offline');

    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    // The window is online but has not said who may connect.
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('offline');

    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('ok');
    expect(router.deviceAdmission('machine-1', 'd2')).toBe('not-paired');
  });

  it('is not ready once the window that announced leaves, though another window stays', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: 'machine-1', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostA, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('ok');

    // A leaves. B is online but has said nothing about the devices.
    router.unregister(hostA);
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('offline');
    expect(router.deviceAdmission('machine-1', 'stranger')).toBe('offline');

    send(router, hostB, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('ok');
    expect(router.deviceAdmission('machine-1', 'stranger')).toBe('not-paired');
  });

  it('does not let a reconnected window inherit the readiness of the connection it replaced', () => {
    const router = new RelayRouter();
    const oldHost = new TestPeer();
    router.register(oldHost, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, oldHost, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, oldHost, { op: 'devices', machine: 'machine-1', devices: ['d1', 'd2'] });

    // The window comes back and takes its room over; the old connection is
    // closed. Its list may be out of date — say d2 was unpaired while the
    // window was cut off — so nothing is admitted on it.
    const newHost = new TestPeer();
    router.register(newHost, { role: 'host', machine: 'machine-1', device: '', pairId: '' });
    send(router, newHost, { op: 'open', machine: 'machine-1', room: 'room-a' });
    expect(oldHost.closed).toBe(true);
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('offline');
    expect(router.deviceAdmission('machine-1', 'd2')).toBe('offline');

    send(router, newHost, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('ok');
    expect(router.deviceAdmission('machine-1', 'd2')).toBe('not-paired');
  });

  it('stays ready while another window that announced is still connected', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostA, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    send(router, hostB, { op: 'devices', machine: 'machine-1', devices: ['d1'] });

    router.unregister(hostA);
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('ok');
  });

  it('keeps the latest list when its announcer leaves and another announcer stays', () => {
    // The list is the machine's: every window announces the same one from
    // the shared secret storage, so two different lists mean one window has
    // not caught up. The latest is the newer truth, and it is not rolled back
    // to the older window's list — that could readmit an unpaired device.
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostA, { op: 'devices', machine: 'machine-1', devices: ['device-a'] });
    send(router, hostB, { op: 'devices', machine: 'machine-1', devices: ['device-b'] });

    router.unregister(hostB);
    // A has announced and is still connected: the machine is ready, and the
    // list is B's — the latest.
    expect(router.deviceAdmission('machine-1', 'device-b')).toBe('ok');
    expect(router.deviceAdmission('machine-1', 'device-a')).toBe('not-paired');

    // When A announces again, its list is the latest.
    send(router, hostA, { op: 'devices', machine: 'machine-1', devices: ['device-a'] });
    expect(router.deviceAdmission('machine-1', 'device-a')).toBe('ok');
    expect(router.deviceAdmission('machine-1', 'device-b')).toBe('not-paired');
  });

  it('ignores a stored announcer that is no longer connected', () => {
    // After a hibernation the stored announcers are only as current as the
    // last write; a host id with no live connection must not make the
    // machine look ready.
    const router = new RelayRouter();
    router.restoreMachineState('machine-1', {
      allowedDevices: ['d1'],
      announcers: ['host-gone'],
      announcedPairs: [],
      pairOwners: {},
    });
    const host = new TestPeer();
    router.register(host, {
      role: 'host',
      machine: 'machine-1',
      device: '',
      pairId: '',
      hostId: 'host-here',
      restored: { ownRooms: ['room-1'] },
    });
    expect(router.deviceAdmission('machine-1', 'd1')).toBe('offline');
  });

  it('ignores a stored pairing channel whose window is no longer connected', () => {
    // The same staleness as the announcers: a channel restored from storage
    // whose window did not come back has nobody to pair with.
    const router = new RelayRouter();
    router.restoreMachineState('machine-1', {
      allowedDevices: [],
      announcers: [],
      announcedPairs: ['pair-1'],
      pairOwners: { 'pair-1': 'host-gone' },
    });
    const host = new TestPeer();
    router.register(host, {
      role: 'host',
      machine: 'machine-1',
      device: '',
      pairId: '',
      hostId: 'host-here',
      restored: { ownRooms: ['room-1'] },
    });
    expect(router.pairAdmission('machine-1', 'pair-1')).toBe('unknown');
  });

  it('says whether a pairing channel is unknown or the machine offline', () => {
    const router = new RelayRouter();
    expect(router.pairAdmission('machine-1', 'pair-1')).toBe('offline');
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    expect(router.pairAdmission('machine-1', 'pair-1')).toBe('unknown');
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    expect(router.pairAdmission('machine-1', 'pair-1')).toBe('ok');
  });

  it('closes the phones with the matching code when the last window leaves', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });
    const pair = new TestPeer();
    router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

    router.unregister(host);
    expect(device.closeCode).toBe(RELAY_CLOSE_MACHINE_OFFLINE);
    // The pairing channel went with the window that showed its code.
    expect(pair.closeCode).toBe(RELAY_CLOSE_UNKNOWN_PAIRING);
  });

  it('closes a pairing session as unknown when its window leaves and others stay', () => {
    const router = new RelayRouter();
    const hostA = new TestPeer();
    const hostB = new TestPeer();
    router.register(hostA, { role: 'host', machine: '', device: '', pairId: '' });
    router.register(hostB, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, hostA, { op: 'open', machine: 'machine-1', room: 'room-a' });
    send(router, hostB, { op: 'open', machine: 'machine-1', room: 'room-b' });
    send(router, hostA, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    const pair = new TestPeer();
    router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });

    router.unregister(hostA);
    expect(pair.closeCode).toBe(RELAY_CLOSE_UNKNOWN_PAIRING);
  });
});

describe('the greeting', () => {
  it('greets a new host with the revision, before anything else', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: 'machine-1', device: '', pairId: '' });
    expect(host.sent).toEqual([{ op: 'welcome', rev: RELAY_REVISION }]);
  });

  it('does not greet a host restored after a hibernation', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, {
      role: 'host',
      machine: 'machine-1',
      device: '',
      pairId: '',
      hostId: 'host-x',
      restored: { ownRooms: ['room-1'] },
    });
    expect(host.sent).toEqual([]);
  });

  it('greets nobody but hosts', () => {
    const router = new RelayRouter();
    const host = new TestPeer();
    router.register(host, { role: 'host', machine: '', device: '', pairId: '' });
    send(router, host, { op: 'open', machine: 'machine-1', room: 'room-1' });
    send(router, host, { op: 'devices', machine: 'machine-1', devices: ['d1'] });
    send(router, host, { op: 'pairOpen', machine: 'machine-1', pairId: 'pair-1' });
    const device = new TestPeer();
    router.register(device, { role: 'device', machine: 'machine-1', device: 'd1', pairId: '' });
    const pair = new TestPeer();
    router.register(pair, { role: 'pair', machine: 'machine-1', device: '', pairId: 'pair-1' });
    expect(device.sent.find((envelope) => envelope.op === 'welcome')).toBeUndefined();
    expect(pair.sent).toEqual([]);
  });
});
