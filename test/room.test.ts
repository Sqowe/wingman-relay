/**
 * The Cloudflare Durable Object's tests.
 *
 * These drive the real {@link MachineRoomCore} over a fake Durable Object
 * context — the same shape the shared suite uses, but with the cases that
 * only mean something for this target: waking up after a hibernation, and
 * refusing a request for another machine.
 */

import { describe, expect, it } from 'vitest';
import {
  MachineRoomCore,
  PAGE_FRAME_POLICY,
  serveStatic,
  serveVersion,
  type AssetFetcher,
  type RoomContext,
} from '../src/cf/room.js';
import type { SessionSocket, SessionStorage } from '../src/cf/session.js';
import { LOADER_VERSION_UNKNOWN, RELAY_VERSION } from '../src/core/version.js';
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  RELAY_REVISION,
  decodeRelayEnvelope,
  type RelayEnvelope,
} from '@sqowe/remote-protocol/envelope';

const MACHINE = 'machine-1';
const TOKEN = 'relay-token-for-tests';

/** A socket, in memory, with an attachment that survives a hibernation. */
class FakeSocket implements SessionSocket {
  public closed = false;
  public received: RelayEnvelope[] = [];
  private _attachment: unknown;

  public send(data: string): void {
    const parsed = decodeRelayEnvelope(data);
    if (parsed.ok) this.received.push(parsed.envelope);
  }

  public close(): void {
    this.closed = true;
  }

  public serializeAttachment(state: unknown): void {
    this._attachment = state;
  }

  public deserializeAttachment(): unknown {
    return this._attachment;
  }

  /** The attachment this socket carries. */
  public get attachment(): unknown {
    return this._attachment;
  }
}

/** A Durable Object's key-value storage, in memory. */
class FakeStorage implements SessionStorage {
  private readonly _values = new Map<string, unknown>();
  /** How many times the state was written — the hot path's cost. */
  public puts = 0;
  /** How many times the state was deleted. */
  public deletes = 0;
  /** When set, a write waits for this promise before it completes. */
  public gate: Promise<void> | undefined;

  public async get<T>(key: string): Promise<T | undefined> {
    return this._values.get(key) as T | undefined;
  }

  public async put<T>(key: string, value: T): Promise<void> {
    this.puts++;
    if (this.gate) await this.gate;
    this._values.set(key, value);
  }

  public async delete(key: string): Promise<void> {
    this.deletes++;
    if (this.gate) await this.gate;
    this._values.delete(key);
  }
}

/** A Durable Object context, in memory. */
class FakeContext implements RoomContext {
  public readonly sockets: FakeSocket[] = [];
  /** The object's storage — it survives a hibernation too. */
  public readonly storage = new FakeStorage();
  /** The phones refused with a close code, in order. */
  public readonly refusals: Array<{ code: number; reason: string }> = [];

  public acceptWebSocket(): { response: Response; socket: SessionSocket } {
    const socket = new FakeSocket();
    this.sockets.push(socket);
    return { response: new Response(null), socket };
  }

  public refuseWebSocket(code: number, reason: string): Response {
    this.refusals.push({ code, reason });
    // The real Worker answers 101 and closes at once; `Response` does not
    // allow 101, and a non-OK status keeps a test that expected admission
    // from passing on a refusal.
    return new Response(null, { status: 499 });
  }

  public getWebSockets(): SessionSocket[] {
    return this.sockets;
  }
}

/** A request for an upgrade. */
function upgradeRequest(path: string, query: Record<string, string>, token = TOKEN): Request {
  const search = new URLSearchParams(query);
  return new Request(`https://relay.example${path}?${search.toString()}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

describe('MachineRoomCore', () => {
  it('accepts a host that presents the token', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    const response = await core.fetch(
      upgradeRequest('/ws/v1/host', { machine: MACHINE }),
    );
    expect(response.ok).toBe(true);
    expect(core.machine).toBe(MACHINE);
  });

  it('refuses a host with the wrong token', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    const response = await core.fetch(
      upgradeRequest('/ws/v1/host', { machine: MACHINE }, 'wrong'),
    );
    expect(response.status).toBe(401);
  });

  it('refuses a request without a machine', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    const response = await core.fetch(upgradeRequest('/ws/v1/host', {}));
    expect(response.status).toBe(400);
  });

  it('refuses a request for another machine', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const response = await core.fetch(upgradeRequest('/ws/v1/host', { machine: 'machine-2' }));
    expect(response.status).toBe(409);
  });

  it('refuses a device the host has not announced, with a close code', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    const host = await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    expect(host.ok).toBe(true);

    // Before the host has said who may connect, the machine is not ready.
    await core.fetch(upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'stranger' }));
    expect(context.refusals.at(-1)).toEqual({
      code: RELAY_CLOSE_MACHINE_OFFLINE,
      reason: 'machine offline',
    });

    // Once it has, a device not on the list is not paired.
    await core.webSocketMessage(
      context.sockets[0],
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );
    const response = await core.fetch(
      upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'stranger' }),
    );
    expect(response.ok).toBe(false);
    expect(context.refusals.at(-1)).toEqual({ code: RELAY_CLOSE_NOT_PAIRED, reason: 'not paired' });
    // A refused phone never becomes one of the object's sockets.
    expect(context.sockets).toHaveLength(1);
  });

  it('refuses a pairing session for a channel that is not open, with a close code', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/pair', { machine: MACHINE, pair: 'p1' }));
    expect(context.refusals.at(-1)).toEqual({
      code: RELAY_CLOSE_MACHINE_OFFLINE,
      reason: 'machine offline',
    });

    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    await core.fetch(upgradeRequest('/ws/v1/pair', { machine: MACHINE, pair: 'p1' }));
    expect(context.refusals.at(-1)).toEqual({
      code: RELAY_CLOSE_UNKNOWN_PAIRING,
      reason: 'unknown pairing channel',
    });
  });

  it('remembers across a hibernation that the devices were announced', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    await core.webSocketMessage(
      context.sockets[0],
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: [] }),
    );

    // The object wakes with no memory: an empty list that was announced is
    // still "no devices", not "not said yet".
    const woken = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await woken.fetch(upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'd1' }));
    expect(context.refusals.at(-1)?.code).toBe(RELAY_CLOSE_NOT_PAIRED);
  });

  it('admits a device the host has announced', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    const host = await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];
    expect(host.ok).toBe(true);

    // The host announces its device.
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    const response = await core.fetch(
      upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'd1' }),
    );
    expect(response.ok).toBe(true);
  });

  it('admits a device that reconnects after the object woke up', async () => {
    const context = new FakeContext();
    let core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });

    const host = await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    expect(host.ok).toBe(true);
    const hostSocket = context.sockets[0];
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );

    // The object is evicted from memory and comes back — the sockets and
    // their attachments are all that is left.
    core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });

    const response = await core.fetch(
      upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'd1' }),
    );
    expect(response.ok).toBe(true);
  });

  it('restores the machine id from the attachments', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));

    // A fresh core knows nothing — the machine comes from the attachments.
    const woken = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await woken.webSocketMessage(context.sockets[0], JSON.stringify({ op: 'catchup' }));
    expect(woken.machine).toBe(MACHINE);
  });

  it('keeps the attachment of the host to its own state', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];

    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    // The attachment holds only what is about *this* socket: its role, its
    // ids, and the rooms **it** opened. The machine's shared state is in the
    // Durable Object's storage — it does not fit in an attachment, and two
    // windows would otherwise claim each other's rooms.
    const attachment = hostSocket.attachment as {
      role: string;
      machine: string;
      hostId?: string;
      ownRooms?: string[];
      machineRooms?: string[];
      allowedDevices?: string[];
    };
    expect(attachment.role).toBe('host');
    expect(attachment.machine).toBe(MACHINE);
    expect(attachment.hostId).toBeTruthy();
    expect(attachment.ownRooms).toEqual(['room-1']);
    expect(attachment.machineRooms).toBeUndefined();
    expect(attachment.allowedDevices).toBeUndefined();

    // The shared state is in the storage.
    const shared = (await context.storage.get<{
      allowedDevices: string[];
      announcedPairs: string[];
    }>('machine-state')) ?? { allowedDevices: [], announcedPairs: [] };
    expect(shared.allowedDevices).toEqual(['d1']);
  });

  it('reports a device that leaves after the object woke up', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    const device = await core.fetch(
      upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'd1' }),
    );
    expect(device.ok).toBe(true);
    const deviceSocket = context.sockets[1];
    await core.webSocketMessage(
      deviceSocket,
      JSON.stringify({ op: 'frame', room: 'room-1', ct: 'AAAA' }),
    );

    // The object is evicted, and the device disconnects while it is asleep.
    const woken = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await woken.webSocketClose(deviceSocket);

    // The host is told the device left.
    const left = hostSocket.received.find((envelope) => envelope.op === 'deviceLeft');
    expect(left).toEqual({ op: 'deviceLeft', room: 'room-1', device: 'd1' });
  });

  it('restores the rooms before a device is told about them', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    // The object is evicted and comes back.
    const woken = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    const device = await woken.fetch(
      upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'd1' }),
    );
    expect(device.ok).toBe(true);

    // The device is told the machine's rooms — the restored ones, not an
    // empty list.
    const deviceSocket = context.sockets[1];
    const rooms = deviceSocket.received.find((envelope) => envelope.op === 'rooms');
    expect(rooms).toEqual({ op: 'rooms', rooms: ['room-1'] });
  });

  it('delivers a frame to the device that sent one', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    const device = await core.fetch(
      upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'd1' }),
    );
    expect(device.ok).toBe(true);
    const deviceSocket = context.sockets[1];

    await core.webSocketMessage(
      deviceSocket,
      JSON.stringify({ op: 'frame', room: 'room-1', ct: 'AAAA' }),
    );

    const forwarded = hostSocket.received.find((envelope) => envelope.op === 'frame');
    expect(forwarded).toEqual({ op: 'frame', room: 'room-1', device: 'd1', ct: 'AAAA' });
  });
});


describe('the Durable Object storage', () => {
  it('writes the machine state only when it changed', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    const device = await core.fetch(
      upgradeRequest('/ws/v1/device', { machine: MACHINE, device: 'd1' }),
    );
    expect(device.ok).toBe(true);
    const deviceSocket = context.sockets[1];

    // The first frame joins the room — that *is* a change of state, and it
    // is written.
    await core.webSocketMessage(
      deviceSocket,
      JSON.stringify({ op: 'frame', room: 'room-1', ct: 'AAAA' }),
    );
    const writesAfterJoining = context.storage.puts;

    // The next frame changes nothing, so nothing is written for it.
    await core.webSocketMessage(
      deviceSocket,
      JSON.stringify({ op: 'frame', room: 'room-1', ct: 'BBBB' }),
    );
    expect(context.storage.puts).toBe(writesAfterJoining);
  });

  it('waits for the write before it returns', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];

    // A write that does not finish on its own.
    let release = (): void => {};
    context.storage.gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const pending = core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );

    // The call has not returned — the state is not on disk yet.
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);

    release();
    await pending;
    expect(settled).toBe(true);
  });

  it('clears the stored state when the last window goes away', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    const stored = await context.storage.get<{ allowedDevices: string[] }>('machine-state');
    expect(stored?.allowedDevices).toEqual(['d1']);

    // The last window closes.
    await core.webSocketClose(hostSocket);

    // The stored state is gone, so a hibernation cannot restore it.
    expect(context.storage.deletes).toBeGreaterThan(0);
    const after = await context.storage.get<{ allowedDevices: string[] }>('machine-state');
    expect(after).toBeUndefined();
  });

  it('refuses a message that is too big before it is parsed', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];

    // A message well beyond the wire limit.
    await core.webSocketMessage(hostSocket, 'x'.repeat(2_000_000));
    expect(hostSocket.closed).toBe(true);
  });
});

describe('restored host ids', () => {
  it('does not collide with a new host after a hibernation', async () => {
    const context = new FakeContext();
    const core = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await core.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    const hostSocket = context.sockets[0];
    await core.webSocketMessage(
      hostSocket,
      JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }),
    );

    // The object is evicted and comes back.
    const woken = new MachineRoomCore(context, { RELAY_TOKEN: TOKEN });
    await woken.webSocketMessage(
      context.sockets[0],
      JSON.stringify({ op: 'devices', machine: MACHINE, devices: ['d1'] }),
    );

    // A second window of the same machine connects.
    const second = await woken.fetch(upgradeRequest('/ws/v1/host', { machine: MACHINE }));
    expect(second.ok).toBe(true);
    const secondSocket = context.sockets[1];

    const firstId = (context.sockets[0].attachment as { hostId?: string }).hostId;
    const secondId = (secondSocket.attachment as { hostId?: string }).hostId;
    expect(firstId).toBeTruthy();
    expect(secondId).toBeTruthy();
    expect(secondId).not.toBe(firstId);
  });
});

/** Static assets, in memory: they remember what they were asked for. */
class FakeAssets implements AssetFetcher {
  public readonly asked: string[] = [];
  /** The responses the assets gave, as they gave them. */
  public readonly given: Response[] = [];

  constructor(private readonly _answer: () => Response) {}

  public async fetch(request: Request): Promise<Response> {
    this.asked.push(new URL(request.url).pathname);
    const response = this._answer();
    this.given.push(response);
    return response;
  }
}

describe('the phone page', () => {
  const page = () =>
    new Response('the phone page', {
      status: 200,
      headers: { 'Content-Type': 'text/html', ETag: '"v1"' },
    });

  it('asks the assets for the page when the pairing link opens /pair', async () => {
    // The QR code points at /pair, and the assets hold no file of that name.
    // The page is index.html, which the assets serve at `/` — `/index.html`
    // would be answered with a redirect.
    const assets = new FakeAssets(page);
    const response = await serveStatic(new Request('https://relay.example/pair'), assets);
    expect(assets.asked).toEqual(['/']);
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('the phone page');
  });

  it('passes every other path to the assets unchanged', async () => {
    const assets = new FakeAssets(page);
    for (const requested of ['/', '/loader.js', '/sw.js', '/pair/', '/nope']) {
      await serveStatic(new Request(`https://relay.example${requested}`), assets);
    }
    expect(assets.asked).toEqual(['/', '/loader.js', '/sw.js', '/pair/', '/nope']);
  });

  it('forbids other sites to frame what it serves, and keeps the rest of the response', async () => {
    const assets = new FakeAssets(
      () => new Response('missing', { status: 404, headers: { ETag: '"v1"' } }),
    );
    const response = await serveStatic(new Request('https://relay.example/nope'), assets);
    expect(PAGE_FRAME_POLICY).toBe("frame-ancestors 'none'");
    expect(response.headers.get('content-security-policy')).toBe(PAGE_FRAME_POLICY);
    expect(response.status).toBe(404);
    expect(response.headers.get('etag')).toBe('"v1"');
    expect(await response.text()).toBe('missing');
    // The assets' own response is copied, not changed: in the Workers runtime
    // its headers cannot be changed at all.
    expect(assets.given[0].headers.get('content-security-policy')).toBeNull();
  });

  it('says so when the static assets binding is missing', async () => {
    const response = await serveStatic(new Request('https://relay.example/pair'), undefined);
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('ASSETS');
    expect(response.headers.get('content-security-policy')).toBe(PAGE_FRAME_POLICY);
  });
});

describe('the version', () => {
  const record = 'loader 7\ninstalled 2026-12-12\nfiles index.html, loader.js\n';

  it('asks the assets for the loader record, and reports what it says', async () => {
    const assets = new FakeAssets(() => new Response(record, { status: 200 }));
    const response = await serveVersion(new Request('https://relay.example/version'), assets);
    // The record is the file `VERSION` in the loader directory — `/version`
    // is a path of the relay's own, and the two do not collide.
    expect(assets.asked).toEqual(['/VERSION']);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json');
    expect(await response.json()).toEqual({
      relay: RELAY_VERSION,
      loader: '7',
      revision: RELAY_REVISION,
    });
  });

  it('forbids other sites to frame the answer', async () => {
    const assets = new FakeAssets(() => new Response(record, { status: 200 }));
    const response = await serveVersion(new Request('https://relay.example/version'), assets);
    expect(response.headers.get('content-security-policy')).toBe(PAGE_FRAME_POLICY);
  });

  it('says the loader is unknown when the assets hold no record', async () => {
    const assets = new FakeAssets(() => new Response('missing', { status: 404 }));
    const response = await serveVersion(new Request('https://relay.example/version'), assets);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { loader: string }).loader).toBe(LOADER_VERSION_UNKNOWN);
  });

  it('says the loader is unknown when the assets cannot be asked', async () => {
    const assets = new FakeAssets(() => {
      throw new Error('the assets are not there');
    });
    const response = await serveVersion(new Request('https://relay.example/version'), assets);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { loader: string }).loader).toBe(LOADER_VERSION_UNKNOWN);
  });

  it('answers even when the static assets binding is missing', async () => {
    const response = await serveVersion(new Request('https://relay.example/version'), undefined);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { loader: string }).loader).toBe(LOADER_VERSION_UNKNOWN);
  });
});
