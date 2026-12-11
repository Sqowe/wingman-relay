// @vitest-environment node
/**
 * The loader, run whole against a computer made by hand.
 *
 * Everything the loader touches in the browser is handed in, so the tests
 * run it in Node: the storage is in memory, the screens are recorded, the
 * address and its restarts are recorded, and the UI "runs" by being
 * recorded. The phone's protocol code underneath is the real one, and the
 * computer speaks the real protocol (`./test-fake-computer.ts`).
 */

import { webcrypto } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { FakeComputer, fakeNetwork, type FakeUi } from './test-fake-computer';
import {
  base64Encode,
  base64UrlEncode,
  importDeviceKey,
  sha256Hex,
  packUiContainer,
  type LoaderMachine,
  type LoaderPushRegistration,
  type RemoteCrypto,
  type RemoteUiFiles,
  type WingmanLoaderApi,
} from '@sqowe/remote-protocol';
import type { PageTarget } from './address';
import { LoaderApp, parsePairingLink, pairingProblem } from './loader-app';
import type { PushWorkers } from './platform';
import { MemoryStore } from './storage';
import type { Screen } from './view';

const crypto: RemoteCrypto = webcrypto as unknown as RemoteCrypto;
const DEVICE = 'device-1';
const KEY = new Uint8Array(32).fill(7);
const ORIGIN = 'https://relay.test';
const MACHINE = 'machine-1';

const apps: LoaderApp[] = [];

afterEach(() => {
  for (const app of apps.splice(0)) app.stop();
});

async function waitUntil(predicate: () => boolean, what: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A UI as the app sends it, with the files it carries. */
async function makeUi(js = 'started();'): Promise<FakeUi & { files: RemoteUiFiles }> {
  const files = { js, css: 'body{}' };
  const bytes = packUiContainer(files);
  return {
    hash: await sha256Hex(crypto, bytes),
    bytes: bytes.length,
    data: base64Encode(new Uint8Array(gzipSync(bytes))),
    files,
  };
}

/** The service workers, as the loader asks for them. */
interface FakeWorkers {
  registered: string[];
  unregistered: string[];
}

interface Harness {
  app: LoaderApp;
  computer: FakeComputer;
  store: MemoryStore;
  screens: Screen[];
  last: () => Screen | undefined;
  restarts: PageTarget[];
  cleared: () => boolean;
  ran: RemoteUiFiles[];
  api: () => WingmanLoaderApi | undefined;
  /** The room opened last on a computer — the first one by default. */
  lastRoom: (machine?: string) => string | undefined;
  workers: FakeWorkers;
}

/**
 * The loader in a page at `hash`. `computers` are behind the relay (one by
 * default); `paired` pairs the phone with every one of them first, in
 * their order.
 */
async function harness(options: {
  hash?: string;
  paired?: boolean;
  lastRoom?: string;
  store?: MemoryStore;
  computer?: FakeComputer;
  computers?: FakeComputer[];
  visible?: boolean;
  /** The service workers — recorded in `workers` by default. */
  pushWorkers?: PushWorkers;
  /** The UI does not start: its script does not load. */
  uiFails?: boolean;
} = {}): Promise<Harness> {
  const store = options.store ?? new MemoryStore();
  const computers =
    options.computers ?? [options.computer ?? new FakeComputer(crypto, DEVICE, KEY)];
  const computer = computers[0]!;
  if (options.paired) {
    let pairedAt = 1;
    for (const one of computers) {
      await store.setPairing({
        machine: one.machine,
        deviceId: one.deviceId,
        key: await importDeviceKey(crypto, KEY),
        pairedAt: pairedAt++,
        ...(one.appName !== undefined ? { appName: one.appName } : {}),
        ...(one.computerName !== undefined ? { computerName: one.computerName } : {}),
      });
    }
  }
  const screens: Screen[] = [];
  const restarts: PageTarget[] = [];
  const ran: RemoteUiFiles[] = [];
  let cleared = false;
  let api: WingmanLoaderApi | undefined;
  const lastRooms = new Map<string, string>();
  if (options.lastRoom !== undefined) lastRooms.set(computer.machine, options.lastRoom);
  const workers: FakeWorkers = { registered: [], unregistered: [] };
  const app = new LoaderApp({
    crypto,
    store,
    connect: computers.length > 1 ? fakeNetwork(computers) : computer.connect,
    relayBase: 'wss://relay.test',
    pageOrigin: ORIGIN,
    view: { show: (screen) => screens.push(screen) },
    location: {
      hash: () => options.hash ?? '',
      clearHash: () => {
        cleared = true;
      },
      restart: (target) => restarts.push(target),
    },
    gunzip: async (bytes, max) => new Uint8Array(gunzipSync(bytes, { maxOutputLength: max })),
    runUi: async (files) => {
      ran.push(files);
      if (options.uiFails) throw new Error('the UI did not load');
    },
    publish: (published) => {
      api = published;
    },
    persist: async () => undefined,
    deviceName: () => 'iPhone Safari',
    inIosTab: () => false,
    lastRoom: {
      get: (machine) => lastRooms.get(machine),
      set: (machine, room) => {
        lastRooms.set(machine, room);
      },
    },
    workers: options.pushWorkers ?? {
      register: async (machine) => {
        workers.registered.push(machine);
        return { scope: `/m/${machine}/`, pushManager: {} } as unknown as LoaderPushRegistration;
      },
      unregister: async (machine) => {
        workers.unregistered.push(machine);
      },
    },
    visible: () => options.visible ?? true,
    now: () => Date.now(),
    log: () => undefined,
  });
  apps.push(app);
  await app.start();
  return {
    app,
    computer,
    store,
    screens,
    last: () => screens[screens.length - 1],
    restarts,
    cleared: () => cleared,
    ran,
    api: () => api,
    lastRoom: (machine = computer.machine) => lastRooms.get(machine),
    workers,
  };
}

/** A pairing link's fragment for a secret. */
function fragmentFor(secret: Uint8Array, machine = 'machine-1'): string {
  return `#m=${machine}&s=${base64UrlEncode(secret)}`;
}

describe('the loader — pairing', () => {
  it('asks a phone without a key to pair', async () => {
    const page = await harness();

    expect(page.last()?.kind).toBe('welcome');
  });

  it('takes the secret out of the address at once, and asks for a name', async () => {
    const page = await harness({ hash: fragmentFor(new Uint8Array(32).fill(1)) });

    expect(page.cleared()).toBe(true);
    const screen = page.last();
    expect(screen?.kind).toBe('name');
    if (screen?.kind !== 'name') return;
    expect(screen.name).toBe('iPhone Safari');
    expect(screen.replacing).toBe(false);
  });

  it('says so when pairing again would replace the pairing it has', async () => {
    const page = await harness({ hash: fragmentFor(new Uint8Array(32).fill(1)), paired: true });

    const screen = page.last();
    expect(screen?.kind === 'name' && screen.replacing).toBe(true);
  });

  it('pairs, keeps the key where the page cannot read it, and connects with it', async () => {
    const secret = new Uint8Array(32).fill(3);
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.offerPairing(secret);
    const ui = await makeUi();
    computer.open('room-1', 'wingman', ui);
    const page = await harness({ hash: fragmentFor(secret), computer });

    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');
    screen.onPair('My phone');

    // Paired: the key is kept as a key object, and the page connects with it.
    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(computer.confirmations).toEqual(['device-paired']);
    const pairing = await page.store.pairing(MACHINE);
    expect(pairing?.deviceId).toBe('device-paired');
    expect(pairing?.key.extractable).toBe(false);
    expect(page.ran[0]).toEqual(ui.files);
  });

  it('keeps the names the computer sends with the key', async () => {
    const secret = new Uint8Array(32).fill(5);
    const computer = new FakeComputer(crypto, DEVICE, KEY, {
      appName: 'Sqowe Pilot',
      computerName: 'MacBook',
    });
    computer.offerPairing(secret);
    computer.open('room-1', 'pilot', await makeUi());
    const page = await harness({ hash: fragmentFor(secret), computer });
    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');

    screen.onPair('My phone');

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(await page.store.pairing(MACHINE)).toMatchObject({
      appName: 'Sqowe Pilot',
      computerName: 'MacBook',
    });
    expect(page.api()?.machine?.()).toMatchObject({ appName: 'Sqowe Pilot', computerName: 'MacBook' });
  });

  it('goes back to the start with the reason when the computer says no', async () => {
    const secret = new Uint8Array(32).fill(4);
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.offerPairing(secret, { approve: false });
    const page = await harness({ hash: fragmentFor(secret), computer });
    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');

    screen.onPair('My phone');

    await waitUntil(() => page.last()?.kind === 'welcome', 'the start');
    const start = page.last();
    expect(start?.kind === 'welcome' && start.error).toBe('The computer did not approve this phone.');
    expect(await page.store.pairing(MACHINE)).toBeUndefined();
  });

  it('says so, rather than hanging, when the key cannot be read back after pairing', async () => {
    const secret = new Uint8Array(32).fill(6);
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.offerPairing(secret);
    // A store that keeps the key and then cannot read it back.
    const store = new MemoryStore();
    let kept = false;
    const setPairing = store.setPairing.bind(store);
    const pairing = store.pairing.bind(store);
    store.setPairing = async (value) => {
      kept = true;
      await setPairing(value);
    };
    store.pairing = async (machine) => {
      if (kept) throw new Error('the storage is gone');
      return pairing(machine);
    };
    const page = await harness({ hash: fragmentFor(secret), computer, store });
    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');

    screen.onPair('My phone');

    await waitUntil(() => page.last()?.kind === 'welcome', 'the start');
    const start = page.last();
    expect(start?.kind === 'welcome' && start.error).toMatch(/did not keep the key/);
    expect(computer.connections).toBe(1);
  });

  it('refuses a pasted link of another relay, and a text that is not a link', async () => {
    const page = await harness();
    const welcome = page.last();
    if (welcome?.kind !== 'welcome') throw new Error('expected the start');

    welcome.onLink(`https://other.test/pair${fragmentFor(new Uint8Array(32).fill(1))}`);
    const elsewhere = page.last();
    expect(elsewhere?.kind === 'welcome' && elsewhere.error).toMatch(/another relay/);

    welcome.onLink('hello');
    const nothing = page.last();
    expect(nothing?.kind === 'welcome' && nothing.error).toMatch(/not a pairing link/);
  });
});

describe('the loader — the connection and the UI', () => {
  it('keeps the UI after checking it, runs it, and opens the only room', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'wingman', ui);

    const page = await harness({ paired: true, computer });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.ran[0]).toEqual(ui.files);
    expect(page.last()?.kind).toBe('hidden');
    expect(page.api()?.uiHash).toBe(ui.hash);
    expect(page.api()?.openRoomId()).toBe('room-1');
    expect(page.lastRoom()).toBe('room-1');
    expect((await page.store.ui(ui.hash))?.bytes.length).toBe(ui.bytes);
    // The room is asked for at once — its transcript is on its way while the UI starts.
    await waitUntil(
      () => computer.received('room-1').some((message) => message['t'] === 'catchup'),
      'the catch-up request',
    );
  });

  it('hands the UI what arrived before it listened, and the rest as it comes', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.open('room-1', 'wingman', await makeUi());
    const page = await harness({ paired: true, computer });
    await waitUntil(() => page.ran.length === 1, 'the UI');
    await computer.send('room-1', { t: 'hostMessage', message: { type: 'uiTitle', title: 'early' } });
    await new Promise((resolve) => setTimeout(resolve, 20));

    const heard: Array<{ room: string; type: unknown }> = [];
    page.api()?.onHostMessages((room, messages) => {
      for (const message of messages) heard.push({ room, type: message['title'] });
    });
    await computer.send('room-1', { t: 'hostMessage', message: { type: 'uiTitle', title: 'later' } });

    await waitUntil(() => heard.length === 2, 'both messages');
    expect(heard).toEqual([
      { room: 'room-1', type: 'early' },
      { room: 'room-1', type: 'later' },
    ]);
  });

  it('does not run a kept UI that no longer matches its hash', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'wingman', ui);
    // The kept copy was changed: it is the UI's hash, and other bytes.
    const store = new MemoryStore();
    store.putUiAsIs({
      hash: ui.hash,
      bytes: packUiContainer({ js: 'evil();', css: '' }),
      usedAt: 1,
      usedBy: { [MACHINE]: 1 },
    });

    const page = await harness({ paired: true, computer, store });

    await waitUntil(() => {
      const screen = page.last();
      return screen?.kind === 'status' && screen.title === 'The page Sqowe Wingman sent could not be read';
    }, 'the refusal');
    expect(page.ran).toHaveLength(0);
    expect(await store.ui(ui.hash)).toBeUndefined();
  });

  it('opens the room the address names', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);

    const page = await harness({ paired: true, computer, hash: `#machine=${MACHINE}&room=room-2` });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.api()?.openRoomId()).toBe('room-2');
  });

  it('opens the room a link of loader 1 names, while the phone has one computer', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);

    const page = await harness({ paired: true, computer, hash: '#room=room-2' });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.api()?.openRoomId()).toBe('room-2');
  });

  it('opens no room — the UI shows the list — when there are several and none is named', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);

    const page = await harness({ paired: true, computer });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.api()?.openRoomId()).toBeUndefined();
    expect(computer.received('room-1').some((m) => m['t'] === 'catchup')).toBe(false);
  });

  it('opens the room opened last', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);

    const page = await harness({ paired: true, computer, lastRoom: 'room-2' });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.api()?.openRoomId()).toBe('room-2');
  });

  it('opens another room by starting the page again on it', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const ui = await makeUi();
    computer.open('room-1', 'one', ui);
    computer.open('room-2', 'two', ui);
    const page = await harness({ paired: true, computer, hash: '#room=room-1' });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    page.api()?.openRoom('room-1');
    page.api()?.openRoom('room-2');
    page.api()?.openRoom(undefined);

    expect(page.restarts).toEqual([
      { machine: MACHINE, room: 'room-2' },
      { machine: MACHINE, rooms: true },
    ]);
  });

  it('starts the page again on the open room when its window runs another version', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.open('room-1', 'wingman', await makeUi());
    const page = await harness({ paired: true, computer });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    // The window reloads with an updated extension.
    computer.close('room-1');
    const updated = await makeUi('started(2);');
    computer.open('room-1', 'wingman', updated);

    await waitUntil(() => page.restarts.length === 1, 'the restart');
    expect(page.restarts[0]).toEqual({ machine: MACHINE, room: 'room-1' });
    // The new UI is kept already: the restart runs it at once.
    expect(await page.store.ui(updated.hash)).toBeDefined();
  });

  it('runs the UI the room offers now, when the room changed while its UI was read', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    const first = await makeUi('started(1);');
    computer.open('room-1', 'wingman', first);
    // The first read of a kept UI waits until the test lets it go.
    const store = new MemoryStore();
    const read = store.ui.bind(store);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    store.ui = async (hash) => {
      reads += 1;
      if (reads === 1) await held;
      return read(hash);
    };
    const kept: string[] = [];
    const use = store.useUi.bind(store);
    store.useUi = async (ui) => {
      kept.push(ui.hash);
      await use(ui);
    };
    const page = await harness({ paired: true, computer, store });
    await waitUntil(() => reads === 1, 'the read of the kept UI');

    // Meanwhile the window reloads with an updated extension.
    computer.close('room-1');
    const second = await makeUi('started(2);');
    computer.open('room-1', 'wingman', second);
    await waitUntil(() => kept.includes(second.hash), 'the new UI kept');
    release();

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.ran).toEqual([second.files]);
    expect(page.api()?.uiHash).toBe(second.hash);
  });

  it('forgets the key when the phone is not paired any more', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.open('room-1', 'wingman', await makeUi());
    const page = await harness({ paired: true, computer });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    computer.refuse(4403);

    await waitUntil(() => page.last()?.kind === 'status', 'the notice');
    const screen = page.last();
    expect(screen?.kind === 'status' && screen.title).toBe('This phone is not paired any more');
    // One computer: nothing to go back to but pairing.
    expect(screen?.kind === 'status' && screen.secondary).toBeUndefined();
    await waitUntil(() => page.workers.unregistered.length === 1, 'the worker removed');
    expect(await page.store.pairing(MACHINE)).toBeUndefined();
    expect(page.workers.unregistered).toEqual([MACHINE]);
  });

  it('says the computer is offline', async () => {
    const page = await harness({ paired: true });
    await new Promise((resolve) => setTimeout(resolve, 10));

    page.computer.refuse(4503);

    const screen = page.last();
    expect(screen?.kind === 'status' && screen.title).toBe('Your computer is offline');
    // From there, the list of the computers — where another one is paired.
    if (screen?.kind !== 'status') return;
    screen.secondary?.run();
    expect(page.restarts).toEqual([{ machines: true }]);
  });

  it('says which computer is offline, when the pairing named it', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY, { computerName: 'MacBook' });
    const page = await harness({ paired: true, computer });
    await new Promise((resolve) => setTimeout(resolve, 10));

    computer.refuse(4503);

    const screen = page.last();
    expect(screen?.kind === 'status' && screen.title).toBe('MacBook is offline');
  });

  it('says when no window is connected', async () => {
    const page = await harness({ paired: true });

    await waitUntil(() => {
      const screen = page.last();
      return screen?.kind === 'status' && screen.title === 'No window of Sqowe Wingman is connected';
    }, 'the notice');
  });
});

describe('the loader — several computers', () => {
  /** Sqowe Wingman on one computer and Sqowe Pilot on another, each with a window. */
  async function twoComputers(): Promise<{
    wingman: FakeComputer;
    pilot: FakeComputer;
    wingmanUi: Awaited<ReturnType<typeof makeUi>>;
    pilotUi: Awaited<ReturnType<typeof makeUi>>;
  }> {
    // A pairing made before loader 2: no names.
    const wingman = new FakeComputer(crypto, DEVICE, KEY, { machine: 'wingman-mac' });
    const pilot = new FakeComputer(crypto, DEVICE, KEY, {
      machine: 'pilot-studio',
      appName: 'Sqowe Pilot',
      computerName: 'Studio',
    });
    const wingmanUi = await makeUi('wingman();');
    const pilotUi = await makeUi('pilot();');
    wingman.open('w-room', 'project', wingmanUi);
    pilot.open('p-room', 'session', pilotUi);
    return { wingman, pilot, wingmanUi, pilotUi };
  }

  /** What a computer's window was greeted with. */
  const hello = (computer: FakeComputer, room: string) =>
    computer.received(room).find((message) => message['t'] === 'hello');

  /** The list, once it shows what `ready` wants. */
  async function listOf(page: Harness, ready: (screen: Extract<Screen, { kind: 'machines' }>) => boolean) {
    let found: Extract<Screen, { kind: 'machines' }> | undefined;
    await waitUntil(() => {
      const screen = page.last();
      if (screen?.kind === 'machines' && ready(screen)) found = screen;
      return found !== undefined;
    }, 'the list');
    return found!;
  }

  it('shows the list when the address names none of them — and connects to every one', async () => {
    const { wingman, pilot } = await twoComputers();

    const page = await harness({ paired: true, computers: [wingman, pilot] });

    const list = await listOf(page, (screen) => screen.machines.every((row) => row.status === '1 window'));
    expect(list.machines.map((row) => [row.title, row.subtitle])).toEqual([
      ['Sqowe Wingman', undefined],
      ['Sqowe Pilot', 'Studio'],
    ]);
    expect(page.ran).toHaveLength(0);
    // Both are greeted, neither is opened: no catch-up is asked of either.
    await waitUntil(() => hello(wingman, 'w-room') !== undefined && hello(pilot, 'p-room') !== undefined, 'the greetings');
    expect(wingman.received('w-room').some((m) => m['t'] === 'catchup')).toBe(false);
    expect(pilot.received('p-room').some((m) => m['t'] === 'catchup')).toBe(false);
  });

  it('shows the list for a link of loader 1 that names only a room', async () => {
    const { wingman, pilot } = await twoComputers();

    const page = await harness({ paired: true, computers: [wingman, pilot], hash: '#room=w-room' });

    await listOf(page, () => true);
    expect(page.ran).toHaveLength(0);
  });

  it('opens the computer and the room the address names, and only that one', async () => {
    const { wingman, pilot, pilotUi } = await twoComputers();

    const page = await harness({
      paired: true,
      computers: [wingman, pilot],
      hash: '#machine=pilot-studio&room=p-room',
    });

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.ran[0]).toEqual(pilotUi.files);
    expect(page.api()?.openRoomId()).toBe('p-room');
    expect(page.lastRoom('pilot-studio')).toBe('p-room');
    await waitUntil(() => hello(wingman, 'w-room') !== undefined, 'the other greeting');
    expect(wingman.received('w-room').some((m) => m['t'] === 'catchup')).toBe(false);
  });

  it('says the page is on screen only to the computer whose UI it shows', async () => {
    const { wingman, pilot } = await twoComputers();

    await harness({ paired: true, computers: [wingman, pilot], hash: '#machine=pilot-studio' });

    // The other computer must not hold its pushes back for a page that shows
    // another one.
    await waitUntil(() => hello(wingman, 'w-room') !== undefined && hello(pilot, 'p-room') !== undefined, 'the greetings');
    expect(hello(pilot, 'p-room')?.['visible']).toBe(true);
    expect(hello(wingman, 'w-room')?.['visible']).toBe(false);
  });

  it('says the page is on screen to every computer while it shows the list', async () => {
    const { wingman, pilot } = await twoComputers();

    await harness({ paired: true, computers: [wingman, pilot] });

    await waitUntil(() => hello(wingman, 'w-room') !== undefined && hello(pilot, 'p-room') !== undefined, 'the greetings');
    expect(hello(wingman, 'w-room')?.['visible']).toBe(true);
    expect(hello(pilot, 'p-room')?.['visible']).toBe(true);
  });

  it("greets every computer with the UI it kept for that computer", async () => {
    const { wingman, pilot, wingmanUi, pilotUi } = await twoComputers();
    const store = new MemoryStore();
    await store.useUi({ machine: 'wingman-mac', hash: wingmanUi.hash, bytes: packUiContainer(wingmanUi.files), at: 1 });
    await store.useUi({ machine: 'pilot-studio', hash: pilotUi.hash, bytes: packUiContainer(pilotUi.files), at: 2 });

    await harness({ paired: true, computers: [wingman, pilot], store });

    await waitUntil(() => hello(wingman, 'w-room') !== undefined && hello(pilot, 'p-room') !== undefined, 'the greetings');
    expect(hello(wingman, 'w-room')?.['cachedUi']).toBe(wingmanUi.hash);
    expect(hello(pilot, 'p-room')?.['cachedUi']).toBe(pilotUi.hash);
  });

  it('shows how many questions wait in every computer', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot] });
    await waitUntil(() => hello(pilot, 'p-room') !== undefined, 'the greeting');
    await listOf(page, (screen) => screen.machines[1]?.status === '1 window');

    await pilot.send('p-room', { t: 'waiting', questions: 2 });

    const list = await listOf(page, (screen) => screen.machines[1]?.waiting === 2);
    expect(list.machines[0]?.waiting).toBe(0);
  });

  it("tells the running UI about a question waiting in another computer", async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot], hash: '#machine=pilot-studio' });
    await waitUntil(() => page.ran.length === 1, 'the UI');
    await waitUntil(() => hello(wingman, 'w-room') !== undefined, 'the other greeting');
    const heard: Array<readonly LoaderMachine[]> = [];
    page.api()?.onMachines?.((machines) => heard.push(machines));

    await wingman.send('w-room', { t: 'waiting', questions: 1 });

    await waitUntil(() => heard.some((machines) => machines[0]?.waiting === 1), 'the count');
    const machines = page.api()?.machines?.() ?? [];
    expect(machines.map((one) => [one.machine, one.open, one.waiting])).toEqual([
      ['wingman-mac', false, 1],
      ['pilot-studio', true, 0],
    ]);
    expect(machines[1]).toMatchObject({ appName: 'Sqowe Pilot', computerName: 'Studio', connection: 'online', rooms: 1 });
    expect('appName' in (machines[0] ?? {})).toBe(false);
  });

  it("leads from a computer's UI to another computer, or to the list", async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot], hash: '#machine=pilot-studio' });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    page.api()?.openMachine?.('pilot-studio');
    page.api()?.openMachine?.('wingman-mac');
    page.api()?.openMachine?.(undefined);

    expect(page.restarts).toEqual([{ machine: 'wingman-mac' }, { machines: true }]);
  });

  it('opens a computer from the list by starting the page again on it', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot] });
    const list = await listOf(page, () => true);

    list.machines[1]?.onOpen();

    expect(page.restarts).toEqual([{ machine: 'pilot-studio' }]);
  });

  it('registers a service worker for every computer, and hands the UI its own', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot], hash: '#machine=pilot-studio' });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    const registration = await page.api()?.pushRegistration?.();

    expect(registration?.scope).toBe('/m/pilot-studio/');
    // Once per computer, however often it is asked for.
    expect(page.workers.registered.sort()).toEqual(['pilot-studio', 'wingman-mac']);
  });

  it('forgets only the open computer, and goes to the list of the others', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot], hash: '#machine=pilot-studio' });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    await page.api()?.forget();

    expect(await page.store.pairing('pilot-studio')).toBeUndefined();
    expect(await page.store.pairing('wingman-mac')).toBeDefined();
    expect(page.workers.unregistered).toEqual(['pilot-studio']);
    expect(page.restarts).toEqual([{ machines: true }]);
    // A UI that asks afterwards gets no registration — and none is made.
    const registered = page.workers.registered.length;
    expect(await page.api()?.pushRegistration?.()).toBeUndefined();
    expect(page.workers.registered).toHaveLength(registered);
  });

  it("does not leave a computer's worker behind when it is forgotten while being registered", async () => {
    const { wingman, pilot } = await twoComputers();
    const live = new Set<string>();
    const steps: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pushWorkers: PushWorkers = {
      register: async (machine) => {
        steps.push(`register ${machine}`);
        // The second computer's registration is slow.
        if (machine === 'pilot-studio') await held;
        live.add(machine);
        steps.push(`registered ${machine}`);
        return { scope: `/m/${machine}/`, pushManager: {} } as unknown as LoaderPushRegistration;
      },
      unregister: async (machine) => {
        steps.push(`unregister ${machine}`);
        live.delete(machine);
      },
    };
    const page = await harness({ paired: true, computers: [wingman, pilot], pushWorkers });
    const list = await listOf(page, () => true);

    list.machines[1]?.onForget();
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The removal waits for the registration under way.
    expect(steps).not.toContain('unregister pilot-studio');

    release();
    await waitUntil(() => steps.includes('unregister pilot-studio'), 'the removal');
    expect(steps.indexOf('registered pilot-studio')).toBeLessThan(steps.indexOf('unregister pilot-studio'));
    expect([...live]).toEqual(['wingman-mac']);
  });

  it('goes back to pairing when the only computer is forgotten', async () => {
    const computer = new FakeComputer(crypto, DEVICE, KEY);
    computer.open('room-1', 'wingman', await makeUi());
    const page = await harness({ paired: true, computer });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    await page.api()?.forget();

    expect(await page.store.pairings()).toEqual([]);
    expect(page.restarts).toEqual([undefined]);
  });

  it('forgets a computer from the list, after which the list shows the others', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot] });
    const list = await listOf(page, () => true);

    list.machines[0]?.onForget();

    const after = await listOf(page, (screen) => screen.machines.length === 1);
    expect(after.machines[0]?.title).toBe('Sqowe Pilot');
    await waitUntil(() => page.workers.unregistered.length === 1, 'the worker removed');
    expect(await page.store.pairing('wingman-mac')).toBeUndefined();
  });

  it('takes a computer that unpaired the phone off the list, and says so', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot] });
    await listOf(page, (screen) => screen.machines.every((row) => row.status === '1 window'));

    pilot.refuse(4403);

    const list = await listOf(page, (screen) => screen.machines.length === 1);
    expect(list.machines[0]?.title).toBe('Sqowe Wingman');
    expect(list.notice).toBe('Sqowe Pilot on Studio does not know this phone any more.');
    await waitUntil(() => page.workers.unregistered.length === 1, 'the worker removed');
    expect(await page.store.pairing('pilot-studio')).toBeUndefined();
  });

  it('offers the list when the open computer unpaired the phone and others remain', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot], hash: '#machine=pilot-studio' });
    await waitUntil(() => page.ran.length === 1, 'the UI');

    pilot.refuse(4403);

    await waitUntil(() => page.last()?.kind === 'status', 'the notice');
    const screen = page.last();
    if (screen?.kind !== 'status') throw new Error('expected a status');
    expect(screen.title).toBe('This phone is not paired any more');
    screen.secondary?.run();
    expect(page.restarts).toEqual([{ machines: true }]);
  });

  it('pairs another computer from the list, and comes back to it when that is given up', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot] });
    const list = await listOf(page, () => true);

    list.onPair();
    const welcome = page.last();
    if (welcome?.kind !== 'welcome') throw new Error('expected the pairing screen');
    expect(welcome.onBack).toBeDefined();
    welcome.onBack?.();

    expect(page.last()?.kind).toBe('machines');
  });

  /** Computer A paired already; computer B offers a pairing, and the page opens B's link. */
  async function secondPairing(options: { approve?: boolean; answerAfter?: Promise<void> } = {}) {
    const first = new FakeComputer(crypto, DEVICE, KEY, { machine: 'wingman-mac' });
    first.open('w-room', 'project', await makeUi('wingman();'));
    const secret = new Uint8Array(32).fill(9);
    const second = new FakeComputer(crypto, DEVICE, KEY, { machine: 'pilot-studio', appName: 'Sqowe Pilot' });
    second.offerPairing(secret, options);
    const store = new MemoryStore();
    await store.setPairing({ machine: 'wingman-mac', deviceId: DEVICE, key: await importDeviceKey(crypto, KEY), pairedAt: 1 });
    const page = await harness({ computers: [first, second], store, hash: fragmentFor(secret, 'pilot-studio') });
    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');
    return { first, second, page, screen };
  }

  it('keeps the computers paired already within reach while another one is paired', async () => {
    const { first, page, screen } = await secondPairing();

    // Connected while the user names the phone.
    await waitUntil(() => first.connections > 0, 'the first computer');
    screen.onCancel();

    const list = await listOf(page, () => true);
    expect(list.machines.map((row) => row.machine)).toEqual(['wingman-mac']);
  });

  it('leads back to the computers paired already when another one refuses the phone', async () => {
    const { first, page, screen } = await secondPairing({ approve: false });

    screen.onPair('My phone');

    await waitUntil(() => page.last()?.kind === 'welcome', 'the refusal');
    const welcome = page.last();
    if (welcome?.kind !== 'welcome') throw new Error('expected the pairing screen');
    expect(welcome.error).toBe('The computer did not approve this phone.');
    expect(first.connections).toBeGreaterThan(0);
    welcome.onBack?.();
    await listOf(page, (list) => list.machines.length === 1);
    expect(await page.store.pairing('pilot-studio')).toBeUndefined();
  });

  it('leads back to the computers paired already when the pairing is given up while the computer asks', async () => {
    let answer!: () => void;
    const { page, screen } = await secondPairing({
      answerAfter: new Promise<void>((resolve) => {
        answer = resolve;
      }),
    });

    screen.onPair('My phone');
    await waitUntil(() => {
      const now = page.last();
      return now?.kind === 'waiting' && now.step === 'waiting';
    }, 'the question on the computer');
    const waiting = page.last();
    if (waiting?.kind !== 'waiting') throw new Error('expected the waiting screen');
    waiting.onCancel();

    await listOf(page, (list) => list.machines.length === 1);
    answer();
  });

  it('leads from a UI that could not be read to the other computers', async () => {
    const { wingman, pilot, pilotUi } = await twoComputers();
    const store = new MemoryStore();
    // The kept copy of the second computer's UI was changed.
    store.putUiAsIs({
      hash: pilotUi.hash,
      bytes: packUiContainer({ js: 'evil();', css: '' }),
      usedAt: 1,
      usedBy: { 'pilot-studio': 1 },
    });
    const page = await harness({ paired: true, computers: [wingman, pilot], store, hash: '#machine=pilot-studio' });

    await waitUntil(() => {
      const screen = page.last();
      return screen?.kind === 'status' && screen.title === 'The page Sqowe Pilot sent could not be read';
    }, 'the refusal');
    const screen = page.last();
    if (screen?.kind !== 'status') throw new Error('expected a status');
    screen.secondary?.run();
    expect(page.restarts).toEqual([{ machines: true }]);
  });

  it('leads from a UI that did not start to the other computers', async () => {
    const { wingman, pilot } = await twoComputers();
    const page = await harness({ paired: true, computers: [wingman, pilot], hash: '#machine=pilot-studio', uiFails: true });

    await waitUntil(() => {
      const screen = page.last();
      return screen?.kind === 'status' && screen.title === 'The page Sqowe Pilot sent did not start';
    }, 'the failure');
    const screen = page.last();
    if (screen?.kind !== 'status') throw new Error('expected a status');
    screen.secondary?.run();
    expect(page.restarts).toEqual([{ machines: true }]);
  });

  it('pairs a second computer without forgetting the first, and opens the new one', async () => {
    const first = new FakeComputer(crypto, DEVICE, KEY, { machine: 'wingman-mac' });
    first.open('w-room', 'project', await makeUi('wingman();'));
    const secret = new Uint8Array(32).fill(8);
    const second = new FakeComputer(crypto, DEVICE, KEY, { machine: 'pilot-studio', appName: 'Sqowe Pilot' });
    second.offerPairing(secret);
    const pilotUi = await makeUi('pilot();');
    second.open('p-room', 'session', pilotUi);
    const store = new MemoryStore();
    await store.setPairing({ machine: 'wingman-mac', deviceId: DEVICE, key: await importDeviceKey(crypto, KEY), pairedAt: 1 });

    const page = await harness({
      computers: [first, second],
      store,
      hash: fragmentFor(secret, 'pilot-studio'),
    });
    const screen = page.last();
    if (screen?.kind !== 'name') throw new Error('expected the name screen');
    // Pairing this computer adds a pairing; it replaces none.
    expect(screen.replacing).toBe(false);
    screen.onPair('My phone');

    await waitUntil(() => page.ran.length === 1, 'the UI');
    expect(page.ran[0]).toEqual(pilotUi.files);
    expect((await page.store.pairings()).map((one) => one.machine)).toEqual(['wingman-mac', 'pilot-studio']);
    // The first computer is connected too.
    await waitUntil(() => first.connections > 0, 'the first computer');
  });
});

describe('the pairing link', () => {
  const secret = base64UrlEncode(new Uint8Array(32).fill(2));

  it('is read from a whole link of this relay, or from its fragment', () => {
    expect(parsePairingLink(`${ORIGIN}/pair#m=m1&s=${secret}`, ORIGIN).kind).toBe('link');
    expect(parsePairingLink(`#m=m1&s=${secret}`, ORIGIN).kind).toBe('link');
    expect(parsePairingLink(`m=m1&s=${secret}`, ORIGIN).kind).toBe('link');
  });

  it('is refused for another relay, or when it is not a link', () => {
    expect(parsePairingLink(`https://other.test/pair#m=m1&s=${secret}`, ORIGIN).kind).toBe(
      'elsewhere',
    );
    expect(parsePairingLink(`${ORIGIN}/pair#m=m1&s=short`, ORIGIN).kind).toBe('none');
    expect(parsePairingLink('hello', ORIGIN).kind).toBe('none');
    expect(parsePairingLink('', ORIGIN).kind).toBe('none');
  });

  it('has a sentence for every way a pairing can fail', () => {
    for (const kind of [
      'refused',
      'expired',
      'unknown-code',
      'offline',
      'unreachable',
      'lost',
    ] as const) {
      expect(pairingProblem({ kind })).not.toBe('');
    }
    expect(pairingProblem({ kind: 'not-kept', reason: 'x' })).not.toBe('');
    expect(pairingProblem({ kind: 'failed', reason: 'x' })).not.toBe('');
  });
});
