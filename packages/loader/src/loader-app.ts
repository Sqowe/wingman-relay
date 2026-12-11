/**
 * The loader — what the relay serves, and what runs before an app's UI does.
 *
 * The loader is small and changes rarely: every user's relay serves it, and
 * a relay is updated whenever its owner gets to it. So it does only what has
 * to happen before an app's UI can run, and then hands over (design doc
 * §8.1):
 *
 * 1. **Pairing.** A phone is paired with a computer here — from the link in
 *    the QR code, scanned or pasted — and keeps its key in IndexedDB. Loader 2
 *    keeps a pairing for every computer: Sqowe Wingman on one, Sqowe Pilot on
 *    another, or both on one.
 * 2. **The connections.** One connection to the relay for every paired
 *    computer, all the time, and one encrypted session per window of each
 *    (`remote-device-client` of `@sqowe/remote-protocol`). A computer whose UI
 *    is not on screen has none of its windows opened: its host only says how
 *    many questions wait (`waiting`), which the list shows as a badge.
 * 3. **The UI.** One computer's UI runs at a time — the one the address
 *    names, else the only one; with several and none named, the page shows
 *    the list of the computers. The windows' greetings bring the UI of the
 *    installed app; the loader checks it, keeps it, and runs it from `blob:`
 *    URLs — with the interface of `loader-api` (`@sqowe/remote-protocol`)
 *    published first, so that the UI can reach its rooms and the other
 *    computers.
 *
 * Which room is opened: the one the address names, else the one opened last
 * on that computer, else the only one; with several and none of those, no
 * room — the UI shows its list. Another room, or another computer, is opened
 * by starting the page again there: the page is then that room's from the
 * start, its UI included (`address.ts`).
 *
 * Whether the page is on screen is said to each computer: to the one whose
 * UI is shown, and to all of them while the list is — a computer that is
 * told the page is on screen holds its pushes back, and a question in a
 * computer the user is not looking at must still reach the phone.
 *
 * Everything that touches the browser is handed in ({@link LoaderDeps}),
 * so that the tests run the loader without one.
 */

import {
  importDeviceKey,
  parsePairingFragment,
  PairClient,
  DeviceClient,
  readUiContainer,
  uiBytesMatch,
  unpackUiBundle,
  LOADER_API_VERSION,
  type RemoteCrypto,
  type PairClientState,
  type PairOutcome,
  type DeviceClientState,
  type RoomInfo,
  type RemoteGunzip,
  type RemoteUiFiles,
  type PhoneSocketFactory,
  type Unsubscribe,
  type WingmanLoaderApi,
  type LoaderMachine,
  type LoaderPushRegistration,
} from '@sqowe/remote-protocol';
import { readAddress, type PageAddress, type PageTarget } from './address';
import type { PushWorkers } from './platform';
import type { LoaderStore, StoredPairing } from './storage';
import { LOADER_VERSION } from './version';
import { APP_NAME, type LoaderView, type MachineRow, type Screen, type ScreenAction } from './view';

/**
 * The most host messages kept for a room before the UI listens.
 *
 * The UI listens a moment after it starts; this only bounds a page whose UI
 * never does.
 */
export const MAX_EARLY_MESSAGES = 10_000;

/**
 * The app of a pairing that names none: one made before loader 2, when
 * Sqowe Wingman was the only app that could make one.
 */
export const APP_BEFORE_LOADER_2 = 'Sqowe Wingman';

/** Where the page is, and how it moves. */
export interface LoaderLocation {
  /** The fragment, with its `#`. */
  hash(): string;
  /** Take the fragment out of the address — the pairing secret must not stay there. */
  clearHash(): void;
  /** Start the page again at a target (`address.ts`). */
  restart(target: PageTarget): void;
}

/** What the loader is given. */
export interface LoaderDeps {
  crypto: RemoteCrypto;
  store: LoaderStore;
  connect: PhoneSocketFactory;
  /** The relay's WebSocket address — the page's own server. */
  relayBase: string;
  /** The page's own origin: a pairing link must be for this relay. */
  pageOrigin: string;
  view: LoaderView;
  location: LoaderLocation;
  gunzip: RemoteGunzip;
  /** Run the UI: publish nothing, only add its files to the page. */
  runUi: (files: RemoteUiFiles) => Promise<void>;
  /** Publish the interface for the UI, before it runs. */
  publish: (api: WingmanLoaderApi) => void;
  /** Ask the browser to keep the page's storage. */
  persist: () => Promise<void>;
  /** The phone's name, as the browser suggests it. */
  deviceName: () => string;
  /** An iPhone outside its Home Screen app: its storage is not the app's. */
  inIosTab: () => boolean;
  /** The room opened last on each computer — remembered for the next start. */
  lastRoom: { get(machine: string): string | undefined; set(machine: string, room: string): void };
  /** The service worker registrations, one per computer. */
  workers: PushWorkers;
  visible: () => boolean;
  now: () => number;
  log: (line: string) => void;
}

/** A paired computer, and the page's connection to it. */
interface Link {
  pairing: StoredPairing;
  client: DeviceClient;
  rooms: readonly RoomInfo[];
  /** Whether the relay has listed the computer's windows yet. */
  roomsSeen: boolean;
}

/** The loader's state. */
type Phase =
  /** Pairing screens, or nothing yet. */
  | { kind: 'idle' }
  | { kind: 'pairing'; client?: PairClient }
  /** The list of the computers. */
  | { kind: 'list' }
  /** A computer's UI is being started. */
  | { kind: 'opening'; machine: string }
  | { kind: 'running'; machine: string; uiHash: string }
  | { kind: 'stopped' };

export class LoaderApp {
  private readonly _deps: LoaderDeps;
  private _phase: Phase = { kind: 'idle' };
  /** What the address asked for when the page started. */
  private _address: PageAddress = { rooms: false, machines: false };
  /** The paired computers, in the order they were paired. */
  private readonly _links = new Map<string, Link>();
  /** The room to open on the open computer, once its UI is ready. Undefined: its list. */
  private _target: string | undefined;
  /** The address asked for the computer's list of rooms: no room is opened on its own. */
  private _listAsked = false;
  /** Whether a UI is being started — one at a time. */
  private _starting = false;
  /** The rooms changed while a UI was being started. */
  private _roomsChangedWhileStarting = false;
  /** Whether a UI has run in this page: another UI only ever runs in a page of its own. */
  private _uiRan = false;
  /** Whether the page is on screen. */
  private _pageVisible: boolean;
  /** What happened to a computer that is no longer on the list. */
  private _notice: string | undefined;
  /** The service worker registrations, one per computer, as they were asked for. */
  private readonly _registrations = new Map<string, Promise<LoaderPushRegistration | undefined>>();
  /**
   * The steps of each computer's service worker, one after another: a
   * removal waits for a registration under way, so that a late one does not
   * outlive the computer it was for.
   */
  private readonly _workerSteps = new Map<string, Promise<unknown>>();
  private readonly _early = new Map<string, Record<string, unknown>[]>();
  private readonly _hostListeners = new Set<
    (room: string, messages: readonly Record<string, unknown>[]) => void
  >();
  private readonly _otherListeners = new Set<
    (room: string, message: Record<string, unknown>) => void
  >();
  private readonly _roomListeners = new Set<(rooms: readonly RoomInfo[]) => void>();
  private readonly _stateListeners = new Set<(state: DeviceClientState) => void>();
  private readonly _machineListeners = new Set<(machines: readonly LoaderMachine[]) => void>();

  constructor(deps: LoaderDeps) {
    this._deps = deps;
    this._pageVisible = deps.visible();
  }

  /** Start: read the address, then pair, or connect and show what it asks for. */
  public async start(): Promise<void> {
    const hash = this._deps.location.hash();
    const pairing = parsePairingLink(hash, this._deps.pageOrigin);
    if (pairing.kind !== 'none') {
      // The secret is in the address: it is taken out at once, before
      // anything else can see it or the page can be saved with it.
      this._deps.location.clearHash();
    }
    this._address = readAddress(hash);
    if (pairing.kind === 'link') {
      // The computers paired already stay within reach while another one is
      // paired: they are connected now, and every way out of the pairing —
      // given up, refused, failed — leads back to them.
      await this._restoreLinks();
      await this._askName(pairing.machine, pairing.secret);
      return;
    }
    await this._boot();
  }

  /** Stop: give a pairing up, close every connection. */
  public stop(): void {
    const phase = this._phase;
    this._phase = { kind: 'stopped' };
    if (phase.kind === 'pairing') phase.client?.cancel();
    for (const machine of [...this._links.keys()]) this._dropLink(machine);
  }

  /** The page went on or off screen. */
  public onVisible(visible: boolean): void {
    this._pageVisible = visible;
    this._updateVisibility();
    if (visible) for (const link of this._links.values()) link.client.reconnectNow();
  }

  /** The network came back. */
  public onOnline(): void {
    for (const link of this._links.values()) link.client.reconnectNow();
  }

  /** The computer whose UI is being started or runs. */
  private get _openId(): string | undefined {
    const phase = this._phase;
    return phase.kind === 'opening' || phase.kind === 'running' ? phase.machine : undefined;
  }

  // ─── The computers ────────────────────────────────────────────────────────

  /** Read the pairings, connect to every computer, and show what the address asks for. */
  private async _boot(): Promise<void> {
    let stored: StoredPairing[];
    try {
      stored = await this._deps.store.pairings();
    } catch (err) {
      this._deps.log(`the pairings could not be read: ${String(err)}`);
      this._show({
        kind: 'status',
        tone: 'error',
        title: 'This browser will not keep the pairing',
        detail:
          `${APP_NAME} keeps its keys in the browser's storage, and the storage cannot be used. ` +
          'A private window does that — open the page in a normal one.',
      });
      return;
    }
    if (this._phase.kind === 'stopped') return;
    if (stored.length === 0) {
      this._welcome();
      return;
    }
    this._sync(stored);
    this._choose();
  }

  /** Connect to the computers the phone is paired with, and show nothing of them yet. */
  private async _restoreLinks(): Promise<void> {
    let stored: StoredPairing[];
    try {
      stored = await this._deps.store.pairings();
    } catch (err) {
      // Pairing says so, when it cannot keep the key either.
      this._deps.log(`the pairings could not be read: ${String(err)}`);
      return;
    }
    if (this._phase.kind !== 'stopped') this._sync(stored);
  }

  /** One connection for each pairing, and none for a computer that has none. */
  private _sync(stored: readonly StoredPairing[]): void {
    for (const [machine, link] of [...this._links]) {
      const now = stored.find((pairing) => pairing.machine === machine);
      // Paired again: the old key is no use any more.
      if (!now || now.deviceId !== link.pairing.deviceId) this._dropLink(machine);
    }
    for (const pairing of stored) {
      const link = this._links.get(pairing.machine);
      if (link) link.pairing = pairing;
      else this._addLink(pairing);
    }
  }

  private _addLink(pairing: StoredPairing): void {
    const deps = this._deps;
    const machine = pairing.machine;
    const client: DeviceClient = new DeviceClient({
      crypto: deps.crypto,
      connect: deps.connect,
      relayBase: deps.relayBase,
      machine,
      deviceId: pairing.deviceId,
      deviceKey: pairing.key,
      loaderVersion: LOADER_VERSION,
      cachedUi: async () => (await deps.store.latestUi(machine))?.hash,
      keepBundle: async (bundle, expected) => {
        const result = await unpackUiBundle(deps.crypto, bundle, expected, deps.gunzip);
        if (!result.ok) {
          deps.log(`the UI was not kept: ${result.reason}`);
          return false;
        }
        await deps.store.useUi({ machine, hash: expected.uiHash, bytes: result.bytes, at: deps.now() });
        return true;
      },
      visible: this._visibleTo(machine),
      log: deps.log,
      events: {
        onState: (state) => this._onState(machine, client, state),
        onRooms: (rooms) => this._onRooms(machine, client, rooms),
        onHostMessages: (room, messages) => {
          if (this._isOpen(machine, client)) this._onHostMessages(room, messages);
        },
        onOther: (room, message) => {
          if (!this._isOpen(machine, client)) return;
          for (const listener of this._otherListeners) listener(room, message);
        },
      },
    });
    this._links.set(machine, { pairing, client, rooms: [], roomsSeen: false });
    // Its own service worker — registered at every start, so that the worker
    // that shows its pushes stays up to date.
    void this._registration(machine);
    client.start();
  }

  private _dropLink(machine: string): void {
    const link = this._links.get(machine);
    if (!link) return;
    // Gone from the table first: what the stopping client reports is not
    // listened to.
    this._links.delete(machine);
    link.client.stop();
  }

  /** Whether a client is the open computer's — the one whose UI starts or runs. */
  private _isOpen(machine: string, client: DeviceClient): boolean {
    return this._openId === machine && this._links.get(machine)?.client === client;
  }

  /** Open the computer the address names, or the only one — else show the list. */
  private _choose(): void {
    const address = this._address;
    if (!address.machines) {
      const named = address.machine === undefined ? undefined : this._links.get(address.machine);
      const only =
        address.machine === undefined && this._links.size === 1
          ? [...this._links.values()][0]
          : undefined;
      const link = named ?? only;
      if (link) {
        this._openComputer(link, address);
        return;
      }
    }
    this._showList();
  }

  /** Start showing a computer's UI. */
  private _openComputer(link: Link, address: PageAddress): void {
    this._target = address.room;
    this._listAsked = address.rooms;
    this._early.clear();
    this._phase = { kind: 'opening', machine: link.pairing.machine };
    this._updateVisibility();
    this._machinesChanged();
    // The connection is under way, or there already: act on where it is.
    this._showConnection(link);
    if (link.roomsSeen) this._reconcile(link);
  }

  /** Show the list of the computers. */
  private _showList(): void {
    this._phase = { kind: 'list' };
    this._early.clear();
    this._updateVisibility();
    this._machinesChanged();
  }

  /** Forget a computer from the list: its key, its connection, its service worker. */
  private async _forget(machine: string): Promise<void> {
    this._dropLink(machine);
    this._notice = undefined;
    if (this._links.size === 0) this._welcome();
    else this._machinesChanged();
    await this._cleanUp(machine);
  }

  /** What the phone keeps of a computer that is gone. */
  private async _cleanUp(machine: string): Promise<void> {
    this._registrations.delete(machine);
    try {
      await this._deps.store.clearPairing(machine);
    } catch (err) {
      this._deps.log(`the key could not be deleted: ${String(err)}`);
    }
    // After any registration under way: one that ends later would leave the
    // computer's worker — and its push subscription — behind.
    try {
      await this._workerStep(machine, () => this._deps.workers.unregister(machine));
    } catch (err) {
      this._deps.log(`the service worker of ${machine} was not removed: ${String(err)}`);
    }
  }

  /**
   * A computer's registration — asked for once per page, and only for a
   * computer the phone is paired with.
   */
  private _registration(machine: string): Promise<LoaderPushRegistration | undefined> {
    if (!this._links.has(machine)) return Promise.resolve(undefined);
    let registration = this._registrations.get(machine);
    if (!registration) {
      const asked: Promise<LoaderPushRegistration | undefined> = this._workerStep(machine, () =>
        this._deps.workers.register(machine),
      ).catch((err: unknown) => {
        this._deps.log(`the service worker of ${machine} was not registered: ${String(err)}`);
        if (this._registrations.get(machine) === asked) this._registrations.delete(machine);
        return undefined;
      });
      registration = asked;
      this._registrations.set(machine, registration);
    }
    return registration;
  }

  /** Run a step of a computer's service worker after the steps before it. */
  private _workerStep<T>(machine: string, step: () => Promise<T>): Promise<T> {
    const before = this._workerSteps.get(machine) ?? Promise.resolve();
    const run = before.then(step, step);
    const settled = run.catch(() => undefined);
    this._workerSteps.set(machine, settled);
    // The queue lets go of a computer whose steps are all done.
    void settled.then(() => {
      if (this._workerSteps.get(machine) === settled) this._workerSteps.delete(machine);
    });
    return run;
  }

  /** Whether the page counts as on screen for a computer. */
  private _visibleTo(machine: string): boolean {
    return this._pageVisible && (this._phase.kind === 'list' || this._openId === machine);
  }

  private _updateVisibility(): void {
    for (const [machine, link] of this._links) link.client.setVisible(this._visibleTo(machine));
  }

  /** Something about a computer changed: the list and the UI hear of it. */
  private _machinesChanged(): void {
    if (this._phase.kind === 'list') {
      this._show({
        kind: 'machines',
        machines: this._rows(),
        ...(this._notice ? { notice: this._notice } : {}),
        onPair: () => this._welcome(),
      });
    }
    if (this._machineListeners.size === 0) return;
    const machines = this._machines();
    for (const listener of this._machineListeners) listener(machines);
  }

  private _rows(): MachineRow[] {
    return [...this._links.values()].map((link) => {
      const { machine, computerName } = link.pairing;
      return {
        machine,
        title: appNameOf(link.pairing),
        ...(computerName ? { subtitle: computerName } : {}),
        status: connectionWords(link.client.state, link.rooms),
        tone: connectionTone(link.client.state, link.rooms),
        waiting: waitingOf(link.rooms),
        onOpen: () => this._deps.location.restart({ machine }),
        onForget: () => void this._forget(machine),
      };
    });
  }

  private _machines(): LoaderMachine[] {
    return [...this._links.values()].map((link) => this._machineOf(link));
  }

  private _machineOf(link: Link): LoaderMachine {
    const { machine, appName, computerName } = link.pairing;
    return {
      machine,
      ...(appName !== undefined ? { appName } : {}),
      ...(computerName !== undefined ? { computerName } : {}),
      connection: link.client.state.kind,
      rooms: link.rooms.length,
      waiting: waitingOf(link.rooms),
      open: machine === this._openId,
    };
  }

  /** The button that leads to the list of the computers. */
  private _listAction(): ScreenAction {
    return { label: 'Your computers', run: () => this._deps.location.restart({ machines: true }) };
  }

  // ─── Pairing ──────────────────────────────────────────────────────────────

  private _welcome(error?: string): void {
    this._phase = { kind: 'idle' };
    this._updateVisibility();
    this._show({
      kind: 'welcome',
      iosTab: this._deps.inIosTab(),
      ...(error ? { error } : {}),
      onLink: (text) => {
        const link = parsePairingLink(text.trim(), this._deps.pageOrigin);
        if (link.kind === 'link') {
          void this._askName(link.machine, link.secret);
          return;
        }
        this._welcome(
          link.kind === 'elsewhere'
            ? 'This code belongs to another relay. Open its link on the phone instead.'
            : 'That is not a pairing link. Make a new code on the computer.',
        );
      },
      ...(this._links.size > 0 ? { onBack: () => this._showList() } : {}),
    });
  }

  private async _askName(machine: string, secret: Uint8Array): Promise<void> {
    let replacing = false;
    try {
      replacing = (await this._deps.store.pairing(machine)) !== undefined;
    } catch {
      // Reading failed; pairing will say so when it tries to keep the key.
    }
    this._phase = { kind: 'idle' };
    this._updateVisibility();
    this._show({
      kind: 'name',
      name: this._deps.deviceName(),
      replacing,
      iosTab: this._deps.inIosTab(),
      onPair: (name) => void this._pair(machine, secret, name),
      onCancel: () => {
        if (this._links.size > 0) this._showList();
        else void this._boot();
      },
    });
  }

  private async _pair(machine: string, secret: Uint8Array, name: string): Promise<void> {
    const deps = this._deps;
    const client = new PairClient({
      crypto: deps.crypto,
      connect: deps.connect,
      relayBase: deps.relayBase,
      machine,
      secret,
      name,
      keep: async (accepted) => {
        const key = await importDeviceKey(deps.crypto, accepted.deviceKey);
        // The bytes are not kept: from here on the key is an object the
        // page cannot read back.
        accepted.deviceKey.fill(0);
        await deps.store.setPairing({
          machine: accepted.machine,
          deviceId: accepted.deviceId,
          key,
          pairedAt: deps.now(),
          ...(accepted.appName !== undefined ? { appName: accepted.appName } : {}),
          ...(accepted.computerName !== undefined ? { computerName: accepted.computerName } : {}),
        });
      },
      discard: async ({ machine: paired, deviceId }) => {
        const stored = await deps.store.pairing(paired);
        if (stored?.deviceId === deviceId) await deps.store.clearPairing(paired);
      },
      onState: (state) => this._showPairState(state, client),
      log: deps.log,
    });
    this._phase = { kind: 'pairing', client };
    const outcome = await client.run();
    if (this._phase.kind !== 'pairing' || this._phase.client !== client) return;
    await this._afterPairing(client, outcome);
  }

  private _showPairState(state: PairClientState, client: PairClient): void {
    if (this._phase.kind !== 'pairing' || this._phase.client !== client) return;
    this._show({
      kind: 'waiting',
      step: state,
      onCancel: () => client.cancel(),
    });
  }

  private async _afterPairing(client: PairClient, outcome: PairOutcome): Promise<void> {
    // Every wait below can outlast the pairing — the page may have been
    // stopped or sent elsewhere meanwhile: it goes on only while this
    // pairing is still the page's.
    const current = (): boolean => this._phase.kind === 'pairing' && this._phase.client === client;
    if (outcome.kind === 'paired') {
      try {
        await this._deps.persist();
      } catch (err) {
        this._deps.log(`the browser would not promise to keep the storage: ${String(err)}`);
      }
      if (!current()) return;
      let stored: StoredPairing | undefined;
      try {
        stored = await this._deps.store.pairing(outcome.machine);
      } catch (err) {
        this._deps.log(`the pairing could not be read back: ${String(err)}`);
      }
      if (!current()) return;
      if (!stored || stored.deviceId !== outcome.deviceId) {
        this._welcome(
          'The browser did not keep the key. Use a normal (not private) window, make a new ' +
            'code on the computer and try again.',
        );
        return;
      }
      if (this._uiRan) {
        // A UI ran in this page already: the new computer's starts in a page
        // of its own.
        this._deps.location.restart({ machine: stored.machine });
        return;
      }
      this._address = { machine: stored.machine, rooms: false, machines: false };
      await this._boot();
      return;
    }
    if (outcome.kind === 'cancelled') {
      if (this._links.size > 0) this._showList();
      else this._welcome();
      return;
    }
    this._welcome(pairingProblem(outcome));
  }

  // ─── The open computer ────────────────────────────────────────────────────

  private _onState(machine: string, client: DeviceClient, state: DeviceClientState): void {
    const link = this._links.get(machine);
    if (!link || link.client !== client) return;
    const open = machine === this._openId;
    if (open) for (const listener of this._stateListeners) listener(state);
    if (state.kind === 'unpaired') {
      void this._unpaired(machine, state.reason);
      return;
    }
    this._machinesChanged();
    if (!open || this._phase.kind === 'running') return;
    this._showConnection(link);
  }

  /** The open computer's connection, before its UI runs. */
  private _showConnection(link: Link): void {
    const app = appNameOf(link.pairing);
    const computer = link.pairing.computerName;
    const back = { secondary: this._listAction() };
    switch (link.client.state.kind) {
      case 'connecting':
        this._show({
          kind: 'status',
          tone: 'progress',
          title: computer ? `Connecting to ${computer}…` : 'Connecting to your computer…',
          ...back,
        });
        return;
      case 'online':
        this._show({ kind: 'status', tone: 'progress', title: `Looking for windows of ${app}…`, ...back });
        return;
      case 'offline':
        this._show({
          kind: 'status',
          tone: 'waiting',
          title: computer ? `${computer} is offline` : 'Your computer is offline',
          detail:
            `No window of ${app} has Remote Control running. Start it there — ` +
            'this page connects by itself.',
          ...back,
        });
        return;
      case 'reconnecting':
        this._show({
          kind: 'status',
          tone: 'waiting',
          title: 'Connection lost',
          detail: 'Trying again…',
          ...back,
        });
        return;
      default:
        return;
    }
  }

  private async _unpaired(machine: string, reason: 'not-paired' | 'revoked'): Promise<void> {
    const link = this._links.get(machine);
    if (!link) return;
    const wasOpen = machine === this._openId;
    const app = appNameOf(link.pairing);
    const label = describePairing(link.pairing);
    this._dropLink(machine);
    if (wasOpen) {
      this._phase = { kind: 'idle' };
      this._updateVisibility();
    }
    await this._cleanUp(machine);
    if (this._phase.kind === 'stopped') return;
    if (wasOpen) {
      this._show({
        kind: 'status',
        tone: 'error',
        title: 'This phone is not paired any more',
        detail:
          reason === 'revoked'
            ? `It was removed in ${app}. Pair it again to continue.`
            : `${label} does not know this phone. Pair it again to continue.`,
        action: { label: 'Pair again', run: () => this._welcome() },
        ...(this._links.size > 0 ? { secondary: this._listAction() } : {}),
      });
      return;
    }
    this._notice =
      reason === 'revoked'
        ? `${label} removed this phone.`
        : `${label} does not know this phone any more.`;
    if (this._phase.kind === 'list' && this._links.size === 0) {
      this._welcome(this._notice);
      return;
    }
    this._machinesChanged();
  }

  private _onRooms(machine: string, client: DeviceClient, rooms: readonly RoomInfo[]): void {
    const link = this._links.get(machine);
    if (!link || link.client !== client) return;
    link.rooms = rooms;
    link.roomsSeen = true;
    this._machinesChanged();
    if (machine !== this._openId) return;
    for (const listener of this._roomListeners) listener(rooms);
    this._reconcile(link);
  }

  /** Act on the open computer's latest rooms — now, or once the UI that is starting has started. */
  private _reconcile(link: Link): void {
    const rooms = link.rooms;
    const phase = this._phase;
    const machine = link.pairing.machine;
    if (phase.kind === 'running') {
      if (phase.machine !== machine) return;
      // The open room's window now runs another version of the app — it was
      // updated and reloaded: the page starts again on it, with its UI.
      const open = rooms.find((room) => room.room === link.client.openRoomId);
      if (open?.state === 'ready' && open.uiHash && open.uiHash !== phase.uiHash) {
        this._deps.location.restart({ machine, room: open.room });
      }
      return;
    }
    if (phase.kind !== 'opening' || phase.machine !== machine) return;
    if (this._starting) {
      // A UI is being started: what changed is looked at when it has — the
      // change may be the very room it starts from.
      this._roomsChangedWhileStarting = true;
      return;
    }
    void this._chooseRoom(link);
  }

  /** Choose the room to open, and start the UI once it is ready. */
  private async _chooseRoom(link: Link): Promise<void> {
    const rooms = link.rooms;
    const app = appNameOf(link.pairing);
    const machine = link.pairing.machine;
    const back = { secondary: this._listAction() };
    if (rooms.length === 0) {
      this._show({
        kind: 'status',
        tone: 'waiting',
        title: `No window of ${app} is connected`,
        detail: `Start Remote Control in a window of ${app} — it appears here by itself.`,
        ...back,
      });
      return;
    }
    const target = this._pickRoom(link);
    if (target) {
      if (target.state === 'connecting') {
        this._show({
          kind: 'status',
          tone: 'progress',
          title: `Opening ${target.name ?? 'the window'}…`,
          ...back,
        });
        return;
      }
      if (target.state === 'failed') {
        const others = rooms.some((room) => room.room !== target.room && room.state === 'ready');
        this._show({
          kind: 'status',
          tone: 'error',
          title: target.problem?.message ?? 'This window cannot be opened.',
          ...(target.problem?.code === 'update-relay'
            ? { detail: `The page your relay serves is older than this version of ${app}.` }
            : {}),
          ...(others
            ? {
                action: {
                  label: 'Show the other windows',
                  run: () => this._deps.location.restart({ machine, rooms: true }),
                },
              }
            : {}),
          ...back,
        });
        return;
      }
      await this._startUi(link, target, target.room);
      return;
    }
    const ready = rooms.find((room) => room.state === 'ready' && room.uiHash);
    if (!ready) {
      const failed = rooms.every((room) => room.state === 'failed');
      this._show(
        failed
          ? {
              kind: 'status',
              tone: 'error',
              title: rooms[0]?.problem?.message ?? 'No window can be opened.',
              ...back,
            }
          : { kind: 'status', tone: 'progress', title: 'Opening your windows…', ...back },
      );
      return;
    }
    await this._startUi(link, ready, undefined);
  }

  /** The room the page is to open, if it is listed. */
  private _pickRoom(link: Link): RoomInfo | undefined {
    if (this._listAsked) return undefined;
    const rooms = link.rooms;
    const byId = (id: string | undefined): RoomInfo | undefined =>
      id === undefined ? undefined : rooms.find((room) => room.room === id);
    return (
      byId(this._target) ??
      byId(this._deps.lastRoom.get(link.pairing.machine)) ??
      (rooms.length === 1 ? rooms[0] : undefined)
    );
  }

  /** Check the kept UI of a room, publish the interface, and run the UI. */
  private async _startUi(link: Link, source: RoomInfo, open: string | undefined): Promise<void> {
    const hash = source.uiHash;
    if (!hash) return;
    const machine = link.pairing.machine;
    const client = link.client;
    const app = appNameOf(link.pairing);
    const opening = (): boolean =>
      this._links.get(machine) === link &&
      this._phase.kind === 'opening' &&
      this._phase.machine === machine;
    this._starting = true;
    this._roomsChangedWhileStarting = false;
    try {
      const files = await this._keptUi(machine, hash);
      if (!opening()) return;
      // The rooms may have changed while the kept UI was read: the room this
      // UI came from must still offer it — a window that reloaded with an
      // updated app, failed or closed meanwhile is not run from. The latest
      // rooms are looked at again when the start ends.
      const now = link.rooms.find((room) => room.room === source.room);
      if (now?.state !== 'ready' || now.uiHash !== hash) {
        this._roomsChangedWhileStarting = true;
        return;
      }
      if (!files) {
        this._show({
          kind: 'status',
          tone: 'error',
          title: `The page ${app} sent could not be read`,
          detail: 'Reload the page to fetch it again.',
          action: { label: 'Reload', run: () => this._deps.location.restart({ machine }) },
          secondary: this._listAction(),
        });
        return;
      }
      // The room is opened before the UI runs: its catch-up is on its way
      // while the UI starts, and waits for it here (onHostMessages).
      if (open !== undefined) {
        client.openRoom(open);
        this._deps.lastRoom.set(machine, open);
      }
      this._phase = { kind: 'running', machine, uiHash: hash };
      this._uiRan = true;
      this._deps.publish(this._api(link, hash));
      this._show({ kind: 'hidden' });
      try {
        await this._deps.runUi(files);
      } catch (err) {
        this._deps.log(`the UI did not start: ${String(err)}`);
        this._show({
          kind: 'status',
          tone: 'error',
          title: `The page ${app} sent did not start`,
          action: { label: 'Reload', run: () => this._deps.location.restart({ machine }) },
          secondary: this._listAction(),
        });
      }
    } finally {
      this._starting = false;
      // What changed while the UI was started is acted on now: nothing
      // promises that another change will come and do it.
      if (this._roomsChangedWhileStarting && this._links.get(machine) === link) {
        this._roomsChangedWhileStarting = false;
        this._reconcile(link);
      }
    }
  }

  /**
   * The kept UI, checked again: a cache is checked before every run (§8.1,
   * step 4). A UI that no longer matches its hash is not run.
   */
  private async _keptUi(machine: string, hash: string): Promise<RemoteUiFiles | undefined> {
    const deps = this._deps;
    let kept;
    try {
      kept = await deps.store.ui(hash);
    } catch (err) {
      deps.log(`the kept UI could not be read: ${String(err)}`);
      return undefined;
    }
    if (!kept || !(await uiBytesMatch(deps.crypto, kept.bytes, hash))) {
      if (kept) {
        deps.log('the kept UI does not match its hash — it is dropped');
        await deps.store.deleteUi(hash).catch(() => undefined);
      }
      return undefined;
    }
    const files = readUiContainer(kept.bytes);
    if (files) {
      await deps.store
        .useUi({ machine, hash, bytes: kept.bytes, at: deps.now() })
        .catch(() => undefined);
    }
    return files ?? undefined;
  }

  // ─── The UI's side ────────────────────────────────────────────────────────

  private _onHostMessages(room: string, messages: readonly Record<string, unknown>[]): void {
    if (this._hostListeners.size > 0) {
      for (const listener of this._hostListeners) listener(room, messages);
      return;
    }
    // The UI is not listening yet: the messages wait for it, in order.
    const early = this._early.get(room) ?? [];
    early.push(...messages);
    if (early.length > MAX_EARLY_MESSAGES) early.splice(0, early.length - MAX_EARLY_MESSAGES);
    this._early.set(room, early);
  }

  private _api(link: Link, uiHash: string): WingmanLoaderApi {
    const deps = this._deps;
    const client = link.client;
    const machine = link.pairing.machine;
    const listen = <T>(set: Set<T>, listener: T): Unsubscribe => {
      set.add(listener);
      return () => set.delete(listener);
    };
    const api: WingmanLoaderApi = {
      apiVersion: LOADER_API_VERSION,
      loaderVersion: LOADER_VERSION,
      uiHash,
      connection: () => client.state,
      onConnection: (listener) => listen(this._stateListeners, listener),
      rooms: () => client.rooms(),
      onRooms: (listener) => listen(this._roomListeners, listener),
      openRoomId: () => client.openRoomId,
      openRoom: (room) => {
        if (room === client.openRoomId) return;
        deps.location.restart(room === undefined ? { machine, rooms: true } : { machine, room });
      },
      onHostMessages: (listener) => {
        const first = this._hostListeners.size === 0;
        this._hostListeners.add(listener);
        if (first) {
          // What came before the UI listened is handed over, room by room.
          for (const [room, messages] of this._early) listener(room, messages);
          this._early.clear();
        }
        return () => this._hostListeners.delete(listener);
      },
      onOther: (listener) => listen(this._otherListeners, listener),
      sendClient: (room, message) => client.sendClient(room, message),
      sendInner: (room, message) => client.sendInner(room, message),
      forget: async () => {
        const others = [...this._links.keys()].some((other) => other !== machine);
        this.stop();
        await this._cleanUp(machine);
        deps.location.restart(others ? { machines: true } : undefined);
      },
      machine: () => this._machineOf(link),
      machines: () => this._machines(),
      onMachines: (listener) => listen(this._machineListeners, listener),
      openMachine: (other) => {
        if (other === machine) return;
        deps.location.restart(other === undefined ? { machines: true } : { machine: other });
      },
      pushRegistration: () => this._registration(machine),
    };
    return Object.freeze(api);
  }

  private _show(screen: Screen): void {
    this._deps.view.show(screen);
  }
}

// ─── Names and words ─────────────────────────────────────────────────────────

/** The app a pairing is with. */
export function appNameOf(pairing: StoredPairing): string {
  return pairing.appName ?? APP_BEFORE_LOADER_2;
}

/** A pairing in a sentence: "Sqowe Wingman on MacBook", or the app alone. */
export function describePairing(pairing: StoredPairing): string {
  return pairing.computerName
    ? `${appNameOf(pairing)} on ${pairing.computerName}`
    : appNameOf(pairing);
}

/** How many questions wait in a computer's windows, as far as they said. */
export function waitingOf(rooms: readonly RoomInfo[]): number {
  let total = 0;
  for (const room of rooms) total += room.waiting ?? 0;
  return total;
}

/** A computer's connection in a few words, for the list. */
export function connectionWords(state: DeviceClientState, rooms: readonly RoomInfo[]): string {
  switch (state.kind) {
    case 'connecting':
      return 'Connecting…';
    case 'online':
      return rooms.length === 0
        ? 'No window is connected'
        : rooms.length === 1
          ? '1 window'
          : `${rooms.length} windows`;
    case 'offline':
      return 'Offline';
    case 'reconnecting':
      return 'Connection lost — trying again';
    case 'unpaired':
      return 'Not paired any more';
    case 'stopped':
      return 'Not connected';
  }
}

function connectionTone(state: DeviceClientState, rooms: readonly RoomInfo[]): MachineRow['tone'] {
  if (state.kind === 'unpaired') return 'problem';
  return state.kind === 'online' && rooms.length > 0 ? 'ready' : 'waiting';
}

// ─── The pairing link ────────────────────────────────────────────────────────

/** What a text the user scanned or pasted is. */
export type PairingLinkResult =
  | { kind: 'link'; machine: string; secret: Uint8Array }
  /** A pairing link — for another relay. */
  | { kind: 'elsewhere' }
  | { kind: 'none' };

/**
 * Read a pairing link: a whole link, or the fragment of one.
 *
 * A whole link must be for **this** relay: the code was made for the relay
 * whose address it carries, and this page can only reach its own.
 */
export function parsePairingLink(text: string, pageOrigin: string): PairingLinkResult {
  let fragment = text;
  if (/^https?:\/\//i.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return { kind: 'none' };
    }
    fragment = url.hash;
    const parsed = parsePairingFragment(fragment);
    if (!parsed) return { kind: 'none' };
    if (url.origin !== new URL(pageOrigin).origin) return { kind: 'elsewhere' };
    return { kind: 'link', ...parsed };
  }
  const parsed = parsePairingFragment(fragment);
  return parsed ? { kind: 'link', ...parsed } : { kind: 'none' };
}

/** What to tell the user about a pairing that did not end paired. */
export function pairingProblem(outcome: Exclude<PairOutcome, { kind: 'paired' }>): string {
  switch (outcome.kind) {
    case 'refused':
      return 'The computer did not approve this phone.';
    case 'expired':
      return 'The code ran out before it was approved. Make a new one on the computer.';
    case 'unknown-code':
      return 'This code has expired or was used already. Make a new one on the computer.';
    case 'offline':
      return 'The window that showed the code is not connected. Make a new code.';
    case 'unreachable':
      return 'The relay could not be reached. Check the connection and try again.';
    case 'lost':
      return 'The connection dropped during pairing. Make a new code on the computer.';
    case 'not-kept':
      return 'The browser could not keep the key. A private window cannot — use a normal one.';
    case 'failed':
      return 'Pairing failed. Make a new code on the computer and try again.';
    case 'cancelled':
      return '';
  }
}
