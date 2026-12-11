// @vitest-environment node
/**
 * What the phone keeps — the rules every store follows, shown on both: the
 * one in memory, and the IndexedDB one over an IndexedDB kept in memory
 * (`fake-indexeddb`). The browser's own IndexedDB is checked on a real phone
 * (design doc §12, manual).
 */

import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import {
  IndexedDbStore,
  KEPT_UIS,
  MemoryStore,
  keptUis,
  latestUiOf,
  withoutMachine,
  type LoaderStore,
  type StoredPairing,
  type StoredUi,
} from './storage';

const BYTES = new Uint8Array([1]);
const use = (machine: string, hash: string, at: number) => ({ machine, hash, bytes: BYTES, at });
const hashes = (uis: readonly StoredUi[]) => uis.map((one) => one.hash).sort();
const key = { type: 'secret', algorithm: { name: 'HKDF' }, extractable: false, usages: ['deriveBits'] };
const pairing = (machine: string, deviceId: string, pairedAt: number, extra: Partial<StoredPairing> = {}) =>
  ({ machine, deviceId, key, pairedAt, ...extra }) as StoredPairing;

/** A store, and a way to put a UI into it as loader 1 left it. */
interface Subject {
  store: LoaderStore;
  putAsIs(ui: StoredUi): Promise<void>;
}

/** Put a record straight into the IndexedDB the store uses — the database loader 1 made. */
async function putRaw(factory: IDBFactory, ui: StoredUi): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('wingman', 1);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  await new Promise<void>((resolve, reject) => {
    const transaction = db.transaction('uis', 'readwrite');
    transaction.objectStore('uis').put(ui, ui.hash);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
  db.close();
}

const STORES: Array<[string, () => Promise<Subject>]> = [
  [
    'in memory',
    async () => {
      const store = new MemoryStore();
      return { store, putAsIs: async (ui) => store.putUiAsIs(ui) };
    },
  ],
  [
    'in IndexedDB',
    async () => {
      const factory = new IDBFactory();
      const store = new IndexedDbStore(factory as unknown as globalThis.IDBFactory);
      // The store makes its database on first use.
      await store.pairings();
      return { store, putAsIs: (ui) => putRaw(factory, ui) };
    },
  ],
];

describe.each(STORES)("the phone's store %s — the UIs", (_name, make) => {
  it(`keeps the ${KEPT_UIS} UIs a computer used last`, async () => {
    const { store } = await make();
    await store.useUi(use('m', 'a', 1));
    await store.useUi(use('m', 'b', 2));
    await store.useUi(use('m', 'c', 3));

    expect(await store.ui('a')).toBeUndefined();
    expect((await store.latestUi('m'))?.hash).toBe('c');
    expect(await store.ui('b')).toBeDefined();
  });

  it('keeps a UI that was used again', async () => {
    const { store } = await make();
    await store.useUi(use('m', 'a', 1));
    await store.useUi(use('m', 'b', 2));
    await store.useUi(use('m', 'a', 3));
    await store.useUi(use('m', 'c', 4));

    expect(await store.ui('a')).toBeDefined();
    expect(await store.ui('b')).toBeUndefined();
  });

  it('does not let a write that arrives late push a newer UI out', async () => {
    const { store } = await make();
    await store.useUi(use('m', 'a', 3));
    await store.useUi(use('m', 'b', 2));

    await store.useUi(use('m', 'c', 1));

    expect(await store.ui('c')).toBeUndefined();
    expect(await store.ui('a')).toBeDefined();
    expect(await store.ui('b')).toBeDefined();
  });

  it("keeps every computer's UIs — one computer's do not push another's out", async () => {
    const { store } = await make();
    await store.useUi(use('wingman', 'w1', 1));
    await store.useUi(use('pilot', 'p1', 2));
    await store.useUi(use('pilot', 'p2', 3));
    await store.useUi(use('pilot', 'p3', 4));

    expect(await store.ui('w1')).toBeDefined();
    expect(await store.ui('p1')).toBeUndefined();
    expect((await store.latestUi('wingman'))?.hash).toBe('w1');
    expect((await store.latestUi('pilot'))?.hash).toBe('p3');
  });

  it('keeps a UI two computers use once, for both', async () => {
    const { store } = await make();
    await store.useUi(use('mac', 'same', 1));
    await store.useUi(use('pc', 'same', 2));
    await store.useUi(use('pc', 'pc-2', 3));
    await store.useUi(use('pc', 'pc-3', 4));

    // The second computer moved on; the first still uses it.
    expect((await store.latestUi('mac'))?.hash).toBe('same');
    expect(await store.ui('same')).toBeDefined();
  });

  it("counts a UI kept by loader 1 as every computer's, until one uses it again", async () => {
    const { store, putAsIs } = await make();
    await putAsIs({ hash: 'old', bytes: BYTES, usedAt: 5 });

    // Any computer may greet with it — the one that made it among them.
    expect((await store.latestUi('m'))?.hash).toBe('old');
    expect((await store.latestUi('other'))?.hash).toBe('old');

    await store.useUi(use('m', 'old', 6));
    expect((await store.ui('old'))?.usedBy).toEqual({ m: 6 });
    expect(await store.latestUi('other')).toBeUndefined();
  });

  it('keeps a UI of loader 1 for a paired computer that has used none yet', async () => {
    const { store, putAsIs } = await make();
    await store.setPairing(pairing('a', 'd1', 1));
    await store.setPairing(pairing('b', 'd2', 2));
    await putAsIs({ hash: 'old', bytes: BYTES, usedAt: 1 });

    // The first computer keeps two newer UIs of its own...
    await store.useUi(use('a', 'a1', 2));
    await store.useUi(use('a', 'a2', 3));

    // ...and the second can still greet with the one loader 1 kept.
    expect((await store.latestUi('b'))?.hash).toBe('old');
    expect((await store.latestUi('a'))?.hash).toBe('a2');
  });

  it("finds nothing every object inherits, whatever a computer's id", async () => {
    // A machine id is the computer's to choose.
    const { store } = await make();
    const ids = ['constructor', 'toString', '__proto__', 'hasOwnProperty'];
    for (const id of ids) {
      expect(await store.latestUi(id), id).toBeUndefined();
    }

    // A UI another computer uses is not theirs either...
    await store.useUi(use('m', 'shared', 1));
    for (const id of ids) {
      expect(await store.latestUi(id), id).toBeUndefined();
    }

    // ...until they use it, each with a time of its own.
    let at = 2;
    for (const id of ids) await store.useUi(use(id, 'shared', at++));
    const shared = await store.ui('shared');
    expect(Object.keys(shared?.usedBy ?? {}).sort()).toEqual(['m', ...ids].sort());
    for (const id of ids) {
      expect((await store.latestUi(id))?.hash, id).toBe('shared');
      expect(typeof shared?.usedBy?.[id], id).toBe('number');
    }
  });

  it("forgets a computer whose id every object inherits, and keeps the others' claims", async () => {
    const { store } = await make();
    await store.setPairing(pairing('__proto__', 'd1', 1));
    await store.setPairing(pairing('m', 'd2', 2));
    await store.useUi(use('__proto__', 'shared', 1));
    await store.useUi(use('m', 'shared', 2));

    await store.clearPairing('__proto__');
    await store.clearPairing('constructor');

    expect((await store.ui('shared'))?.usedBy).toEqual({ m: 2 });
    expect(await store.pairing('__proto__')).toBeUndefined();
  });

  it('lets a UI go', async () => {
    const { store } = await make();
    await store.useUi(use('m', 'a', 1));

    await store.deleteUi('a');

    expect(await store.latestUi('m')).toBeUndefined();
  });
});

describe.each(STORES)("the phone's store %s — the pairings", (_name, make) => {
  it('keeps a pairing for every computer, the oldest first', async () => {
    const { store } = await make();
    await store.setPairing(pairing('pilot', 'd2', 2, { appName: 'Sqowe Pilot', computerName: 'MacBook' }));
    await store.setPairing(pairing('wingman', 'd1', 1));

    expect((await store.pairings()).map((one) => one.machine)).toEqual(['wingman', 'pilot']);
    expect(await store.pairing('pilot')).toMatchObject({ appName: 'Sqowe Pilot', computerName: 'MacBook' });
  });

  it("replaces a computer's pairing, and no other", async () => {
    const { store } = await make();
    await store.setPairing(pairing('m', 'd1', 1));
    await store.setPairing(pairing('n', 'd9', 2));
    await store.setPairing(pairing('m', 'd2', 3));

    expect((await store.pairing('m'))?.deviceId).toBe('d2');
    expect((await store.pairing('n'))?.deviceId).toBe('d9');
  });

  it('forgets a computer, and the UIs only it used', async () => {
    const { store } = await make();
    await store.setPairing(pairing('m', 'd1', 1));
    await store.setPairing(pairing('n', 'd2', 2));
    await store.useUi(use('m', 'only-m', 1));
    await store.useUi(use('m', 'shared', 2));
    await store.useUi(use('n', 'shared', 3));

    await store.clearPairing('m');

    expect(await store.pairing('m')).toBeUndefined();
    expect(await store.pairing('n')).toBeDefined();
    expect(await store.ui('only-m')).toBeUndefined();
    expect((await store.ui('shared'))?.usedBy).toEqual({ n: 3 });
  });
});

describe('choosing the UIs to keep', () => {
  it('chooses the same way for every store', () => {
    const stored = keptUis(keptUis([], use('m', 'a', 1)), use('m', 'b', 2));
    expect(hashes(keptUis(stored, use('m', 'c', 3)))).toEqual(['b', 'c']);
    // A UI kept again replaces its own copy rather than taking a second place.
    expect(hashes(keptUis(stored, use('m', 'a', 3)))).toEqual(['a', 'b']);
  });

  it('counts the paired computers, not only the ones a UI names', () => {
    const old: StoredUi = { hash: 'old', bytes: BYTES, usedAt: 1 };
    const one = keptUis([old], use('a', 'a1', 2), ['a', 'b']);
    const two = keptUis(one, use('a', 'a2', 3), ['a', 'b']);
    expect(hashes(two)).toEqual(['a1', 'a2', 'old']);
    // Without the second computer, the first's two newer UIs are all there is.
    expect(hashes(keptUis(one, use('a', 'a2', 3), ['a']))).toEqual(['a1', 'a2']);
  });

  it('finds the latest UI of a computer among others', () => {
    const uis = keptUis(keptUis([], use('a', 'x', 1)), use('b', 'y', 2));
    expect(latestUiOf(uis, 'a')?.hash).toBe('x');
    expect(latestUiOf(uis, 'c')).toBeUndefined();
  });

  it('keeps a UI kept by loader 1 when a computer is forgotten', () => {
    const old: StoredUi = { hash: 'old', bytes: BYTES, usedAt: 1 };
    expect(withoutMachine([old], 'm')).toEqual([old]);
  });
});
