/**
 * What the phone keeps: its pairings and the UIs it was given.
 *
 * Both live in IndexedDB. A **device key** is kept as a key object —
 * imported non-extractable (`importDeviceKey`), so the page's own code cannot
 * read it back out — and IndexedDB can hold such an object as it is. A
 * **UI** is kept as the container's bytes and checked against its hash
 * before every run (design doc §8.1, step 4).
 *
 * **One pairing per computer** (loader 2). A pairing is kept under its
 * machine's id — as loader 1 kept its only one, so a pairing made by loader 1
 * is read as it is. Pairing a computer again replaces its pairing and no
 * other. A pairing made before loader 2 carries no names.
 *
 * **The UIs are kept per computer**: the {@link KEPT_UIS} each paired
 * computer used last. A UI two computers use is kept once. A UI kept by
 * loader 1 has no record of who used it: it counts as used by every
 * computer, when it was last used, until a computer uses it again.
 *
 * The rest of the loader sees only {@link LoaderStore}; the tests give it a
 * store in memory.
 */

import type { RemoteCryptoKey } from '@sqowe/remote-protocol';

/** The phone's pairing with one computer. */
export interface StoredPairing {
  machine: string;
  deviceId: string;
  /** The device key — a non-extractable key object. */
  key: RemoteCryptoKey;
  /** When it was paired, epoch ms. */
  pairedAt: number;
  /** The host app's name, from the pairing — absent for one made before loader 2. */
  appName?: string;
  /** The computer's name, from the pairing. */
  computerName?: string;
}

/** A UI the phone was given. */
export interface StoredUi {
  /** SHA-256 of the container, hex. */
  hash: string;
  /** The container's bytes. */
  bytes: Uint8Array;
  /** When any computer last kept or ran it, epoch ms. */
  usedAt: number;
  /** When each computer last kept or ran it — absent on a UI kept by loader 1. */
  usedBy?: Record<string, number>;
}

/** A computer kept or ran a UI. */
export interface UiUse {
  machine: string;
  hash: string;
  bytes: Uint8Array;
  /** When, epoch ms. */
  at: number;
}

/** What the loader keeps. */
export interface LoaderStore {
  /** Every pairing, the oldest first. */
  pairings(): Promise<StoredPairing[]>;
  pairing(machine: string): Promise<StoredPairing | undefined>;
  /** Keep a pairing: it replaces the one of the same computer, and no other. */
  setPairing(pairing: StoredPairing): Promise<void>;
  /** Forget a computer: its pairing, and the UIs only it used. */
  clearPairing(machine: string): Promise<void>;
  /** The UI a computer kept or ran last. */
  latestUi(machine: string): Promise<StoredUi | undefined>;
  ui(hash: string): Promise<StoredUi | undefined>;
  /** Keep a UI a computer gave or ran; what no computer keeps any more is let go. */
  useUi(use: UiUse): Promise<void>;
  /** Let a UI go — one that no longer matches its hash. */
  deleteUi(hash: string): Promise<void>;
}

/**
 * How many UIs are kept for each computer.
 *
 * Two: two windows of one computer can run two versions of an app for a
 * while — an update that one window has not been reloaded for — and a page
 * that moves between them should not fetch the UI every time.
 */
export const KEPT_UIS = 2;

/**
 * A record's own entry for a computer. A machine id is the computer's to
 * choose: `constructor` or `__proto__` must not find what every object
 * inherits.
 */
function ownEntry(record: Record<string, number>, machine: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(record, machine) ? record[machine] : undefined;
}

/** When a computer last used a UI — every computer, for a UI kept by loader 1. */
export function usedAtBy(ui: StoredUi, machine: string): number | undefined {
  return ui.usedBy ? ownEntry(ui.usedBy, machine) : ui.usedAt;
}

/** The UI a computer used last, among `uis`. */
export function latestUiOf(uis: readonly StoredUi[], machine: string): StoredUi | undefined {
  let latest: StoredUi | undefined;
  let latestAt = -Infinity;
  for (const ui of uis) {
    const at = usedAtBy(ui, machine);
    if (at !== undefined && at > latestAt) {
      latest = ui;
      latestAt = at;
    }
  }
  return latest;
}

/**
 * The UIs to keep after a computer used one: for every computer — every one
 * the phone is paired with (`paired`), and every one a UI says used it —
 * the {@link KEPT_UIS} it used last.
 *
 * The UI used replaces a copy of itself, and its record of use is merged. It
 * is not kept when its computer used newer ones since — a write that
 * arrives late does not push a newer UI out. The paired computers count even
 * when they have used none yet: a UI kept by loader 1 is still theirs.
 */
export function keptUis(
  stored: readonly StoredUi[],
  use: UiUse,
  paired: readonly string[] = [],
): StoredUi[] {
  const existing = stored.find((ui) => ui.hash === use.hash);
  const used: StoredUi = existing
    ? {
        ...existing,
        usedAt: Math.max(existing.usedAt, use.at),
        usedBy: {
          ...(existing.usedBy ?? {}),
          [use.machine]: Math.max(
            (existing.usedBy && ownEntry(existing.usedBy, use.machine)) ?? -Infinity,
            use.at,
          ),
        },
      }
    : { hash: use.hash, bytes: use.bytes, usedAt: use.at, usedBy: { [use.machine]: use.at } };
  const all = [used, ...stored.filter((ui) => ui.hash !== use.hash)];
  return keptFor(all, paired);
}

/**
 * The UIs to keep after a computer is forgotten: it no longer counts as a
 * user of any, and a UI no computer used any more is let go. A UI kept by
 * loader 1 stays until the computers that do count let it go.
 */
export function withoutMachine(stored: readonly StoredUi[], machine: string): StoredUi[] {
  const out: StoredUi[] = [];
  for (const ui of stored) {
    if (!ui.usedBy || ownEntry(ui.usedBy, machine) === undefined) {
      out.push(ui);
      continue;
    }
    const usedBy = { ...ui.usedBy };
    delete usedBy[machine];
    if (Object.keys(usedBy).length > 0) out.push({ ...ui, usedBy });
  }
  return out;
}

/** For every computer paired or named by a UI, its {@link KEPT_UIS} newest. */
function keptFor(all: readonly StoredUi[], paired: readonly string[]): StoredUi[] {
  const machines = new Set<string>(paired);
  for (const ui of all) for (const machine of Object.keys(ui.usedBy ?? {})) machines.add(machine);
  const keep = new Set<string>();
  for (const machine of machines) {
    all
      .filter((ui) => usedAtBy(ui, machine) !== undefined)
      .sort((a, b) => (usedAtBy(b, machine) ?? 0) - (usedAtBy(a, machine) ?? 0))
      .slice(0, KEPT_UIS)
      .forEach((ui) => keep.add(ui.hash));
  }
  return all.filter((ui) => keep.has(ui.hash));
}

/** The database's name — kept from loader 1: another name would lose every pairing. */
const DB_NAME = 'wingman';
const DB_VERSION = 1;
const PAIRINGS = 'pairings';
const UIS = 'uis';

/** IndexedDB, behind {@link LoaderStore}. */
export class IndexedDbStore implements LoaderStore {
  private _db: Promise<IDBDatabase> | undefined;

  constructor(private readonly _factory: IDBFactory = indexedDB) {}

  public async pairings(): Promise<StoredPairing[]> {
    const all = await this._all<StoredPairing>(PAIRINGS);
    return all.sort((a, b) => a.pairedAt - b.pairedAt);
  }

  public async pairing(machine: string): Promise<StoredPairing | undefined> {
    return this._get<StoredPairing>(PAIRINGS, machine);
  }

  public async setPairing(pairing: StoredPairing): Promise<void> {
    await this._write([PAIRINGS], (transaction) => {
      transaction.objectStore(PAIRINGS).put(pairing, pairing.machine);
    });
  }

  public async clearPairing(machine: string): Promise<void> {
    // The pairing and the computer's claim on the UIs go together.
    await this._write([PAIRINGS, UIS], (transaction) => {
      transaction.objectStore(PAIRINGS).delete(machine);
      const uis = transaction.objectStore(UIS);
      const request = uis.getAll();
      request.onsuccess = () => {
        const all = request.result as StoredUi[];
        replaceUis(uis, all, withoutMachine(all, machine));
      };
    });
  }

  public async latestUi(machine: string): Promise<StoredUi | undefined> {
    return latestUiOf(await this._all<StoredUi>(UIS), machine);
  }

  public async ui(hash: string): Promise<StoredUi | undefined> {
    return this._get<StoredUi>(UIS, hash);
  }

  public async useUi(use: UiUse): Promise<void> {
    // The read, the choice and the writes are one transaction: IndexedDB
    // runs two writing transactions on a store one after the other, so two
    // UIs kept at the same moment cannot both choose from the same stale
    // list and leave more than they should behind.
    await this._write([PAIRINGS, UIS], (transaction) => {
      // The pairings are keyed by machine id.
      const keys = transaction.objectStore(PAIRINGS).getAllKeys();
      keys.onsuccess = () => {
        const paired = keys.result.map((key) => String(key));
        const uis = transaction.objectStore(UIS);
        const request = uis.getAll();
        request.onsuccess = () => {
          const all = request.result as StoredUi[];
          replaceUis(uis, all, keptUis(all, use, paired));
        };
      };
    });
  }

  public async deleteUi(hash: string): Promise<void> {
    await this._write([UIS], (transaction) => {
      transaction.objectStore(UIS).delete(hash);
    });
  }

  private _open(): Promise<IDBDatabase> {
    this._db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = this._factory.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(PAIRINGS)) db.createObjectStore(PAIRINGS);
        if (!db.objectStoreNames.contains(UIS)) db.createObjectStore(UIS);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB did not open'));
      request.onblocked = () => reject(new Error('IndexedDB is held by another page'));
    });
    // A failed open is not kept: the next call tries again.
    this._db.catch(() => {
      this._db = undefined;
    });
    return this._db;
  }

  private async _all<T>(name: string): Promise<T[]> {
    const db = await this._open();
    return new Promise<T[]>((resolve, reject) => {
      const request = db.transaction(name, 'readonly').objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result as T[]);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'));
    });
  }

  private async _get<T>(name: string, key: string): Promise<T | undefined> {
    const db = await this._open();
    return new Promise<T | undefined>((resolve, reject) => {
      const request = db.transaction(name, 'readonly').objectStore(name).get(key);
      request.onsuccess = () => resolve(request.result as T | undefined);
      request.onerror = () => reject(request.error ?? new Error('IndexedDB read failed'));
    });
  }

  private async _write(names: string[], change: (transaction: IDBTransaction) => void): Promise<void> {
    const db = await this._open();
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(names, 'readwrite');
      change(transaction);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error ?? new Error('IndexedDB write failed'));
      transaction.onabort = () => reject(transaction.error ?? new Error('IndexedDB write aborted'));
    });
  }
}

/** Make the UI store hold `kept` where it held `all`: what is not kept goes. */
function replaceUis(store: IDBObjectStore, all: readonly StoredUi[], kept: readonly StoredUi[]): void {
  for (const old of all) {
    if (!kept.some((one) => one.hash === old.hash)) store.delete(old.hash);
  }
  for (const ui of kept) store.put(ui, ui.hash);
}

/** A store in memory — for the tests, and for a page whose IndexedDB is gone. */
export class MemoryStore implements LoaderStore {
  private readonly _pairings = new Map<string, StoredPairing>();
  private readonly _uis = new Map<string, StoredUi>();

  public async pairings(): Promise<StoredPairing[]> {
    return [...this._pairings.values()].sort((a, b) => a.pairedAt - b.pairedAt);
  }

  public async pairing(machine: string): Promise<StoredPairing | undefined> {
    return this._pairings.get(machine);
  }

  public async setPairing(pairing: StoredPairing): Promise<void> {
    this._pairings.set(pairing.machine, pairing);
  }

  public async clearPairing(machine: string): Promise<void> {
    this._pairings.delete(machine);
    this._replace(withoutMachine([...this._uis.values()], machine));
  }

  public async latestUi(machine: string): Promise<StoredUi | undefined> {
    return latestUiOf([...this._uis.values()], machine);
  }

  public async ui(hash: string): Promise<StoredUi | undefined> {
    return this._uis.get(hash);
  }

  public async useUi(use: UiUse): Promise<void> {
    this._replace(keptUis([...this._uis.values()], use, [...this._pairings.keys()]));
  }

  public async deleteUi(hash: string): Promise<void> {
    this._uis.delete(hash);
  }

  /** Keep a UI as it is — for the tests, a UI kept by loader 1, say. */
  public putUiAsIs(ui: StoredUi): void {
    this._uis.set(ui.hash, ui);
  }

  private _replace(kept: readonly StoredUi[]): void {
    this._uis.clear();
    for (const ui of kept) this._uis.set(ui.hash, ui);
  }
}
