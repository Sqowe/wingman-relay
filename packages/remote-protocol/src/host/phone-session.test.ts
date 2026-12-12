/**
 * The phone's session with a window, played by the phone's own code against
 * the real host.
 *
 * `remote-device-client.test.ts` runs the phone's client against a host made
 * by hand, and `device-session.unit.test.ts` runs the host's session against
 * a phone made by hand. This file runs the two real halves against each other
 * over the mock relay — what a host app has when it puts a `DeviceSession` on
 * a `RemoteSession` and a phone connects.
 *
 * The hub here is the smallest there is: one session per phone, made on the
 * phone's first frame and forgotten when it ends. That is what Sqowe Pilot's
 * `PhoneSessions` and Sqowe Wingman's `ViewHub` do around the kit's session,
 * and what makes a closed session hang the phone — its connection to the relay
 * stays, and its next frame reaches a host that has forgotten the key.
 */

import { webcrypto } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { MockRelay } from '../testing/mock-relay.js';
import { testPhoneSockets, type TestPhoneSockets } from '../testing/test-phone-socket.js';
import { RemoteSession } from './remote-session.js';
import { DeviceSession } from './device-session.js';
import { DeviceClient, type RoomInfo } from '../remote-device-client.js';
import { relayWebSocketBase } from '../remote-phone-link.js';
import { base64Encode, utf8, type RemoteCrypto } from '../remote-crypto.js';
import type { RemoteInnerMessage } from '../remote-messages.js';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const ROOM = 'room-1';
const DEVICE = 'device-1';
const DEVICE_KEY = new Uint8Array(32).fill(9);
const BUNDLE = {
  version: '0.4.7',
  hash: 'a'.repeat(64),
  bytes: 2,
  data: base64Encode(utf8('{}')),
};

let relay: MockRelay | undefined;
let session: RemoteSession | undefined;
let sockets: TestPhoneSockets | undefined;
const clients: DeviceClient[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) client.stop();
  sockets?.closeAll();
  sockets = undefined;
  session?.dispose();
  session = undefined;
  await relay?.stop();
  relay = undefined;
});

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

/** What a host app keeps around the kit's session: one per connected phone. */
class TestHub {
  private readonly _phones = new Map<string, DeviceSession>();
  /** How many handshakes the phones started. */
  public handshakes = 0;
  /** What the phones sent the host, in the order it arrived. */
  public readonly heard: RemoteInnerMessage[] = [];

  constructor(private readonly _send: (device: string, ct: string) => boolean) {}

  /** How many phones the hub holds a session for. */
  public get size(): number {
    return this._phones.size;
  }

  /** A frame arrived from a phone: its session is made on the first one. */
  public onFrame(device: string, ct: string): void {
    let phone = this._phones.get(device);
    if (!phone) {
      phone = this._make(device);
      this._phones.set(device, phone);
    }
    void phone.onFrame(ct);
  }

  /** The app closes a phone's session — as Pilot's PhoneHub does. */
  public close(device: string, reason: string): void {
    this._phones.get(device)?.close(reason);
  }

  private _make(device: string): DeviceSession {
    const phone: DeviceSession = new DeviceSession({
      crypto,
      deviceId: device,
      deviceKey: DEVICE_KEY,
      room: ROOM,
      roomName: () => 'a folder',
      version: '0.4.7',
      appName: 'Sqowe Pilot',
      send: (ct) => this._send(device, ct),
      ui: { getBundle: async () => BUNDLE },
      events: {
        onHandshake: () => {
          this.handshakes += 1;
        },
        onMessage: (message) => {
          this.heard.push(message);
        },
        // The phone is forgotten when its session ends — its connection to
        // the relay stays, so its next frame starts a session without a key.
        onClosed: () => {
          if (this._phones.get(device) === phone) this._phones.delete(device);
        },
      },
    });
    return phone;
  }
}

/** The host: a real session at the mock relay, with the hub on it. */
async function startHost(): Promise<TestHub> {
  relay = await MockRelay.start({ token: TOKEN });
  let hub: TestHub | undefined;
  session = new RemoteSession({
    machineId: MACHINE,
    relayUrl: relay.httpBaseUrl,
    token: TOKEN,
    roomId: ROOM,
    devices: () => [DEVICE],
    backoffBaseMs: 20,
    backoffCapMs: 60,
    random: () => 0.5,
    events: {
      onFrame: (_room, device, ct) => {
        if (device) hub?.onFrame(device, ct);
      },
    },
  });
  hub = new TestHub((device, ct) => session?.sendFrame(device, ct) ?? false);
  session.start();
  await waitUntil(() => relay?.hasRoom(MACHINE, ROOM) === true, 'the room');
  return hub;
}

/** The phone: the real client, over a real socket at the mock relay. */
function startPhone(loaderVersion: string): {
  client: DeviceClient;
  rooms: () => RoomInfo[];
  /** Every state the room went through, in order. */
  history: string[];
  /** What the page was handed that the client does not handle itself. */
  other: Array<Record<string, unknown>>;
} {
  const relayBase = relayWebSocketBase(relay!.httpBaseUrl);
  if (!relayBase) throw new Error('the relay is not a page\'s origin');
  sockets ??= testPhoneSockets();
  let rooms: RoomInfo[] = [];
  const history: string[] = [];
  const other: Array<Record<string, unknown>> = [];
  const client = new DeviceClient({
    crypto,
    connect: sockets.connect,
    relayBase,
    machine: MACHINE,
    deviceId: DEVICE,
    deviceKey: DEVICE_KEY,
    loaderVersion,
    cachedUi: async () => BUNDLE.hash,
    keepBundle: async () => true,
    visible: true,
    roomRetryMs: 50,
    roomRetryCapMs: 100,
    random: () => 0,
    events: {
      onRooms: (list) => {
        rooms = list.slice();
        const state = list[0]?.state;
        if (state && history[history.length - 1] !== state) history.push(state);
      },
      onOther: (_room, message) => other.push(message),
    },
  });
  clients.push(client);
  client.start();
  return { client, rooms: () => rooms, history, other };
}

describe('a session the computer closes', () => {
  it('is told to the phone, which greets the room again and is ready', async () => {
    const hub = await startHost();
    const phone = startPhone('3');
    await waitUntil(() => phone.rooms()[0]?.state === 'ready', 'the room');
    expect(hub.handshakes).toBe(1);

    hub.close(DEVICE, 'the phone could not keep up');

    // Bounded: the phone is told at once, and the room's own wait before it
    // greets again is short here.
    await waitUntil(
      () => hub.handshakes === 2 && phone.rooms()[0]?.state === 'ready',
      'the room to be ready again',
    );
    // It was told in between: the room failed, and came back.
    expect(phone.history).toContain('failed');
    expect(phone.history.filter((state) => state === 'ready')).toHaveLength(2);
    // The notice is the loader's own business — the page's UI is not told.
    expect(phone.other).toEqual([]);

    // And the new session carries what the phone sends.
    expect(await phone.client.sendClient(ROOM, { type: 'abortTurn' })).toBe(true);
    await waitUntil(
      () => hub.heard.some((message) => message.t === 'clientMessage'),
      'the request to arrive',
    );
  });

  it('is not told to an older loader, which is not broken by it', async () => {
    const hub = await startHost();
    const phone = startPhone('2');
    await waitUntil(() => phone.rooms()[0]?.state === 'ready', 'the room');

    hub.close(DEVICE, 'the phone could not keep up');
    // Nothing is sent: give the relay and both ends time to deliver, so that
    // a notice that should not exist would have arrived.
    await sleep(300);

    expect(phone.rooms()[0]?.state).toBe('ready');
    expect(phone.other).toEqual([]);
    expect(hub.handshakes).toBe(1);
    // The host has forgotten the phone, as it does today.
    expect(hub.size).toBe(0);
    // And the phone's connection to the relay is still up.
    expect(relay?.connectedDevices(MACHINE)).toContain(DEVICE);
  });
});
