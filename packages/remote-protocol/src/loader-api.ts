/**
 * The loader's interface to the phone page's UI.
 *
 * Two builds meet on the phone, and they come from different places:
 *
 * - the **loader** is served by the user's relay and is updated rarely —
 *   whenever the relay's owner copies a new one in;
 * - the **UI** is delivered by the extension through the encrypted channel,
 *   so it always matches the extension in the window (design doc §8.1).
 *
 * The loader holds the key, the connection and the sessions; the UI shows
 * the rooms and the conversation. This interface is everything that passes
 * between them, published by the loader as `window.wingmanLoader` before the
 * UI runs. It is **versioned and only ever grows**: a UI checks
 * `apiVersion` before it uses what a later version added, and a loader never
 * takes away what an earlier one offered — an old loader must keep running
 * every newer UI it is sent.
 *
 * The loader is a pipe for the host's messages: it passes them on as they
 * arrive, and the UI applies the allow-list (`remote-allow-list.ts`), which
 * belongs to the extension and changes with it.
 *
 * ## Version 2: several computers
 *
 * A loader of version 2 keeps a pairing — and a connection — for every
 * computer the phone is paired with; one computer's UI runs at a time. What
 * version 2 adds is optional in the type below, so that a UI checks for it:
 * the computers ({@link WingmanLoaderApi.machines}, with the number of
 * questions waiting in each), the way to another computer or to the
 * loader's list of them ({@link WingmanLoaderApi.openMachine}), and the
 * service worker registration of this computer
 * ({@link WingmanLoaderApi.pushRegistration}) — every computer signs its
 * pushes with its own key, and a registration holds one subscription.
 */

import type { DeviceClientState, RoomInfo } from './remote-device-client.js';

/** The name the loader publishes its interface under. */
export const LOADER_API_GLOBAL = 'wingmanLoader';

/** The version of the interface this file describes. */
export const LOADER_API_VERSION = 2;

/** Stop listening. */
export type Unsubscribe = () => void;

/** A computer the phone is paired with, as the loader knows it — version 2. */
export interface LoaderMachine {
  /** The machine id. */
  readonly machine: string;
  /** The host app's name, from the pairing — absent for one made before loader 2. */
  readonly appName?: string;
  /** The computer's name, from the pairing. */
  readonly computerName?: string;
  /** The page's connection to it. */
  readonly connection: DeviceClientState['kind'];
  /** How many of its windows are listed. */
  readonly rooms: number;
  /** How many questions wait in its windows, as far as their hosts said. */
  readonly waiting: number;
  /** Whether it is the computer whose UI is running. */
  readonly open: boolean;
}

/** A push subscription, as far as a UI needs one — the browser's `PushSubscription` fits. */
export interface LoaderPushSubscription {
  readonly endpoint: string;
  readonly options?: { readonly applicationServerKey?: ArrayBuffer | null };
  toJSON(): unknown;
  unsubscribe(): Promise<boolean>;
}

/** A push manager, as far as a UI needs one — the browser's `PushManager` fits. */
export interface LoaderPushManager {
  getSubscription(): Promise<LoaderPushSubscription | null>;
  subscribe(options: {
    userVisibleOnly: true;
    applicationServerKey: Uint8Array;
  }): Promise<LoaderPushSubscription>;
}

/**
 * A service worker registration, as far as push needs one — the browser's
 * `ServiceWorkerRegistration` fits.
 */
export interface LoaderPushRegistration {
  readonly scope: string;
  readonly pushManager: LoaderPushManager;
}

/** The interface: version 1, and what version 2 added. */
export interface WingmanLoaderApi {
  /** Which version of this interface the loader offers. */
  readonly apiVersion: number;
  /** The loader's own version — the one the host checks. */
  readonly loaderVersion: string;
  /** The hash of the UI that is running — the one this page was started with. */
  readonly uiHash: string;

  /** The connection to the relay. */
  connection(): DeviceClientState;
  onConnection(listener: (state: DeviceClientState) => void): Unsubscribe;

  /** The windows of the computer. */
  rooms(): RoomInfo[];
  onRooms(listener: (rooms: readonly RoomInfo[]) => void): Unsubscribe;

  /** The room the page has open. */
  openRoomId(): string | undefined;
  /**
   * Open another room — or none, to show the list. A room whose UI is not
   * the one running is opened by starting the page again with that room.
   */
  openRoom(room: string | undefined): void;

  /**
   * The host's messages, room by room, in the order they came. The first
   * listener is given what arrived before the UI was running.
   */
  onHostMessages(
    listener: (room: string, messages: readonly Record<string, unknown>[]) => void,
  ): Unsubscribe;
  /** Inner messages the loader does not handle itself — a later extension's. */
  onOther(listener: (room: string, message: Record<string, unknown>) => void): Unsubscribe;

  /** Send a message of the UI to a room's host — a `WebviewMessage`. */
  sendClient(room: string, message: Record<string, unknown>): Promise<boolean>;
  /** Send an inner message of the UI's own (a push subscription, say). */
  sendInner(room: string, message: Record<string, unknown>): Promise<boolean>;

  /**
   * Forget the computer: delete its key. The page goes back to pairing —
   * or, from version 2, to the list of the other computers when there are.
   */
  forget(): Promise<void>;

  /** Version 2: the computer whose UI this is. */
  machine?(): LoaderMachine;
  /** Version 2: every computer the phone is paired with, in the order they were paired. */
  machines?(): LoaderMachine[];
  /** Version 2: the computers, after any change to any of them. */
  onMachines?(listener: (machines: readonly LoaderMachine[]) => void): Unsubscribe;
  /**
   * Version 2: open another computer's UI — or, with none, the loader's list
   * of the computers, where another one is paired. The page starts again.
   */
  openMachine?(machine: string | undefined): void;
  /**
   * Version 2: this computer's own service worker registration, to subscribe
   * to its pushes with — not the page's. Undefined when the browser has
   * none.
   */
  pushRegistration?(): Promise<LoaderPushRegistration | undefined>;
}

/** The loader's interface, if the page has one. */
export function loaderApi(): WingmanLoaderApi | undefined {
  const value = (globalThis as Record<string, unknown>)[LOADER_API_GLOBAL];
  if (!value || typeof value !== 'object') return undefined;
  const api = value as Partial<WingmanLoaderApi>;
  return typeof api.apiVersion === 'number' && api.apiVersion >= 1
    ? (value as WingmanLoaderApi)
    : undefined;
}
