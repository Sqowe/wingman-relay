/**
 * The test harnesses for the relay's two targets — and for the mock relay.
 *
 * All three expose the same interface, so one suite can be run against each
 * — see `test/suite.ts`.
 *
 * The Cloudflare harness drives the **real** {@link MachineRoomCore} over a
 * fake Durable Object context, not the routing core directly: that way the
 * suite covers the dispatch, the socket identity and the restore-before-
 * admission behaviour, which is where the interesting failures live.
 *
 * The mock relay is the test double a host app's own tests run against
 * (`@sqowe/remote-protocol/testing`). It claims to enforce the real relay's
 * rules, so it is held to the same suite: a host tested against it is tested
 * against the relay it will meet.
 */

import { WebSocket } from 'ws';
import { RelayServer } from '../src/node/server.js';
import { MachineRoomCore, type RoomContext } from '../src/cf/room.js';
import type { SessionSocket, SessionStorage } from '../src/cf/session.js';
import { decodeRelayEnvelope, type RelayEnvelope } from '@sqowe/remote-protocol/envelope';
import { MockRelay } from '@sqowe/remote-protocol/testing';

/** A connected peer, seen by the tests. */
export interface TestPeer {
  /** The envelopes this peer has received, oldest first. */
  received(): RelayEnvelope[];
  /** Wait for the next envelope. */
  next(timeoutMs?: number): Promise<RelayEnvelope>;
  /** Send an envelope. */
  send(envelope: RelayEnvelope): void;
  /** Close the connection. */
  close(): void;
  /** True when the peer has been closed. */
  isClosed(): boolean;
  /** The close code the relay sent, once it closed the connection. */
  closeCode(): number | undefined;
  /**
   * Wait for the connection to close, and say with which code.
   *
   * A phone that may not connect is accepted and closed at once with a code,
   * so "the connection opened" is not "the relay admitted it". Resolves to
   * `undefined` when the connection is still open after the timeout.
   */
  waitClose(timeoutMs?: number): Promise<number | undefined>;
}

/** Poll until a peer is closed, and return its close code. */
async function pollClose(peer: TestPeer, timeoutMs: number): Promise<number | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (peer.isClosed()) return peer.closeCode();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return peer.isClosed() ? peer.closeCode() : undefined;
}

/** A running relay, whichever target it is. */
export interface RelayHarness {
  /** The token the host must present. */
  readonly token: string;
  /** Connect a host. A wrong token makes the connection fail. */
  connectHost(token?: string): Promise<TestPeer>;
  /** Connect a device. */
  connectDevice(machine: string, device: string): Promise<TestPeer>;
  /** Connect a pairing session. */
  connectPair(machine: string, pairId: string): Promise<TestPeer>;
  /**
   * Simulate a hibernation: the object is evicted from memory and comes
   * back with only its sockets and their attachments.
   */
  simulateWake?(): Promise<void>;
  /** Stop the relay. */
  close(): Promise<void>;
}

/** A peer backed by a `ws` socket. */
class SocketPeer implements TestPeer {
  private readonly _queue: RelayEnvelope[] = [];
  private readonly _waiters: Array<(envelope: RelayEnvelope) => void> = [];
  private _closed = false;
  private _closeCode: number | undefined;

  constructor(private readonly _socket: WebSocket) {
    this._socket.on('message', (data: Buffer) => {
      const parsed = decodeRelayEnvelope(data.toString('utf8'));
      if (!parsed.ok) return;
      this._push(parsed.envelope);
    });
    this._socket.on('close', (code: number) => {
      this._closed = true;
      this._closeCode = code;
    });
  }

  public closeCode(): number | undefined {
    return this._closeCode;
  }

  public waitClose(timeoutMs = 2000): Promise<number | undefined> {
    return pollClose(this, timeoutMs);
  }

  private _push(envelope: RelayEnvelope): void {
    const waiter = this._waiters.shift();
    if (waiter) waiter(envelope);
    else this._queue.push(envelope);
  }

  public received(): RelayEnvelope[] {
    return [...this._queue];
  }

  public next(timeoutMs = 2000): Promise<RelayEnvelope> {
    const buffered = this._queue.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for an envelope')),
        timeoutMs,
      );
      this._waiters.push((envelope) => {
        clearTimeout(timer);
        resolve(envelope);
      });
    });
  }

  public send(envelope: RelayEnvelope): void {
    this._socket.send(JSON.stringify(envelope));
  }

  public close(): void {
    this._socket.close();
  }

  public isClosed(): boolean {
    return this._closed;
  }
}

/** A socket, in memory, for the Cloudflare target. */
class FakeSocket implements SessionSocket {
  public closed = false;
  /** The close code the relay closed this socket with. */
  public closeCode: number | undefined;
  private _attachment: unknown;

  constructor(private readonly _onSend: (envelope: RelayEnvelope) => void) {}

  public send(data: string): void {
    const parsed = decodeRelayEnvelope(data);
    if (!parsed.ok) return;
    this._onSend(parsed.envelope);
  }

  public close(code?: number): void {
    this.closed = true;
    this.closeCode = code;
  }

  public serializeAttachment(state: unknown): void {
    this._attachment = state;
  }

  public deserializeAttachment(): unknown {
    return this._attachment;
  }

  /** The attachment this socket carries — the state that survives hibernation. */
  public get attachment(): unknown {
    return this._attachment;
  }
}

/** A peer backed by an in-memory socket. */
class FakePeer implements TestPeer {
  private readonly _queue: RelayEnvelope[] = [];
  private readonly _waiters: Array<(envelope: RelayEnvelope) => void> = [];
  private _closed = false;
  /** The socket, so the tests can look at its attachment. */
  public readonly socket: FakeSocket;

  constructor(private readonly _world: CloudflareWorld) {
    this.socket = new FakeSocket((envelope) => this._push(envelope));
  }

  private _push(envelope: RelayEnvelope): void {
    const waiter = this._waiters.shift();
    if (waiter) waiter(envelope);
    else this._queue.push(envelope);
  }

  public received(): RelayEnvelope[] {
    return [...this._queue];
  }

  public next(timeoutMs = 2000): Promise<RelayEnvelope> {
    const buffered = this._queue.shift();
    if (buffered) return Promise.resolve(buffered);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('timed out waiting for an envelope')),
        timeoutMs,
      );
      this._waiters.push((envelope) => {
        clearTimeout(timer);
        resolve(envelope);
      });
    });
  }

  public send(envelope: RelayEnvelope): void {
    void this._world.core.webSocketMessage(this.socket, JSON.stringify(envelope));
  }

  public close(): void {
    void this._world.core.webSocketClose(this.socket);
    this._closed = true;
  }

  public isClosed(): boolean {
    // Either the peer closed itself, or the relay closed the socket.
    return this._closed || this.socket.closed;
  }

  public closeCode(): number | undefined {
    return this.socket.closeCode;
  }

  public waitClose(timeoutMs = 2000): Promise<number | undefined> {
    return pollClose(this, timeoutMs);
  }
}

/**
 * The status the fake Durable Object context answers a refusal with.
 *
 * The real Worker answers 101 and closes the socket at once; `Response`
 * does not allow 101, and a non-OK status here makes a test that expected
 * admission fail loudly instead of passing on a refused socket.
 */
export const FAKE_REFUSAL_STATUS = 499;

/** Connect a `ws` socket as a peer, and wait for it to open. */
function connectSocket(url: string, headers?: Record<string, string>): Promise<TestPeer> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    const peer = new SocketPeer(socket);
    socket.once('open', () => resolve(peer));
    socket.once('error', reject);
  });
}

/** The Node target. */
export async function createNodeHarness(): Promise<RelayHarness> {
  const token = 'relay-token-for-tests';
  const server = await RelayServer.start({ port: 0, host: '127.0.0.1', token, rateLimit: 0 });
  const base = `ws://127.0.0.1:${server.port}`;

  return {
    token,
    async connectHost(hostToken = token) {
      return connectSocket(`${base}/ws/v1/host`, { Authorization: `Bearer ${hostToken}` });
    },
    async connectDevice(machine, device) {
      return connectSocket(
        `${base}/ws/v1/device?machine=${encodeURIComponent(machine)}&device=${encodeURIComponent(device)}`,
      );
    },
    async connectPair(machine, pairId) {
      return connectSocket(
        `${base}/ws/v1/pair?machine=${encodeURIComponent(machine)}&pair=${encodeURIComponent(pairId)}`,
      );
    },
    async close() {
      await server.stop();
    },
  };
}

/**
 * The mock relay — the test double of `@sqowe/remote-protocol/testing`.
 *
 * It is driven exactly as the Node target is: over a real WebSocket, with
 * the same paths and the same token, and a host that names no machine in
 * its query, so that the suite's first `open` binds it.
 */
export async function createMockRelayHarness(): Promise<RelayHarness> {
  const token = 'relay-token-for-tests';
  const relay = await MockRelay.start({ token });
  const base = relay.baseUrl;

  return {
    token,
    async connectHost(hostToken = token) {
      return connectSocket(`${base}/ws/v1/host`, { Authorization: `Bearer ${hostToken}` });
    },
    async connectDevice(machine, device) {
      return connectSocket(relay.deviceUrl(machine, device));
    },
    async connectPair(machine, pairId) {
      return connectSocket(relay.pairUrl(machine, pairId));
    },
    async close() {
      await relay.stop();
    },
  };
}

/** A Durable Object's key-value storage, in memory. */
class FakeStorage implements SessionStorage {
  /** The values — they survive a hibernation, like the real storage does. */
  private readonly _values = new Map<string, unknown>();

  public async get<T>(key: string): Promise<T | undefined> {
    return this._values.get(key) as T | undefined;
  }

  public async put<T>(key: string, value: T): Promise<void> {
    this._values.set(key, value);
  }

  public async delete(key: string): Promise<void> {
    this._values.delete(key);
  }
}

/** A Durable Object context, in memory. */
class FakeRoomContext implements RoomContext {
  /** The sockets this object holds — they survive a hibernation. */
  public readonly sockets: FakeSocket[] = [];
  /** The object's storage — it survives a hibernation too. */
  public readonly storage = new FakeStorage();
  /** The socket the next accepted upgrade will take over. */
  private _pending: FakeSocket | undefined;

  /** Hand the next accepted socket to a peer. */
  public expect(socket: FakeSocket): void {
    this._pending = socket;
  }


  public acceptWebSocket(): { response: Response; socket: SessionSocket } {
    const socket = this._pending ?? new FakeSocket(() => {});
    this._pending = undefined;
    this.sockets.push(socket);
    // The status does not matter here: the Durable Object's own response is
    // the 101 of the WebSocket handshake, and `Response` does not allow 101.
    return { response: new Response(null), socket };
  }

  public refuseWebSocket(code: number, reason: string): Response {
    // The socket the peer would have been handed is closed with the code —
    // what the phone sees — and never joins the object's sockets.
    const socket = this._pending ?? new FakeSocket(() => {});
    this._pending = undefined;
    socket.close(code);
    return new Response(null, { status: FAKE_REFUSAL_STATUS, statusText: reason });
  }

  public getWebSockets(): SessionSocket[] {
    return this.sockets;
  }
}

/** The Cloudflare target's world: the object, its context, and its core. */
class CloudflareWorld {
  public readonly context = new FakeRoomContext();
  public core: MachineRoomCore;

  constructor(
    public readonly machine: string,
    public readonly token: string,
  ) {
    this.core = new MachineRoomCore(this.context, { RELAY_TOKEN: token });
  }

  /** Simulate a hibernation: the object is evicted and comes back. */
  public wake(): void {
    this.core = new MachineRoomCore(this.context, { RELAY_TOKEN: this.token });
  }
}

/** The Cloudflare target, driven in memory. */
export async function createCloudflareHarness(): Promise<RelayHarness> {
  const token = 'relay-token-for-tests';
  const machine = 'machine-1';
  const world = new CloudflareWorld(machine, token);

  /**
   * Accept or refuse a connection the way the Durable Object does.
   *
   * The core's `fetch` returns a response rather than throwing, so the
   * refusal is turned into an error here — the same shape as the Node
   * target's rejected upgrade.
   */
  const upgrade = async (
    role: 'host' | 'device' | 'pair',
    device = '',
    pairId = '',
    hostToken = token,
  ): Promise<TestPeer> => {
    const peer = new FakePeer(world);
    const path =
      role === 'host'
        ? '/ws/v1/host'
        : role === 'device'
          ? '/ws/v1/device'
          : '/ws/v1/pair';
    const query = new URLSearchParams({ machine });
    if (device) query.set('device', device);
    if (pairId) query.set('pair', pairId);
    const request = new Request(`https://relay.example${path}?${query.toString()}`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    world.context.expect(peer.socket);
    const response = await world.core.fetch(request);
    // A phone refused with a close code is a connection that opened and was
    // closed at once — the same as on the Node target — so the peer is
    // handed back, already closed.
    if (response.status === FAKE_REFUSAL_STATUS) return peer;
    if (!response.ok) {
      throw new Error(`refused: ${response.status}`);
    }
    return peer;
  };

  return {
    token,
    async connectHost(hostToken = token) {
      return upgrade('host', '', '', hostToken);
    },
    async connectDevice(_machine, device) {
      return upgrade('device', device);
    },
    async connectPair(_machine, pairId) {
      return upgrade('pair', '', pairId);
    },
    async simulateWake() {
      world.wake();
    },
    async close() {
      // Nothing to tear down — the session is in memory.
    },
  };
}
