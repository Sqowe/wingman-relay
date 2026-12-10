/**
 * The Durable Object's session — the part of the Cloudflare target that
 * actually routes.
 *
 * It is kept apart from `src/cf/worker.ts` so it can be exercised without a
 * Workers runtime: the Durable Object is a thin wrapper around this class,
 * and the test suite drives this class directly with in-memory sockets.
 *
 * ## Hibernation
 *
 * A Durable Object with an idle WebSocket connection is evicted from memory,
 * and its state has to come back when it wakes. There are two places it can
 * come from, and the difference matters:
 *
 * - **The Durable Object's storage** holds the machine's *shared* state: the
 *   devices it allows, the pairing channels it has announced, and which
 *   window owns each channel.
 * - **Each socket's attachment** holds only what is *about that socket*: its
 *   role, its ids, and — for a host — the rooms it had opened.
 *
 * The split is not a preference. A socket's attachment may hold at most
 * 16 KiB, and the machine's shared state can be larger than that: 64 device
 * ids of 128 characters each is already 8 KiB, and the allow-list, the
 * pairing channels and the rooms together would not fit. Putting the shared
 * state in every host's attachment would also make two windows claim each
 * other's rooms after a hibernation, because each attachment would carry
 * every room.
 *
 * So: the shared state goes to storage, the per-socket state goes to the
 * attachment, and the room ownership is rebuilt from the hosts' own
 * attachments.
 *
 * See `docs/protocol.md` for the contract and `src/core/router.ts` for the
 * routing rules this class feeds.
 */

import {
  RELAY_MAX_MESSAGE_BYTES,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from '@sqowe/remote-protocol/envelope';
import {
  RelayRouter,
  type DeviceAdmission,
  type PairAdmission,
  type PeerRegistration,
  type PeerRole,
  type RelayPeer,
} from '../core/router.js';

/** A socket, as the session sees it. */
export interface SessionSocket {
  /** Send one envelope. */
  send(data: string): void;
  /** Close the connection. */
  close(code?: number, reason?: string): void;
  /** Write this socket's attachment, so the state survives a hibernation. */
  serializeAttachment(state: unknown): void;
  /** Read this socket's attachment. */
  deserializeAttachment(): unknown;
}

/**
 * The Durable Object's key-value storage, as the session needs it.
 *
 * The Workers' own `KVStorage` satisfies this, and so does a test double.
 */
export interface SessionStorage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

/** What a socket's attachment holds. */
export interface SocketAttachment {
  role: PeerRole;
  machine: string;
  device: string;
  pairId: string;
  /** The stable id of a host connection. */
  hostId?: string;
  /** The rooms the host had opened (host only). */
  ownRooms?: string[];
  /** The rooms the device had a session in (device only). */
  rooms?: string[];
}

/** The machine's shared state, as it is kept in storage. */
export interface MachineStorageState {
  allowedDevices: string[];
  /**
   * The windows, by host id, that have announced the device list on their
   * current connection. Optional because a state written before the field
   * existed lacks it.
   */
  announcers?: string[];
  announcedPairs: string[];
  /** Which host owns each pairing channel, by host id. */
  pairOwners: Record<string, string>;
}

/** The key the machine's shared state is stored under. */
export const MACHINE_STORAGE_KEY = 'machine-state';

/** A peer, backed by a session socket. */
class SessionPeer implements RelayPeer {
  constructor(
    public readonly socket: SessionSocket,
    public readonly registration: PeerRegistration,
  ) {}

  public send(envelope: RelayEnvelope): void {
    this.socket.send(encodeRelayEnvelope(envelope));
  }

  public close(code?: number, reason?: string): void {
    this.socket.close(code, reason);
  }
}

/**
 * One machine's routing session.
 *
 * The Cloudflare target runs exactly one of these per machine, inside the
 * machine's Durable Object.
 */
export class MachineSession {
  private readonly _router: RelayRouter;
  private readonly _peers = new Map<SessionSocket, SessionPeer>();
  private readonly _machine: string;
  private readonly _storage: SessionStorage | undefined;
  private readonly _onLog: (message: string) => void;
  private _restored = false;
  /**
   * The persistence chain.
   *
   * The writes are asynchronous, and their order matters: a state written
   * after a hibernation must not be overwritten by one written before it.
   * Every public method waits for the chain, so the caller knows the state
   * is on disk when the method returns.
   */
  private _persistChain: Promise<void> = Promise.resolve();
  /** Whether the routing state changed since it was last written. */
  private _dirty = false;

  constructor(
    machine: string,
    onLog?: (message: string) => void,
    storage?: SessionStorage,
  ) {
    this._machine = machine;
    this._onLog = onLog ?? (() => {});
    this._storage = storage;
    this._router = new RelayRouter({
      onLog: this._onLog,
      // The router knows when its state really changed — an encrypted frame
      // that changes nothing does not. Writing the state on every message
      // would cost a Durable Object storage write per frame.
      onStateChanged: () => {
        this._dirty = true;
        void this._persist();
      },
    });
  }

  /** The routing core. */
  public get router(): RelayRouter {
    return this._router;
  }

  /** Whether a device may connect. */
  public mayConnectDevice(device: string): boolean {
    return this._router.mayConnectDevice(this._machine, device);
  }

  /** Whether a device may connect, and if not, why. */
  public deviceAdmission(device: string): DeviceAdmission {
    return this._router.deviceAdmission(this._machine, device);
  }

  /** Whether a pairing session may connect. */
  public mayConnectPair(pairId: string): boolean {
    return this._router.mayConnectPair(this._machine, pairId);
  }

  /** Whether a pairing session may connect, and if not, why. */
  public pairAdmission(pairId: string): PairAdmission {
    return this._router.pairAdmission(this._machine, pairId);
  }

  /**
   * Accept a socket.
   *
   * The socket's attachment is written straight away, so a hibernation
   * between here and the first message does not lose the connection.
   */
  public async accept(
    socket: SessionSocket,
    role: PeerRole,
    machine: string,
    device: string,
    pairId: string,
  ): Promise<void> {
    const registration: PeerRegistration = { role, machine, device, pairId };
    const peer = new SessionPeer(socket, registration);
    this._peers.set(socket, peer);
    this._router.register(peer, registration);
    await this._persist();
  }

  /** Feed a text frame to the router. */
  public async handleMessage(
    socket: SessionSocket,
    message: string | ArrayBuffer,
  ): Promise<void> {
    const peer = this._peers.get(socket);
    if (!peer) {
      this._onLog('dropped a message from a socket the session does not know');
      return;
    }
    // The size is checked *before* the message is decoded or parsed: an
    // oversized frame must not cost a parse. The Node target enforces the
    // same bound at the socket.
    const size = typeof message === 'string' ? byteLengthOf(message) : message.byteLength;
    if (size > RELAY_MAX_MESSAGE_BYTES) {
      this._router.noteTooLarge();
      this._onLog(`dropped a message of ${size} bytes — beyond the limit`);
      socket.close(1009, 'message too big');
      return;
    }
    const text = typeof message === 'string' ? message : new TextDecoder().decode(message);
    this._router.handleMessage(peer, text);
    // The router's own callback enqueued a write when the state changed;
    // waiting for the chain makes sure it is on disk before this returns.
    await this._persistChain;
  }

  /** Forget a socket that closed. */
  public async close(socket: SessionSocket): Promise<void> {
    const peer = this._peers.get(socket);
    if (!peer) return;
    this._peers.delete(socket);
    this._router.unregister(peer);
    await this._persist();
  }

  /**
   * Write the routing state out.
   *
   * The machine's shared state goes to the Durable Object's storage, and
   * each socket's attachment gets only what is about that socket.
   *
   * A failure to persist is logged rather than swallowed: a state that was
   * not written is a state that a hibernation would lose, and the operator
   * has to be able to see it.
   */
  public persist(): void {
    void this._persist();
  }

  /**
   * Write the routing state out, in order.
   *
   * The machine's shared state goes to the Durable Object's storage, and
   * each socket's attachment gets only what is about that socket.
   *
   * A failure to persist is logged rather than swallowed: a state that was
   * not written is a state that a hibernation would lose, and the operator
   * has to be able to see it.
   */
  private async _persist(): Promise<void> {
    // The chain keeps the writes in order, and a failed write does not
    // break it: the next write starts from a settled chain.
    this._persistChain = this._persistChain.then(
      () => this._writeState(),
      () => this._writeState(),
    );
    await this._persistChain;
  }

  /** The state a socket's attachment carries — the machine's shared state is
   * in the storage, not here. */
  private async _writeState(): Promise<void> {
    const state = this._router.machineState(this._machine);
    if (!state) {
      // The machine is gone — its last window left. The stored state has to
      // go with it, or a hibernation would restore an allow-list for a
      // machine that no longer exists.
      if (this._storage) {
        try {
          await this._storage.delete(MACHINE_STORAGE_KEY);
        } catch (err) {
          this._onLog(`could not clear the machine state: ${String(err)}`);
          throw err;
        }
      }
      return;
    }

    if (this._storage) {
      const shared: MachineStorageState = {
        allowedDevices: state.allowedDevices,
        announcers: state.announcers,
        announcedPairs: state.announcedPairs,
        pairOwners: state.pairOwners,
      };
      // Awaited: the caller waits for the state to be on disk, and a
      // failure is reported rather than swallowed — a state that was not
      // written is a state a hibernation would lose.
      try {
        await this._storage.put(MACHINE_STORAGE_KEY, shared);
      } catch (err) {
        this._onLog(`could not write the machine state: ${String(err)}`);
        throw err;
      }
    }

    for (const [socket, peer] of this._peers) {
      const attachment: SocketAttachment = {
        role: peer.registration.role,
        machine: peer.registration.machine || this._machine,
        device: peer.registration.device,
        pairId: peer.registration.pairId,
        ...(peer.registration.hostId !== undefined ? { hostId: peer.registration.hostId } : {}),
      };
      if (peer.registration.role === 'host') {
        // A host's attachment carries **its own** rooms — the machine's shared
        // state lives in the storage, and putting it here would make two
        // windows claim each other's rooms after a hibernation.
        attachment.ownRooms = this._ownRoomsOf(peer);
      } else if (peer.registration.role === 'device') {
        attachment.rooms = state.deviceRooms[peer.registration.device] ?? [];
      }
      try {
        socket.serializeAttachment(attachment);
      } catch (err) {
        this._onLog(
          `could not write the attachment of a ${attachment.role} socket: ${String(err)}`,
        );
      }
    }
  }

  /**
   * Rebuild the routing table from storage and the sockets' attachments.
   *
   * Called when the object wakes: the in-memory table was evicted, so it is
   * put back from what the storage and the attachments hold.
   */
  public async restore(sockets?: Iterable<SessionSocket>): Promise<void> {
    if (this._restored) return;
    this._restored = true;
    const candidates = sockets ? [...sockets] : [...this._peers.keys()];

    // The machine's shared state first: the allowed devices and the pairing
    // channels decide what may connect at all, and they are the same for
    // every window.
    const shared = await this._readSharedState();
    if (shared) {
      this._router.restoreMachineState(this._machine, shared);
    }

    // Then the sockets, hosts first: a host's attachment carries its own
    // rooms, and the room ownership is rebuilt from them. A device
    // registered before its host would be told the machine has no rooms.
    const restored: Array<{ socket: SessionSocket; registration: PeerRegistration }> = [];
    for (const socket of candidates) {
      const attachment = readAttachment(socket);
      if (!attachment || !attachment.role) continue;
      restored.push({
        socket,
        registration: {
          role: attachment.role,
          machine: attachment.machine || this._machine,
          device: attachment.device ?? '',
          pairId: attachment.pairId ?? '',
          ...(attachment.hostId !== undefined ? { hostId: attachment.hostId } : {}),
          restored: {
            ownRooms: attachment.ownRooms,
            rooms: attachment.rooms,
          },
        },
      });
    }

    for (const phase of ['host', 'device', 'pair'] as const) {
      for (const entry of restored) {
        if (entry.registration.role !== phase) continue;
        const peer = new SessionPeer(entry.socket, entry.registration);
        this._peers.set(entry.socket, peer);
        this._router.register(peer, entry.registration);
      }
    }
  }

  /**
   * The machine id, read from the sockets' attachments.
   *
   * A Durable Object created with `idFromName(machine)` exposes a *generated*
   * id, not the name it was created under, so after a hibernation the machine
   * has to come from the attachments — they carry the canonical id.
   */
  public static machineFromAttachments(sockets: Iterable<SessionSocket>): string | undefined {
    for (const socket of sockets) {
      const attachment = readAttachment(socket);
      if (attachment?.machine) return attachment.machine;
    }
    return undefined;
  }

  /** The machine's shared state, as it is stored. */
  private async _readSharedState(): Promise<MachineStorageState | undefined> {
    if (!this._storage) return undefined;
    try {
      return await this._storage.get<MachineStorageState>(MACHINE_STORAGE_KEY);
    } catch (err) {
      this._onLog(`could not read the machine state: ${String(err)}`);
      return undefined;
    }
  }

  /** The rooms a host has opened. */
  private _ownRoomsOf(peer: SessionPeer): string[] {
    const snapshot = this._router.machineState(this._machine);
    if (!snapshot) return [];
    return snapshot.rooms.filter((room) => this._router.ownsRoom(this._machine, room, peer.registration.hostId ?? ''));
  }
}

/**
 * The size of a string in bytes, as UTF-8.
 *
 * A JavaScript string counts characters, not bytes, and the limit is in
 * bytes — so a string of multi-byte characters is larger than it looks.
 * `TextEncoder` rather than `Buffer`, because this code runs in the Workers
 * runtime as well as in Node.
 */
const utf8Encoder = new TextEncoder();

function byteLengthOf(text: string): number {
  return utf8Encoder.encode(text).length;
}

/** Read a socket's attachment, tolerating one that cannot be read. */
function readAttachment(socket: SessionSocket): SocketAttachment | undefined {
  try {
    return socket.deserializeAttachment() as SocketAttachment | undefined;
  } catch {
    return undefined;
  }
}
