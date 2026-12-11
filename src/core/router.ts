/**
 * The routing core — one platform-neutral implementation of the relay's
 * behaviour.
 *
 * The relay's whole job is: hold a routing table, move frames between the
 * right two peers, and refuse a peer that has no business being here. That is
 * what this module does, and it does it without knowing whether it is running
 * on Node or on Cloudflare Workers.
 *
 * The platform adapters (see `src/node/` and `src/cf/`) do three things and
 * nothing else:
 *
 * 1. accept a WebSocket and hand it over as a {@link RelayPeer};
 * 2. decide whether the connection may be accepted at all (the host token,
 *    the device allow-list, the rate limit);
 * 3. feed every text frame to {@link RelayRouter.handleMessage} and every
 *    close to {@link RelayRouter.unregister}.
 *
 * ## The machine, the windows and the devices
 *
 * A *machine* is one installation of a host app; a *room* is one window or
 * instance of it on that machine; a *device* is one paired phone.
 *
 * - **A host connection is one window or instance of the app.** A machine
 *   with three has three host connections, each opening its own room. They
 *   share the machine's device list, because the devices are paired with the
 *   machine rather than with a window.
 * - **A device connection is one phone.** It carries frames for *several*
 *   rooms at once — the phone attaches to every window the machine has open.
 * - **A pairing session is one phone, pairing.** It is machine-scoped, and
 *   belongs to the window that opened it.
 *
 * So a machine holds a *set* of hosts, not one.
 *
 * ## Every room has an owner
 *
 * A room belongs to the window that opened it, and the traffic for that room
 * goes to that window — not to whichever host happens to be first in a list.
 * A window writes only into its own rooms. The same holds for a pairing
 * channel: it belongs to the window that announced it, and only that window
 * may send on it.
 *
 * A room id is created once per window and kept across reconnects, so a
 * newer connection of the same machine that opens a room which an older
 * connection holds is that window **coming back** — after a network change
 * the relay often still holds the old connection, because the keep-alive has
 * not noticed yet. The newer connection takes the room over, the way a newer
 * device connection takes over its device id.
 *
 * ## One host, one machine
 *
 * A host connection is **bound to one machine**, and every machine-scoped
 * operation it sends applies to that machine alone. The binding happens when
 * the host names its machine: at the upgrade, when the adapter passed the
 * `?machine=` query in, and otherwise on the host's first `open`. After it
 * every `open`, `close`, `devices`, `pairOpen`, `pairClose` and `frame` must
 * name that same machine.
 *
 * This matters because one relay serves many machines, and their ids are
 * only unique per machine: a room id on one machine may well be the same
 * string as a room id on another. Without the binding, a host closing a room
 * would close every machine's room with that id.
 *
 * ## A peer is replaced, never merely overwritten
 *
 * When a new connection claims a name that is already taken — a device id,
 * or a pairing id — the older connection is **revoked**: it is closed and
 * unregistered, so it cannot keep sending frames. The same happens when a
 * host drops a device from its allow-list: the device's connection is revoked
 * at once, rather than lingering until it happens to disconnect.
 *
 * ## Storage
 *
 * The core keeps its table in memory. On Node that is the whole process. On
 * Cloudflare the table lives inside a Durable Object — one per machine — and
 * survives hibernation through the Durable Object's storage and the sockets'
 * attachments, which the adapter handles; see `src/cf/`.
 */

import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_CLOSE_NOT_PAIRED,
  RELAY_CLOSE_UNKNOWN_PAIRING,
  RELAY_MAX_PAIRS,
  RELAY_MAX_ROOMS,
  RELAY_REVISION,
  decodeRelayEnvelope,
  type RelayEnvelope,
} from '@sqowe/remote-protocol/envelope';

/**
 * Whether a device may connect, and if not, why.
 *
 * - `offline` — the machine has no window online, or no window that is
 *   connected right now has announced its devices. Telling this apart from
 *   `not-paired` matters: a window that has just come back opens its room
 *   before it announces its devices, and a phone that connects in between
 *   must not be told it was unpaired.
 * - `not-paired` — the machine is online and does not allow this device.
 */
export type DeviceAdmission = 'ok' | 'offline' | 'not-paired';

/**
 * Whether a pairing session may connect, and if not, why.
 *
 * - `offline` — the machine has no window online.
 * - `unknown` — the machine is online and has no such pairing channel.
 */
export type PairAdmission = 'ok' | 'offline' | 'unknown';

/** How a phone is refused: the close code and the reason a browser shows. */
export interface Refusal {
  code: number;
  reason: string;
}

/**
 * The close a refused device gets.
 *
 * In the core rather than in the adapters, so both targets refuse a phone
 * with the same code and the same words.
 */
export function deviceRefusal(admission: Exclude<DeviceAdmission, 'ok'>): Refusal {
  return admission === 'offline'
    ? { code: RELAY_CLOSE_MACHINE_OFFLINE, reason: 'machine offline' }
    : { code: RELAY_CLOSE_NOT_PAIRED, reason: 'not paired' };
}

/** The close a refused pairing session gets. */
export function pairRefusal(admission: Exclude<PairAdmission, 'ok'>): Refusal {
  return admission === 'offline'
    ? { code: RELAY_CLOSE_MACHINE_OFFLINE, reason: 'machine offline' }
    : { code: RELAY_CLOSE_UNKNOWN_PAIRING, reason: 'unknown pairing channel' };
}

/**
 * A connection the router can talk to.
 *
 * Deliberately tiny: the router never touches a socket directly, only through
 * this interface, which is what lets the same core run on `ws` and on the
 * Workers WebSocket API.
 */
export interface RelayPeer {
  /** Send one envelope as a JSON text frame. */
  send(envelope: RelayEnvelope): void;
  /** Close the connection. */
  close(code?: number, reason?: string): void;
}

/** Which endpoint a peer came in on. */
export type PeerRole = 'host' | 'device' | 'pair';

/** What the router knows about a peer. */
export interface PeerRegistration {
  role: PeerRole;
  /**
   * The machine this peer belongs to.
   *
   * Empty for a host that has not named one yet — either because it arrived
   * without a `?machine=` query, or because it has not sent its `open`;
   * set for every other peer.
   */
  machine: string;
  /** The device id, for a device peer. */
  device: string;
  /** The pairing id, for a pairing peer. */
  pairId: string;
  /**
   * A stable id for a host connection.
   *
   * The Cloudflare target keeps it across a hibernation so that the
   * ownership of a room or a pairing channel — which is recorded by host id —
   * survives the object being evicted from memory.
   */
  hostId?: string;
  /**
   * Restored state, for a peer that is being re-registered after the
   * process lost its memory (Cloudflare hibernation).
   *
   * A host restores the rooms **it had opened** — its own, not the
   * machine's; the machine's shared state comes from the Durable Object's
   * storage. A device restores the rooms it had a session in.
   */
  restored?: RestoredPeerState;
}

/** The state a peer carries across a hibernation. */
export interface RestoredPeerState {
  /** The rooms the host had opened (host only). */
  ownRooms?: string[];
  /** The rooms the device had a session in (device only). */
  rooms?: string[];
}

/** A machine's routing state, as the router sees it. */
export interface MachineSnapshot {
  /** Every open room of the machine. */
  rooms: string[];
  /** The device ids the machine allows. */
  allowedDevices: string[];
  /** The windows, by host id, that have announced the device list. */
  announcers: string[];
  /** The pairing channels the machine has open. */
  announcedPairs: string[];
  /** Which host owns each pairing channel, by host id. */
  pairOwners: Record<string, string>;
  /** The rooms each connected device has a session in. */
  deviceRooms: Record<string, string[]>;
}

/** Counters the relay reports. */
export interface RelayRouterStats {
  /** Host connections accepted. */
  hostsAccepted: number;
  /** Host connections refused. */
  hostsRefused: number;
  /** Device connections accepted. */
  devicesAccepted: number;
  /** Device connections refused. */
  devicesRefused: number;
  /** Frames dropped because the peer was not connected. */
  framesDropped: number;
  /** Frames dropped because they were malformed. */
  framesMalformed: number;
  /** Frames dropped because they exceeded the size cap. */
  framesTooLarge: number;
}

/** Options for {@link RelayRouter}. */
export interface RelayRouterOptions {
  /** Called for every refusal and every dropped frame. */
  onLog?: (message: string) => void;
  /**
   * Called whenever a machine's routing state changed.
   *
   * The Cloudflare target uses it to write the new state into the Durable
   * Object's storage and the sockets' attachments, so the table survives
   * hibernation. The Node target ignores it — its table is the process.
   */
  onStateChanged?: (machine: string) => void;
}

/** One machine's routing state. */
interface MachineState {
  /** The hosts of this machine, and the rooms each one opened. */
  hosts: Map<RelayPeer, Set<string>>;
  /** The hosts of this machine, by their stable id. */
  hostsById: Map<string, RelayPeer>;
  /** Which host opened a room. */
  roomOwners: Map<string, RelayPeer>;
  /** Every open room of the machine. */
  rooms: Set<string>;
  /**
   * The device ids the machine allows — the **latest** announcement.
   *
   * The list is the machine's, not a window's: every window reads it from
   * the same VS Code secret storage and announces the same list, so the relay
   * keeps one, and each announcement replaces it. When two windows' lists
   * differ, one of them has not caught up with a change yet, and the latest
   * announcement is the newer truth — falling back to an older window's list
   * could readmit a device that was just unpaired.
   */
  allowedDevices: Set<string>;
  /**
   * The windows, by host id, that have announced the device list on their
   * current connection.
   *
   * Readiness, not the list, is what belongs to live connections: the
   * machine admits phones only while at least one of these is still
   * connected. A window that reconnects — taking its room over from the
   * connection it left behind — has not announced on its new connection
   * yet, so if it was the only announcer, a phone is told the machine is
   * offline (never that it was unpaired) until it does.
   */
  announcers: Set<string>;
  /** Connected devices, by id. */
  devices: Map<string, RelayPeer>;
  /** The rooms each device has a session in. */
  deviceRooms: Map<string, Set<string>>;
  /** Pairing channels the host has opened, by pair id. */
  announcedPairs: Set<string>;
  /** Which host opened a pairing channel, by host id. */
  pairOwners: Map<string, string>;
  /** Connected pairing sockets (the phone side), by pair id. */
  pairs: Map<string, RelayPeer>;
}

/** The relay's routing core. */
export class RelayRouter {
  private readonly _peers = new Map<RelayPeer, PeerRegistration>();
  private readonly _machines = new Map<string, MachineState>();
  private readonly _onLog: (message: string) => void;
  private readonly _onStateChanged: (machine: string) => void;
  private _hostCounter = 0;
  /**
   * The random part of a host id.
   *
   * The counter alone is not enough: after a hibernation the counter starts
   * again at one, so a restored host and a new host would both be `host-1`.
   */
  private readonly _hostNonce = Math.random().toString(36).slice(2, 10);
  private readonly _stats: RelayRouterStats = {
    hostsAccepted: 0,
    hostsRefused: 0,
    devicesAccepted: 0,
    devicesRefused: 0,
    framesDropped: 0,
    framesMalformed: 0,
    framesTooLarge: 0,
  };

  constructor(options: RelayRouterOptions = {}) {
    this._onLog = options.onLog ?? (() => {});
    this._onStateChanged = options.onStateChanged ?? (() => {});
  }

  /** Counters, for the relay's status endpoint. */
  public get stats(): Readonly<RelayRouterStats> {
    return { ...this._stats };
  }

  /** Record a refused connection. */
  public noteRefusal(kind: 'host' | 'device'): void {
    if (kind === 'host') this._stats.hostsRefused++;
    else this._stats.devicesRefused++;
  }

  /** Record a frame that was too large for the relay. */
  public noteTooLarge(): void {
    this._stats.framesTooLarge++;
  }

  /** The rooms currently open for a machine. */
  public rooms(machine: string): string[] {
    return [...(this._machines.get(machine)?.rooms ?? [])];
  }

  /** The devices currently connected to a machine. */
  public connectedDevices(machine: string): string[] {
    return [...(this._machines.get(machine)?.devices.keys() ?? [])];
  }

  /**
   * A machine's routing state, as a snapshot.
   *
   * The Cloudflare target writes this into the Durable Object's storage — it
   * is the machine's shared state, and it does not fit in a socket's
   * attachment.
   */
  public machineState(machine: string): MachineSnapshot | undefined {
    const state = this._machines.get(machine);
    if (!state) return undefined;
    const deviceRooms: Record<string, string[]> = {};
    for (const [device, rooms] of state.deviceRooms) deviceRooms[device] = [...rooms];
    const pairOwners: Record<string, string> = {};
    for (const [pairId, hostId] of state.pairOwners) pairOwners[pairId] = hostId;
    return {
      rooms: [...state.rooms],
      allowedDevices: [...state.allowedDevices],
      announcers: [...state.announcers],
      announcedPairs: [...state.announcedPairs],
      pairOwners,
      deviceRooms,
    };
  }

  /**
   * Restore a machine's shared state — the allowed devices, the pairing
   * channels and their owners.
   *
   * The Cloudflare target keeps this in the Durable Object's storage rather
   * than in a socket's attachment: it is the machine's state, it is the
   * same for every window, and it can be larger than an attachment may hold.
   */
  public restoreMachineState(
    machine: string,
    state: {
      allowedDevices: string[];
      /**
       * The windows, by host id, that had announced the device list. A
       * state written before the field existed lacks it, and is treated as
       * "nobody has announced": the phones are told the machine is offline
       * until a window announces again, which it does on every connection.
       */
      announcers?: string[];
      announcedPairs: string[];
      pairOwners: Record<string, string>;
    },
  ): void {
    const target = this._ensureMachine(machine);
    target.allowedDevices = new Set(state.allowedDevices);
    target.announcers = new Set(state.announcers ?? []);
    target.announcedPairs = new Set(state.announcedPairs);
    target.pairOwners = new Map(Object.entries(state.pairOwners));
  }

  /** Whether a host connection owns a room. */
  public ownsRoom(machine: string, room: string, hostId: string): boolean {
    const owner = this._machines.get(machine)?.roomOwners.get(room);
    if (!owner) return false;
    const registration = this._peers.get(owner);
    return registration?.hostId === hostId;
  }

  // ─── Connection lifecycle ──────────────────────────────────────────────────

  /**
   * Whether a device may connect.
   *
   * A device is accepted only when the machine has a host online *and* the
   * host has announced that device id. The relay never learns a device key,
   * so this list is all it has to go on — and it is enough, because a device
   * that is not on the list is refused before any ciphertext is exchanged.
   */
  public mayConnectDevice(machine: string, device: string): boolean {
    return this.deviceAdmission(machine, device) === 'ok';
  }

  /**
   * Whether a device may connect, and if not, why — see
   * {@link DeviceAdmission}. The adapters refuse with {@link deviceRefusal}.
   */
  public deviceAdmission(machine: string, device: string): DeviceAdmission {
    const state = this._machines.get(machine);
    if (!state || state.hosts.size === 0 || !this._hasLiveAnnouncer(state)) return 'offline';
    return state.allowedDevices.has(device) ? 'ok' : 'not-paired';
  }

  /**
   * Whether a window that is connected right now has announced the device
   * list.
   *
   * Checked against the live hosts rather than trusted as stored: after a
   * hibernation the stored announcers are only as current as the last
   * write, and a host id that is no longer connected must not make the
   * machine look ready.
   */
  private _hasLiveAnnouncer(state: MachineState): boolean {
    for (const hostId of state.announcers) {
      if (state.hostsById.has(hostId)) return true;
    }
    return false;
  }

  /** Whether a pairing session may connect. */
  public mayConnectPair(machine: string, pairId: string): boolean {
    return this.pairAdmission(machine, pairId) === 'ok';
  }

  /**
   * Whether a pairing session may connect, and if not, why — see
   * {@link PairAdmission}. The adapters refuse with {@link pairRefusal}.
   */
  public pairAdmission(machine: string, pairId: string): PairAdmission {
    const state = this._machines.get(machine);
    if (!state || state.hosts.size === 0) return 'offline';
    if (!state.announcedPairs.has(pairId)) return 'unknown';
    // A channel is open only while the window that announced it is
    // connected. After a hibernation the stored channels are only as current
    // as the last write; one whose window did not come back has nobody to
    // pair with, and a phone admitted to it would wait for ever.
    const owner = state.pairOwners.get(pairId);
    return owner !== undefined && state.hostsById.has(owner) ? 'ok' : 'unknown';
  }

  /** Record a peer and the role it connected with. */
  public register(peer: RelayPeer, registration: PeerRegistration): void {
    this._peers.set(peer, registration);

    if (registration.role === 'host') {
      this._stats.hostsAccepted++;
      registration.hostId = registration.hostId ?? this._newHostId();
      // A host that has not named its machine yet is not in any machine's
      // state until it does — either through the `?machine=` query of its
      // upgrade, or through its first `open`.
      if (registration.machine) {
        const state = this._ensureMachine(registration.machine);
        // A second window of the same machine is a second host, not a
        // replacement — they share the machine's device list.
        state.hosts.set(peer, new Set<string>());
        state.hostsById.set(registration.hostId, peer);
        this._restoreHost(peer, registration);
      }
      // A new connection is greeted with the relay's revision, before
      // anything else is sent on it. A host restored after a hibernation is
      // not a new connection, and is not greeted again.
      if (!registration.restored) {
        this._send(peer, { op: 'welcome', rev: RELAY_REVISION });
      }
      return;
    }

    if (registration.role === 'device') {
      this._stats.devicesAccepted++;
      const state = this._ensureMachine(registration.machine);
      // One connection per device: a new one replaces the old, and the old
      // one is revoked rather than left authorised.
      const previous = state.devices.get(registration.device);
      if (previous && previous !== peer) {
        this._revoke(previous);
        this._close(previous, 1000, 'replaced');
      }
      state.devices.set(registration.device, peer);
      const rooms = state.deviceRooms.get(registration.device) ?? new Set<string>();
      for (const room of registration.restored?.rooms ?? []) rooms.add(room);
      state.deviceRooms.set(registration.device, rooms);
      this._sendRooms(state);
      this._onStateChanged(registration.machine);
      return;
    }

    const state = this._ensureMachine(registration.machine);
    const previousPair = state.pairs.get(registration.pairId);
    if (previousPair && previousPair !== peer) {
      this._revoke(previousPair);
      this._close(previousPair, 1000, 'replaced');
    }
    state.pairs.set(registration.pairId, peer);
  }

  /**
   * Restore a host's state after a hibernation.
   *
   * The host restores **its own** rooms — the rooms it had opened. The
   * machine's shared state (the allowed devices, the pairing channels) comes
   * from the Durable Object's storage, not from here: putting it in every
   * host's attachment would both overflow the attachment's size limit and
   * make two windows claim each other's rooms.
   */
  private _restoreHost(peer: RelayPeer, registration: PeerRegistration): void {
    const restored = registration.restored;
    if (!restored) return;
    const state = this._ensureMachine(registration.machine);
    for (const room of restored.ownRooms ?? []) {
      if (state.roomOwners.has(room) && state.roomOwners.get(room) !== peer) continue;
      state.rooms.add(room);
      state.roomOwners.set(room, peer);
      state.hosts.get(peer)?.add(room);
    }
    this._onStateChanged(registration.machine);
  }

  /**
   * Forget a peer.
   *
   * Losing a host takes *its* rooms offline — the phones see the room go
   * away — but leaves the other windows of the machine alone. Losing a
   * device reports it as having left every room it was in.
   */
  public unregister(peer: RelayPeer): void {
    this._revoke(peer);
  }

  /**
   * Remove a peer from the table, and report what its departure means.
   *
   * This is the single place where a peer stops being authorised: a
   * replacement, a close, a removal from the allow-list and a teardown all
   * come through here, so none of them can leave a stale peer behind.
   */
  private _revoke(peer: RelayPeer): void {
    const registration = this._peers.get(peer);
    if (!registration) return;
    this._peers.delete(peer);

    const machine = this._machines.get(registration.machine);
    if (!machine) return;

    if (registration.role === 'host') {
      const rooms = machine.hosts.get(peer);
      if (!rooms) return;
      machine.hosts.delete(peer);
      if (registration.hostId && machine.hostsById.get(registration.hostId) === peer) {
        machine.hostsById.delete(registration.hostId);
        // What this connection announced goes with it: the machine is ready
        // for phones only while a connected window has spoken.
        machine.announcers.delete(registration.hostId);
      }
      for (const room of rooms) {
        machine.rooms.delete(room);
        if (machine.roomOwners.get(room) === peer) machine.roomOwners.delete(room);
        this._leaveRoom(machine, room, peer);
      }
      // The pairing channels this window opened go with it: the code it
      // showed is gone, and the phone needs a new one.
      for (const [pairId, hostId] of [...machine.pairOwners]) {
        if (hostId !== registration.hostId) continue;
        machine.pairOwners.delete(pairId);
        machine.announcedPairs.delete(pairId);
        const socket = machine.pairs.get(pairId);
        if (socket) {
          const refusal = pairRefusal('unknown');
          this._revoke(socket);
          this._close(socket, refusal.code, refusal.reason);
        }
      }
      // The machine is only offline when its last window goes away.
      if (machine.hosts.size > 0) {
        this._sendRooms(machine);
        this._onStateChanged(registration.machine);
        return;
      }
      // Tell the devices the rooms are gone *before* closing them — with the
      // same code a phone that connects now would be refused with.
      this._sendRooms(machine);
      const offline = deviceRefusal('offline');
      for (const device of machine.devices.values()) this._close(device, offline.code, offline.reason);
      for (const pair of machine.pairs.values()) this._close(pair, offline.code, offline.reason);
      machine.devices.clear();
      machine.deviceRooms.clear();
      machine.pairs.clear();
      machine.announcedPairs.clear();
      machine.pairOwners.clear();
      this._machines.delete(registration.machine);
      this._onStateChanged(registration.machine);
      return;
    }

    if (registration.role === 'device') {
      if (machine.devices.get(registration.device) !== peer) return;
      machine.devices.delete(registration.device);
      const rooms = machine.deviceRooms.get(registration.device) ?? new Set<string>();
      for (const room of rooms) {
        this._send(this._hostForRoom(machine, room), {
          op: 'deviceLeft',
          room,
          device: registration.device,
        });
      }
      machine.deviceRooms.delete(registration.device);
      this._onStateChanged(registration.machine);
      return;
    }

    if (machine.pairs.get(registration.pairId) === peer) {
      machine.pairs.delete(registration.pairId);
      this._onStateChanged(registration.machine);
    }
  }

  // ─── Message handling ──────────────────────────────────────────────────────

  /** Feed one text frame from a peer to the router. */
  public handleMessage(peer: RelayPeer, text: string): void {
    const parsed = decodeRelayEnvelope(text);
    if (!parsed.ok) {
      this._stats.framesMalformed++;
      this._onLog(`dropped a malformed envelope: ${parsed.reason}`);
      return;
    }
    const registration = this._peers.get(peer);
    if (!registration) {
      this._stats.framesDropped++;
      this._onLog('dropped a frame from a peer that is no longer connected');
      return;
    }
    switch (registration.role) {
      case 'host':
        this._handleHost(peer, registration, parsed.envelope);
        return;
      case 'device':
        this._handleDevice(peer, registration, parsed.envelope);
        return;
      case 'pair':
        this._handlePair(peer, registration, parsed.envelope);
        return;
    }
  }

  private _handleHost(
    peer: RelayPeer,
    registration: PeerRegistration,
    envelope: RelayEnvelope,
  ): void {
    // A host is bound to one machine. Until it says which, the only
    // operation it may send is the `open` that binds it.
    const bound = registration.machine;

    if (envelope.op === 'open') {
      if (bound && bound !== envelope.machine) {
        this._stats.framesMalformed++;
        this._onLog(
          `dropped an open for a second machine from one host: ${envelope.machine} (bound to ${bound})`,
        );
        return;
      }
      const state = this._ensureMachine(envelope.machine);

      if (bound) {
        // The host must still be one of the machine's hosts — a superseded
        // host cannot take a room back.
        if (!state.hosts.has(peer)) {
          this._stats.framesDropped++;
          this._onLog('dropped an open from a host that is no longer connected');
          return;
        }
      } else {
        // The first `open` binds the host to its machine.
        state.hosts.set(peer, new Set<string>());
        state.hostsById.set(registration.hostId ?? '', peer);
      }
      registration.machine = envelope.machine;

      // A room held by another connection of this machine is this window
      // coming back: the newer connection takes it over.
      const owner = state.roomOwners.get(envelope.room);
      if (owner && owner !== peer) {
        this._handOverRoom(state, envelope.room, owner);
      }
      if (!state.rooms.has(envelope.room) && state.rooms.size >= RELAY_MAX_ROOMS) {
        this._stats.framesDropped++;
        this._onLog(
          `dropped an open for a room beyond the limit of ${RELAY_MAX_ROOMS}: ${envelope.room}`,
        );
        return;
      }
      state.rooms.add(envelope.room);
      state.roomOwners.set(envelope.room, peer);
      state.hosts.get(peer)?.add(envelope.room);
      this._sendRooms(state);
      this._onStateChanged(envelope.machine);
      return;
    }

    // Everything else is machine-scoped and needs the binding.
    if (!bound) {
      this._stats.framesMalformed++;
      this._onLog(`dropped a ${envelope.op} from a host that has not opened a machine yet`);
      return;
    }

    const state = this._machines.get(bound);
    if (!state || !state.hosts.has(peer)) {
      this._stats.framesDropped++;
      this._onLog(`dropped a ${envelope.op} from a host that is no longer connected`);
      return;
    }

    switch (envelope.op) {
      case 'close': {
        // Only the host that opened a room may close it.
        if (state.roomOwners.get(envelope.room) !== peer) return;
        state.rooms.delete(envelope.room);
        state.roomOwners.delete(envelope.room);
        state.hosts.get(peer)?.delete(envelope.room);
        this._leaveRoom(state, envelope.room, peer);
        this._sendRooms(state);
        this._onStateChanged(bound);
        return;
      }
      case 'devices': {
        if (envelope.machine !== bound) {
          this._stats.framesMalformed++;
          this._onLog(`dropped a device list for another machine: ${envelope.machine}`);
          return;
        }
        state.allowedDevices = new Set(envelope.devices);
        if (registration.hostId) state.announcers.add(registration.hostId);
        // A device that is no longer on the list loses its connection at
        // once — it must not keep sending frames until it happens to
        // disconnect — and it is told why, with the code it would be refused
        // with if it connected now.
        const notPaired = deviceRefusal('not-paired');
        for (const [device, devicePeer] of [...state.devices]) {
          if (state.allowedDevices.has(device)) continue;
          this._revoke(devicePeer);
          this._close(devicePeer, notPaired.code, notPaired.reason);
        }
        this._onStateChanged(bound);
        return;
      }
      case 'pairOpen': {
        if (envelope.machine !== bound) {
          this._stats.framesMalformed++;
          this._onLog(`dropped a pairing channel for another machine: ${envelope.machine}`);
          return;
        }
        if (
          !state.announcedPairs.has(envelope.pairId) &&
          state.announcedPairs.size >= RELAY_MAX_PAIRS
        ) {
          this._stats.framesDropped++;
          this._onLog(
            `dropped a pairing channel beyond the limit of ${RELAY_MAX_PAIRS}: ${envelope.pairId}`,
          );
          return;
        }
        // A pairing channel belongs to the window that announced it.
        const owner = state.pairOwners.get(envelope.pairId);
        if (owner && owner !== registration.hostId) {
          this._stats.framesDropped++;
          this._onLog(
            `dropped a pairing channel another window already owns: ${envelope.pairId}`,
          );
          return;
        }
        state.announcedPairs.add(envelope.pairId);
        if (registration.hostId) state.pairOwners.set(envelope.pairId, registration.hostId);
        this._onStateChanged(bound);
        return;
      }
      case 'pairClose': {
        // Only the window that announced the channel may close it.
        const owner = state.pairOwners.get(envelope.pairId);
        if (owner && owner !== registration.hostId) {
          this._stats.framesDropped++;
          this._onLog(
            `dropped a pairing close for a channel another window owns: ${envelope.pairId}`,
          );
          return;
        }
        state.announcedPairs.delete(envelope.pairId);
        state.pairOwners.delete(envelope.pairId);
        const socket = state.pairs.get(envelope.pairId);
        if (socket) {
          this._revoke(socket);
          this._close(socket, 1000, 'pairing closed');
        }
        this._onStateChanged(bound);
        return;
      }
      case 'frame': {
        // A window writes only into its own rooms. The phone could not open
        // a frame labelled with a room it holds no session key for, but the
        // relay does not forward it in the first place.
        if (state.roomOwners.get(envelope.room) !== peer) {
          this._stats.framesDropped++;
          this._onLog(`dropped a frame for a room this window does not own: ${envelope.room}`);
          return;
        }
        const target = state.devices.get(envelope.device ?? '');
        if (!target) {
          this._stats.framesDropped++;
          this._onLog(`dropped a frame for a device that is not connected: ${envelope.device}`);
          return;
        }
        this._send(target, {
          op: 'frame',
          room: envelope.room,
          device: envelope.device,
          ct: envelope.ct,
        });
        return;
      }
      case 'pairFrame': {
        // Only the window that announced a pairing channel may send on it.
        if (state.pairOwners.get(envelope.pairId) !== registration.hostId) {
          this._stats.framesDropped++;
          this._onLog(
            `dropped a pairing frame on a channel this window does not own: ${envelope.pairId}`,
          );
          return;
        }
        const target = state.pairs.get(envelope.pairId);
        if (!target) {
          this._stats.framesDropped++;
          this._onLog(`dropped a pairing frame for a channel that is not open: ${envelope.pairId}`);
          return;
        }
        this._send(target, { op: 'pairFrame', pairId: envelope.pairId, ct: envelope.ct });
        return;
      }
      default:
        this._stats.framesMalformed++;
        this._onLog(`dropped an envelope the host may not send: ${envelope.op}`);
        return;
    }
  }

  private _handleDevice(
    peer: RelayPeer,
    registration: PeerRegistration,
    envelope: RelayEnvelope,
  ): void {
    const machine = this._machines.get(registration.machine);
    // A superseded device must not keep sending frames, and neither must a
    // device that is no longer on the machine's allow-list.
    if (
      !machine ||
      machine.devices.get(registration.device) !== peer ||
      !machine.allowedDevices.has(registration.device)
    ) {
      this._stats.framesDropped++;
      this._onLog('dropped a frame from a device that is not paired');
      return;
    }
    switch (envelope.op) {
      case 'frame': {
        if (machine.hosts.size === 0) {
          this._stats.framesDropped++;
          this._onLog('dropped a device frame: no host is online');
          return;
        }
        if (!machine.rooms.has(envelope.room)) {
          this._stats.framesDropped++;
          this._onLog(`dropped a device frame for a room that is not open: ${envelope.room}`);
          return;
        }
        // The device joins a room when it first sends a frame for it.
        const rooms = machine.deviceRooms.get(registration.device);
        if (rooms && !rooms.has(envelope.room)) {
          rooms.add(envelope.room);
          this._send(this._hostForRoom(machine, envelope.room), {
            op: 'deviceJoined',
            room: envelope.room,
            device: registration.device,
          });
          this._onStateChanged(registration.machine);
        }
        this._send(this._hostForRoom(machine, envelope.room), {
          op: 'frame',
          room: envelope.room,
          device: registration.device,
          ct: envelope.ct,
        });
        return;
      }
      // A device's connection carries room traffic only: pairing has its
      // own connection, admitted for one channel. A `pairFrame` here falls
      // through to the refusal below.
      default:
        this._stats.framesMalformed++;
        this._onLog(`dropped an envelope a device may not send: ${envelope.op}`);
        return;
    }
  }

  private _handlePair(
    peer: RelayPeer,
    registration: PeerRegistration,
    envelope: RelayEnvelope,
  ): void {
    if (envelope.op !== 'pairFrame') {
      this._stats.framesMalformed++;
      this._onLog(`dropped an envelope a pairing session may not send: ${envelope.op}`);
      return;
    }
    // The socket was admitted for one channel; it may not send frames for
    // another one.
    if (envelope.pairId !== registration.pairId) {
      this._stats.framesDropped++;
      this._onLog(
        `dropped a pairing frame for another channel: ${envelope.pairId} (admitted for ${registration.pairId})`,
      );
      return;
    }
    const machine = this._machines.get(registration.machine);
    if (
      !machine ||
      machine.pairs.get(registration.pairId) !== peer ||
      !machine.announcedPairs.has(registration.pairId)
    ) {
      this._stats.framesDropped++;
      this._onLog('dropped a pairing frame from a channel that is no longer open');
      return;
    }
    if (machine.hosts.size === 0) {
      this._stats.framesDropped++;
      this._onLog('dropped a pairing frame: no host is online');
      return;
    }
    this._send(this._hostForPair(machine, envelope.pairId), {
      op: 'pairFrame',
      pairId: envelope.pairId,
      ct: envelope.ct,
    });
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  /** A host id that cannot collide with a restored one. */
  private _newHostId(): string {
    return `host-${this._hostNonce}-${++this._hostCounter}`;
  }

  private _ensureMachine(machine: string): MachineState {
    let state = this._machines.get(machine);
    if (!state) {
      state = {
        hosts: new Map(),
        hostsById: new Map(),
        roomOwners: new Map(),
        rooms: new Set(),
        allowedDevices: new Set(),
        announcers: new Set(),
        devices: new Map(),
        deviceRooms: new Map(),
        announcedPairs: new Set(),
        pairOwners: new Map(),
        pairs: new Map(),
      };
      this._machines.set(machine, state);
    }
    return state;
  }

  /**
   * Take a room away from the connection that holds it, for a newer
   * connection of the same machine.
   *
   * The newer connection is the same window coming back (see the module
   * header). Refusing it would leave the window believing it is online while
   * its room stays with a dead connection — and is lost altogether once the
   * keep-alive closes that connection.
   *
   * The devices see the room go offline here, and come back when the newer
   * connection's `open` is applied: their encrypted sessions were with the
   * old connection, and they have to start new ones. The old connection is
   * closed once it holds no room.
   */
  private _handOverRoom(state: MachineState, room: string, previous: RelayPeer): void {
    this._leaveRoom(state, room, previous);
    state.rooms.delete(room);
    state.roomOwners.delete(room);
    const previousRooms = state.hosts.get(previous);
    previousRooms?.delete(room);
    this._sendRooms(state);
    this._onLog(`handed a room over to a newer connection of its window: ${room}`);
    if (previousRooms && previousRooms.size === 0) {
      this._revoke(previous);
      this._close(previous, 1000, 'replaced');
    }
  }

  /** The host that owns a room. */
  private _hostForRoom(machine: MachineState, room: string): RelayPeer | undefined {
    return machine.roomOwners.get(room);
  }

  /** The host that opened a pairing channel. */
  private _hostForPair(machine: MachineState, pairId: string): RelayPeer | undefined {
    const hostId = machine.pairOwners.get(pairId);
    return hostId ? machine.hostsById.get(hostId) : undefined;
  }

  /**
   * A room is gone: every device that had a session in it leaves it.
   *
   * Without this, a device that stayed in a closed room would not be
   * reported as joining it again when it is reopened.
   */
  private _leaveRoom(machine: MachineState, room: string, host: RelayPeer | undefined): void {
    for (const [device, rooms] of machine.deviceRooms) {
      if (!rooms.delete(room)) continue;
      this._send(host ?? this._hostForRoom(machine, room), { op: 'deviceLeft', room, device });
    }
  }

  private _sendRooms(state: MachineState): void {
    const envelope: RelayEnvelope = { op: 'rooms', rooms: [...state.rooms] };
    for (const device of state.devices.values()) this._send(device, envelope);
  }

  private _send(peer: RelayPeer | undefined, envelope: RelayEnvelope): void {
    if (!peer) return;
    try {
      peer.send(envelope);
    } catch (err) {
      this._stats.framesDropped++;
      this._onLog(`could not send an envelope: ${String(err)}`);
    }
  }

  /** Close a peer, tolerating a socket that is already gone. */
  private _close(peer: RelayPeer, code: number, reason: string): void {
    try {
      peer.close(code, reason);
    } catch {
      // The socket may already be gone.
    }
  }
}
