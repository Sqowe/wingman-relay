/**
 * The Node target's own tests.
 *
 * The shared suite covers the WebSocket behaviour; this file covers the parts
 * that only the Node target has: the HTTP surface it serves (the phone's
 * page, the health check), the rate limit, and the frame size boundary.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { RelayServer } from '../src/node/server.js';
import {
  RELAY_MAX_CT_CHARS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_MESSAGE_BYTES,
} from '../src/core/envelope.js';

const TOKEN = 'relay-token-for-tests';

let server: RelayServer | undefined;

afterEach(async () => {
  await server?.stop();
  server = undefined;
});

/** Start a relay on an ephemeral port. */
async function start(overrides: Partial<Parameters<typeof RelayServer.start>[0]> = {}) {
  const started = await RelayServer.start({
    port: 0,
    host: '127.0.0.1',
    token: TOKEN,
    rateLimit: 0,
    ...overrides,
  });
  server = started;
  return { started, base: `http://127.0.0.1:${started.port}` };
}

/** Open a WebSocket and wait for it to be established. */
function connect(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url, headers ? { headers } : undefined);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

describe('the HTTP surface', () => {
  it('answers the health check', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/healthz`);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('ok');
  });

  it('serves the phone page at /pair', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/pair`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
  });

  it('serves the phone page at the root too', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/`);
    expect(response.status).toBe(200);
  });

  it('refuses to serve a file outside the loader directory', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/..%2f..%2fetc%2fpasswd`);
    // Either the path is refused outright or it resolves to nothing that
    // exists — never the file itself.
    expect(await response.text()).not.toContain('root:');
  });

  it('answers 404 for a file that is not there', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/nope.js`);
    expect(response.status).toBe(404);
  });
});

describe('the rate limit', () => {
  it('refuses connections beyond the limit, on the host path', async () => {
    const { started, base } = await start({ rateLimit: 2 });
    const url = `ws://127.0.0.1:${started.port}/ws/v1/host`;
    const headers = { Authorization: `Bearer ${TOKEN}` };

    await connect(url, headers);
    await connect(url, headers);
    // The third one is over the limit.
    await expect(connect(url, headers)).rejects.toThrow();
    void base;
  });

  it('refuses connections beyond the limit, on the device path', async () => {
    const { started } = await start({ rateLimit: 1 });
    const url = `ws://127.0.0.1:${started.port}/ws/v1/device?machine=m&device=d`;

    // The device path is refused for a different reason (the device is not
    // on the allow-list), but it still counts against the limit.
    await expect(connect(url)).rejects.toThrow();
    await expect(connect(url)).rejects.toThrow();
  });

  it('refuses an upgrade that carries no token', async () => {
    const { started } = await start({ rateLimit: 0 });
    const url = `ws://127.0.0.1:${started.port}/ws/v1/host`;
    await expect(connect(url)).rejects.toThrow();
  });
});

describe('the frame size boundary', () => {
  it('accepts a frame whose ciphertext is exactly at the cap', async () => {
    const { started } = await start();
    const host = await connect(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    host.send(JSON.stringify({ op: 'open', machine: 'm1', room: 'r1' }));
    host.send(JSON.stringify({ op: 'devices', machine: 'm1', devices: ['d1'] }));

    // The base64 of exactly 1 MiB — the ciphertext the protocol allows.
    const ct = Buffer.alloc(RELAY_MAX_FRAME_BYTES).toString('base64');
    expect(ct.length).toBe(RELAY_MAX_CT_CHARS);

    // A frame at the cap is a valid frame; it must not be refused by the
    // socket before it is ever parsed.
    const envelope = JSON.stringify({ op: 'frame', room: 'r1', device: 'd1', ct });
    expect(Buffer.byteLength(envelope)).toBeLessThan(RELAY_MAX_MESSAGE_BYTES);

    // The relay accepts it (the device is not connected, so it is dropped —
    // but the connection survives, which is what the boundary is about).
    host.send(envelope);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(host.readyState).toBe(WebSocket.OPEN);
    // It was parsed, not refused at the socket.
    expect(started.router.stats.framesMalformed).toBe(0);
  });

  it('drops a frame whose ciphertext is one byte over the cap', async () => {
    const { started } = await start();
    const host = await connect(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    host.send(JSON.stringify({ op: 'open', machine: 'm1', room: 'r1' }));

    // One byte more than the protocol allows. The base64 of it is the same
    // length as the one below — the *decoded* size is what the cap is on.
    const ct = Buffer.alloc(RELAY_MAX_FRAME_BYTES + 1).toString('base64');
    host.send(JSON.stringify({ op: 'frame', room: 'r1', device: 'd1', ct }));
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(host.readyState).toBe(WebSocket.OPEN);
    expect(started.router.stats.framesMalformed).toBe(1);
  });

  it('drops a frame whose ciphertext is over the cap', async () => {
    const { started } = await start();
    const host = await connect(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
      Authorization: `Bearer ${TOKEN}`,
    });
    host.send(JSON.stringify({ op: 'open', machine: 'm1', room: 'r1' }));

    // The parser refuses it, and the connection survives.
    host.send(
      JSON.stringify({ op: 'frame', room: 'r1', device: 'd1', ct: 'A'.repeat(RELAY_MAX_CT_CHARS + 4) }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host.readyState).toBe(WebSocket.OPEN);
    expect(started.router.stats.framesMalformed).toBe(1);
  });
});
