/**
 * The Cloudflare target's integration test — the **real** Workers runtime.
 *
 * The in-memory tests (`test/room.test.ts`) drive the Durable Object's core
 * with a fake context, which is fast but cannot catch a mistake in the
 * Workers-specific adapter — the `WebSocketPair` upgrade, the hibernation
 * attachment methods, the namespace dispatch.
 *
 * This file runs the actual Worker in **workerd**, through Miniflare: a real
 * WebSocket upgrade, a real Durable Object, real messages.
 *
 * ## The assets are real, and the Worker runs first
 *
 * The phone's page is served from real static assets — a small folder of its
 * own, not the repository's `loader/` — routed the way the deployed relay
 * routes them: `run_worker_first = true` in `wrangler.toml.example` is
 * `invoke_user_worker_ahead_of_assets` here. Without it, a file that exists
 * would be served without the Worker running, and the Worker's header would
 * never reach it.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { WebSocket } from 'ws';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { RELAY_VERSION } from '../src/core/version.js';
import { RELAY_REVISION } from '@sqowe/remote-protocol/envelope';

const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const DEVICE = 'device-1';
const BASE = 'https://relay.example';
const PAGE = '<!doctype html><p>the phone page</p>';
/** The loader's record, as these assets hold it — a fixture, not the repository's. */
const LOADER_RECORD = 'loader 7\ninstalled 2026-12-12\nfiles index.html, loader.js\n';

let mf: Miniflare | undefined;
let workdir = '';

beforeAll(async () => {
  // The Worker is TypeScript with a Workers-only import
  // (`cloudflare:workers`), so it is bundled for the runtime — the import is
  // left external because workerd provides it.
  //
  // The bundle goes inside the project, not into the system's temporary
  // directory: on macOS that is under /var, a symlink to /private/var, and
  // workerd resolves module paths against the script's own directory — a
  // mismatch there reads as a path trying to climb out of its starting
  // directory.
  workdir = path.resolve(process.cwd(), 'node_modules/.cache/wingman-relay-test');
  fs.mkdirSync(workdir, { recursive: true });
  const scriptPath = path.join(workdir, 'worker.js');
  await build({
    entryPoints: [path.resolve(process.cwd(), 'src/cf/worker.ts')],
    bundle: true,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
    outfile: scriptPath,
    external: ['cloudflare:workers', 'cloudflare:*'],
    logLevel: 'silent',
  });

  // The phone's page, as the assets will serve it.
  const assetsDir = path.join(workdir, 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(assetsDir, 'index.html'), PAGE);
  fs.writeFileSync(path.join(assetsDir, 'loader.js'), 'void 0;\n');
  fs.writeFileSync(path.join(assetsDir, 'VERSION'), LOADER_RECORD);

  mf = new Miniflare({
    modules: true,
    scriptPath,
    compatibilityDate: '2026-01-01',
    assets: {
      directory: assetsDir,
      binding: 'ASSETS',
      // `run_worker_first = true`: the Worker sees every request, files
      // included, as it does when deployed from wrangler.toml.example.
      routerConfig: { has_user_worker: true, invoke_user_worker_ahead_of_assets: true },
    },
    durableObjects: {
      MACHINE_ROOM: { className: 'MachineRoom' },
    },
    bindings: {
      RELAY_TOKEN: TOKEN,
      // The rate limit is off: workerd does not set CF-Connecting-IP, so
      // every request would share one bucket.
      RELAY_RATE_LIMIT: '0',
    },
  });

  await mf.ready;
}, 60_000);

afterAll(async () => {
  await mf?.dispose();
  if (workdir) fs.rmSync(workdir, { recursive: true, force: true });
});

/** A live WebSocket, as the Workers runtime hands it over. */
interface RuntimeSocket {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (event: { data: string }) => void): void;
}

/** Open a WebSocket through the Worker. */
async function upgrade(
  path: string,
  headers: Record<string, string> = {},
): Promise<{ status: number; socket?: RuntimeSocket }> {
  const response = await mf!.dispatchFetch(`${BASE}${path}`, {
    headers: { Upgrade: 'websocket', ...headers },
  });
  const socket = (response as unknown as { webSocket?: RuntimeSocket }).webSocket;
  return { status: response.status, socket };
}

/** Collect the envelopes a socket receives. */
function collect(socket: RuntimeSocket): { received: Record<string, unknown>[] } {
  const received: Record<string, unknown>[] = [];
  socket.addEventListener('message', (event) => {
    received.push(JSON.parse(event.data) as Record<string, unknown>);
  });
  return { received };
}

/**
 * Open a real WebSocket client against the runtime — the way a phone or the
 * extension would — and report how it ends.
 *
 * `closed` resolves with the close code and reason the relay sent, and how
 * many messages arrived before it; `firstMessage` with the first envelope.
 */
async function connectClient(
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  socket: WebSocket;
  closed: Promise<{ code: number; reason: string; messages: number }>;
  firstMessage: Promise<unknown>;
}> {
  const url = await mf!.ready;
  const target = new URL(path, url);
  target.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  const socket = new WebSocket(target, { headers });
  let messages = 0;
  let resolveFirst: (value: unknown) => void = () => {};
  const firstMessage = new Promise<unknown>((resolve) => {
    resolveFirst = resolve;
  });
  socket.on('message', (data: Buffer) => {
    messages++;
    resolveFirst(JSON.parse(data.toString('utf8')));
  });
  const closed = new Promise<{ code: number; reason: string; messages: number }>((resolve) => {
    socket.once('close', (code: number, reason: Buffer) =>
      resolve({ code, reason: reason.toString('utf8'), messages }),
    );
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
  });
  return { socket, closed, firstMessage };
}

describe('the Worker in workerd', () => {
  it('serves the phone page at /pair, where the pairing link points', async () => {
    const response = await mf!.dispatchFetch(`${BASE}/pair`, { redirect: 'manual' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(PAGE);
  });

  it('says which relay it is at /version, and which loader it serves', async () => {
    const response = await mf!.dispatchFetch(`${BASE}/version`, { redirect: 'manual' });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      relay: RELAY_VERSION,
      loader: '7',
      revision: RELAY_REVISION,
    });
  });

  it('still serves the loader record at /VERSION', async () => {
    const response = await mf!.dispatchFetch(`${BASE}/VERSION`, { redirect: 'manual' });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(LOADER_RECORD);
  });

  it('forbids other sites to frame the page and its files', async () => {
    for (const requested of ['/', '/pair', '/loader.js', '/version', '/nope']) {
      const response = await mf!.dispatchFetch(`${BASE}${requested}`, { redirect: 'manual' });
      expect(response.headers.get('content-security-policy'), requested).toBe(
        "frame-ancestors 'none'",
      );
      await response.arrayBuffer();
    }
  });

  it('refuses a request that is not a WebSocket upgrade', async () => {
    const response = await mf!.dispatchFetch(`${BASE}/ws/v1/host?machine=${MACHINE}`);
    expect(response.status).toBe(426);
  });

  it('refuses an upgrade without a machine', async () => {
    const { status } = await upgrade('/ws/v1/host');
    expect(status).toBe(400);
  });

  it('accepts a host that presents the token', async () => {
    const { status, socket } = await upgrade(`/ws/v1/host?machine=${MACHINE}`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(status).toBe(101);
    expect(socket).toBeDefined();
    socket!.accept();
    socket!.close();
  });

  it('refuses a host with the wrong token', async () => {
    const { status } = await upgrade(`/ws/v1/host?machine=${MACHINE}`, {
      Authorization: 'Bearer wrong',
    });
    expect(status).toBe(401);
  });

  it('refuses a phone with a close code a browser can read', async () => {
    // A browser does not show a page the status of a refused upgrade, so a
    // phone is accepted and closed at once with a code. This is the runtime
    // doing it for real: a 101, then a close frame, and nothing else.
    const machine = 'machine-refusals';
    const offline = await connectClient(`/ws/v1/device?machine=${machine}&device=d1`);
    expect(await offline.closed).toEqual({ code: 4503, reason: 'machine offline', messages: 0 });

    const host = await connectClient(`/ws/v1/host?machine=${machine}`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    host.socket.send(JSON.stringify({ op: 'open', machine, room: 'room-1' }));
    host.socket.send(JSON.stringify({ op: 'devices', machine, devices: ['d1'] }));
    await new Promise((resolve) => setTimeout(resolve, 100));

    const stranger = await connectClient(`/ws/v1/device?machine=${machine}&device=stranger`);
    expect(await stranger.closed).toEqual({ code: 4403, reason: 'not paired', messages: 0 });

    const pairing = await connectClient(`/ws/v1/pair?machine=${machine}&pair=p-unknown`);
    expect(await pairing.closed).toEqual({
      code: 4404,
      reason: 'unknown pairing channel',
      messages: 0,
    });
    host.socket.close();
  });

  it('greets a host with the relay revision', async () => {
    const host = await connectClient(`/ws/v1/host?machine=machine-greeting`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(await host.firstMessage).toEqual({ op: 'welcome', rev: 1 });
    host.socket.close();
  });

  it('answers a protocol ping with a pong', async () => {
    // The Cloudflare target's keep-alive comes from the platform: the
    // Workers runtime answers protocol pings itself, and does not even wake
    // the hibernated object for them. The Node target has to ping by hand.
    const url = await mf!.ready;
    const target = new URL('/ws/v1/host', url);
    target.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
    target.searchParams.set('machine', MACHINE);
    const client = new WebSocket(target, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve());
      client.once('error', reject);
    });

    const ponged = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 5000);
      client.once('pong', () => {
        clearTimeout(timer);
        resolve(true);
      });
      client.ping();
    });
    expect(ponged).toBe(true);
    client.close();
  });

  it('routes frames between a host and a device', async () => {
    const { socket: hostSocket } = await upgrade(`/ws/v1/host?machine=${MACHINE}`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    expect(hostSocket).toBeDefined();
    const host = collect(hostSocket!);
    hostSocket!.accept();

    hostSocket!.send(JSON.stringify({ op: 'open', machine: MACHINE, room: 'room-1' }));
    hostSocket!.send(JSON.stringify({ op: 'devices', machine: MACHINE, devices: [DEVICE] }));

    // The device is refused — accepted and closed with "machine offline" —
    // until the relay has processed the host's announcement, so the
    // connection is retried briefly. An admitted device is sent the rooms
    // straight away; a refused one is closed without a message.
    let deviceSocket: RuntimeSocket | undefined;
    let device: { received: Record<string, unknown>[] } | undefined;
    for (let attempt = 0; attempt < 20 && !deviceSocket; attempt++) {
      const candidate = await upgrade(`/ws/v1/device?machine=${MACHINE}&device=${DEVICE}`);
      if (candidate.socket) {
        const seen = collect(candidate.socket);
        candidate.socket.accept();
        await new Promise((resolve) => setTimeout(resolve, 50));
        if (seen.received.length > 0) {
          deviceSocket = candidate.socket;
          device = seen;
          break;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(deviceSocket).toBeDefined();

    // The device is told which rooms are open.
    expect(device!.received[0]).toEqual({ op: 'rooms', rooms: ['room-1'] });

    // The host's frame reaches the device.
    hostSocket!.send(
      JSON.stringify({ op: 'frame', room: 'room-1', device: DEVICE, ct: 'AAAA' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(device!.received[1]).toEqual({
      op: 'frame',
      room: 'room-1',
      device: DEVICE,
      ct: 'AAAA',
    });

    // The device's frame reaches the host.
    deviceSocket!.send(JSON.stringify({ op: 'frame', room: 'room-1', ct: 'BBBB' }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(
      host.received.find((envelope) => envelope['op'] === 'frame'),
    ).toEqual({ op: 'frame', room: 'room-1', device: DEVICE, ct: 'BBBB' });

    hostSocket!.close();
    deviceSocket!.close();
  });
});
