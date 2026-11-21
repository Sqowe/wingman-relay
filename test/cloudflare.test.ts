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
 * ## Why the assets are a fake binding
 *
 * Miniflare's own assets feature *replaces* the default entrypoint with the
 * assets proxy, so the Worker would never see the request. The static files
 * are Cloudflare's job anyway; what is the relay's code is the *forwarding*,
 * and that is what this test covers.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { Miniflare } from 'miniflare';
import { WebSocket } from 'ws';
import * as fs from 'node:fs';
import * as path from 'node:path';

const TOKEN = 'relay-token-for-tests';
const MACHINE = 'machine-1';
const DEVICE = 'device-1';
const BASE = 'https://relay.example';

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

  mf = new Miniflare({
    modules: true,
    scriptPath,
    compatibilityDate: '2026-01-01',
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

describe('the Worker in workerd', () => {
  it('says so when the static assets binding is missing', async () => {
    // Miniflare replaces the default entrypoint with the assets proxy when
    // assets are configured, so the Worker would never see the request — the
    // forwarding itself is covered by the unit test instead.
    const response = await mf!.dispatchFetch(`${BASE}/pair`);
    expect(response.status).toBe(500);
    expect(await response.text()).toContain('ASSETS');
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

  it('refuses a device the host has not announced', async () => {
    const { status } = await upgrade(`/ws/v1/device?machine=${MACHINE}&device=stranger`);
    expect(status).toBe(403);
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

    // The device is refused until the relay has processed the host's
    // announcement, so the connection is retried briefly.
    let deviceSocket: RuntimeSocket | undefined;
    for (let attempt = 0; attempt < 20 && !deviceSocket; attempt++) {
      const attempt2 = await upgrade(`/ws/v1/device?machine=${MACHINE}&device=${DEVICE}`);
      if (attempt2.socket) deviceSocket = attempt2.socket;
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(deviceSocket).toBeDefined();
    const device = collect(deviceSocket!);
    deviceSocket!.accept();

    // The device is told which rooms are open.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(device.received[0]).toEqual({ op: 'rooms', rooms: ['room-1'] });

    // The host's frame reaches the device.
    hostSocket!.send(
      JSON.stringify({ op: 'frame', room: 'room-1', device: DEVICE, ct: 'AAAA' }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(device.received[1]).toEqual({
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
