/**
 * The Node target's own tests.
 *
 * The shared suite covers the WebSocket behaviour; this file covers the parts
 * that only the Node target has: the HTTP surface it serves (the phone's
 * page, the health check), the rate limit, the keep-alive, the frame size
 * boundary, and the machine a host is bound to.
 */

import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import * as net from 'node:net';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { PAGE_FRAME_POLICY, RelayServer } from '../src/node/server.js';
import { LOADER_VERSION_UNKNOWN, RELAY_VERSION } from '../src/core/version.js';
import {
  RELAY_CLOSE_MACHINE_OFFLINE,
  RELAY_MAX_CT_CHARS,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_REVISION,
} from '@sqowe/remote-protocol/envelope';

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

/**
 * Wait until a condition holds, or give up after the timeout.
 *
 * Polling beats a fixed sleep: the test does not assume how long the relay
 * needs, and a failure is a failure rather than a race.
 */
async function waitFor(check: () => boolean, timeoutMs = 2000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return check();
}

/**
 * Encode one masked text frame — the shape a client must send.
 *
 * A client masks its frames; a server does not. The mask is random per
 * frame, so the bytes are not reusable.
 */
function clientFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const mask = randomBytes(4);
  const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([header, mask, masked]);
}

/**
 * A WebSocket client that never answers a ping.
 *
 * A `ws` client answers automatically, as the protocol requires — so the only
 * way to test that the relay gives up on a dead connection is to speak the
 * handshake by hand and then stay silent.
 */
function silentClient(
  port: number,
  path: string,
  headers: Record<string, string>,
): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const key = randomBytes(16).toString('base64');
    let response = '';
    let upgraded = false;

    socket.on('data', (chunk: Buffer) => {
      // Everything after the handshake is a frame, and this client ignores
      // frames on purpose.
      if (upgraded) return;
      response += chunk.toString('latin1');
      if (!response.includes('\r\n\r\n')) return;
      upgraded = true;
      if (!response.startsWith('HTTP/1.1 101')) {
        reject(new Error(`the relay refused the upgrade: ${response.split('\r\n')[0] ?? ''}`));
        return;
      }
      resolve(socket);
    });
    socket.on('error', reject);

    socket.write(
      `GET ${path} HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${port}\r\n` +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Key: ${key}\r\n` +
        'Sec-WebSocket-Version: 13\r\n' +
        Object.entries(headers)
          .map(([name, value]) => `${name}: ${value}\r\n`)
          .join('') +
        '\r\n',
    );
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

  it('says which relay it is at /version', async () => {
    const { base } = await start();
    const response = await fetch(`${base}/version`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    const report = (await response.json()) as { relay: string; revision: number };
    expect(report.relay).toBe(RELAY_VERSION);
    expect(report.revision).toBe(RELAY_REVISION);
  });

  describe('with a loader of its own', () => {
    const made: string[] = [];

    afterEach(() => {
      for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
    });

    /** A loader directory holding exactly these files. */
    function loaderWith(files: Record<string, string>): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-relay-loader-'));
      made.push(dir);
      for (const [name, content] of Object.entries(files)) {
        fs.writeFileSync(path.join(dir, name), content);
      }
      return dir;
    }

    it('serves the page at /pair, the same page as at the root', async () => {
      const page = '<!doctype html><p>the phone page</p>';
      const { base } = await start({ loaderDir: loaderWith({ 'index.html': page }) });
      expect(await (await fetch(`${base}/pair`)).text()).toBe(page);
      expect(await (await fetch(`${base}/`)).text()).toBe(page);
    });

    it('forbids other sites to frame anything it serves', async () => {
      const { base } = await start({
        loaderDir: loaderWith({ 'index.html': '<!doctype html>', 'loader.js': '1' }),
      });
      for (const requested of ['/pair', '/', '/loader.js', '/healthz', '/version', '/nope.js']) {
        const response = await fetch(`${base}${requested}`);
        expect(response.headers.get('content-security-policy'), requested).toBe(
          "frame-ancestors 'none'",
        );
      }
      expect(PAGE_FRAME_POLICY).toBe("frame-ancestors 'none'");
    });

    it('says the phone page is not built when the loader is missing', async () => {
      const { base } = await start({ loaderDir: loaderWith({}) });
      const response = await fetch(`${base}/pair`);
      expect(response.status).toBe(404);
      expect(await response.text()).toContain('has not been built');
    });

    it('answers a plain 404 for a file the installed loader does not have', async () => {
      const { base } = await start({ loaderDir: loaderWith({ 'index.html': '<!doctype html>' }) });
      const response = await fetch(`${base}/favicon.ico`);
      expect(response.status).toBe(404);
      const text = await response.text();
      expect(text).toBe('not found\n');
    });

    it('says at /version which loader it serves, out of the record', async () => {
      const record = 'loader 7\ninstalled 2026-12-12\nfiles index.html\n';
      const { base } = await start({
        loaderDir: loaderWith({ 'index.html': '<!doctype html>', VERSION: record }),
      });
      const response = await fetch(`${base}/version`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        relay: RELAY_VERSION,
        loader: '7',
        revision: RELAY_REVISION,
      });
    });

    it('says the loader is unknown when the record is not there', async () => {
      const { base } = await start({ loaderDir: loaderWith({ 'index.html': '<!doctype html>' }) });
      const report = (await (await fetch(`${base}/version`)).json()) as { loader: string };
      expect(report.loader).toBe(LOADER_VERSION_UNKNOWN);
    });

    it('still serves the loader record at /VERSION — /version is a path of its own', async () => {
      const record = 'loader 7\ninstalled 2026-12-12\nfiles index.html\n';
      const { base } = await start({
        loaderDir: loaderWith({ 'index.html': '<!doctype html>', VERSION: record }),
      });
      const response = await fetch(`${base}/VERSION`);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(record);
    });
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

    // The first attempt is within the limit: the machine has no window, so
    // the phone is accepted and closed at once with "machine offline". It
    // still counts against the limit, and the second attempt is refused
    // before the upgrade.
    const first = await connect(url);
    const code = await new Promise<number>((resolve) => first.once('close', resolve));
    expect(code).toBe(RELAY_CLOSE_MACHINE_OFFLINE);
    await expect(connect(url)).rejects.toThrow();
  });

  it('refuses an upgrade that carries no token', async () => {
    const { started } = await start({ rateLimit: 0 });
    const url = `ws://127.0.0.1:${started.port}/ws/v1/host`;
    await expect(connect(url)).rejects.toThrow();
  });
});

describe('the keep-alive', () => {
  it('pings a connected client', async () => {
    const { started } = await start({ pingIntervalMs: 50 });
    const host = await connect(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
      Authorization: `Bearer ${TOKEN}`,
    });

    // A `ws` client answers a ping automatically, so the connection stays
    // alive — but the ping itself is what this is about.
    const pinged = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000);
      host.once('ping', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    expect(pinged).toBe(true);
    host.close();
  });

  it('keeps a responsive client connected across several intervals', async () => {
    const { started } = await start({ pingIntervalMs: 50 });
    const host = new WebSocket(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    // The counter is attached before the connection is open, so no ping can
    // slip past it.
    let pings = 0;
    host.on('ping', () => {
      pings++;
    });
    await new Promise<void>((resolve, reject) => {
      host.once('open', () => resolve());
      host.once('error', reject);
    });

    // Three intervals is three pings. The client answers every one of them,
    // so the relay must not close the connection — the pong tracking is what
    // decides that, and this is what would catch it being broken.
    expect(await waitFor(() => pings >= 3)).toBe(true);
    expect(host.readyState).toBe(WebSocket.OPEN);
    host.close();
  });

  it('does not ping when the keep-alive is turned off', async () => {
    const { started } = await start({ pingIntervalMs: 0 });
    const host = new WebSocket(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });
    let pings = 0;
    host.on('ping', () => {
      pings++;
    });
    await new Promise<void>((resolve, reject) => {
      host.once('open', () => resolve());
      host.once('error', reject);
    });

    // Six times the interval the test above uses — so a ping would have
    // arrived if the keep-alive were on.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(pings).toBe(0);
    expect(host.readyState).toBe(WebSocket.OPEN);
    host.close();
  });

  it('takes the keep-alive interval from the environment', async () => {
    process.env['RELAY_PING_INTERVAL_MS'] = '50';
    try {
      const { started } = await start();
      const host = new WebSocket(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      let pings = 0;
      host.on('ping', () => {
        pings++;
      });
      await new Promise<void>((resolve, reject) => {
        host.once('open', () => resolve());
        host.once('error', reject);
      });
      expect(await waitFor(() => pings >= 1)).toBe(true);
      host.close();
    } finally {
      delete process.env['RELAY_PING_INTERVAL_MS'];
    }
  });

  it('ignores a keep-alive interval that is not a number', async () => {
    // A mistyped variable must not turn into a zero interval, which would
    // ping as fast as the event loop allows.
    process.env['RELAY_PING_INTERVAL_MS'] = 'often';
    try {
      const { started } = await start();
      const host = new WebSocket(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      let pings = 0;
      host.on('ping', () => {
        pings++;
      });
      await new Promise<void>((resolve, reject) => {
        host.once('open', () => resolve());
        host.once('error', reject);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(pings).toBe(0);
      host.close();
    } finally {
      delete process.env['RELAY_PING_INTERVAL_MS'];
    }
  });

  it('ignores a keep-alive interval that is not a whole number of milliseconds', async () => {
    // `parseInt('0.5')` is 0 and `parseInt('50ms')` is 50 — a prefix of the
    // value, not the value. Neither may reach the timer.
    for (const raw of ['0.5', '50ms', '30 000']) {
      process.env['RELAY_PING_INTERVAL_MS'] = raw;
      const { started } = await start();
      try {
        const host = new WebSocket(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
          headers: { Authorization: `Bearer ${TOKEN}` },
        });
        let pings = 0;
        host.on('ping', () => {
          pings++;
        });
        await new Promise<void>((resolve, reject) => {
          host.once('open', () => resolve());
          host.once('error', reject);
        });
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(pings).toBe(0);
        host.close();
      } finally {
        await started.stop();
        delete process.env['RELAY_PING_INTERVAL_MS'];
      }
    }
  });

  it('ignores a keep-alive interval that is larger than a timer can hold', async () => {
    // Node clamps a delay it cannot represent to 1 ms. The relay must not
    // pass such a value on: the heartbeat would ping as fast as the event
    // loop allows and close healthy connections.
    process.env['RELAY_PING_INTERVAL_MS'] = '99999999999';
    try {
      const { started } = await start();
      const host = new WebSocket(`ws://127.0.0.1:${started.port}/ws/v1/host`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      let pings = 0;
      host.on('ping', () => {
        pings++;
      });
      await new Promise<void>((resolve, reject) => {
        host.once('open', () => resolve());
        host.once('error', reject);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(pings).toBe(0);
      host.close();
    } finally {
      delete process.env['RELAY_PING_INTERVAL_MS'];
    }
  });

  it('refuses a keep-alive interval that a timer could not hold', async () => {
    // From the code this is a bug, not an operator's typo, so it is refused
    // loudly rather than quietly turned into a 1 ms timer.
    for (const value of [Number.NaN, Number.POSITIVE_INFINITY, 2_147_483_648, -1, 0.5]) {
      await expect(RelayServer.start({ port: 0, host: '127.0.0.1', token: TOKEN, pingIntervalMs: value })).rejects.toThrow(RangeError);
    }
  });

  it('closes a connection that does not answer the ping', async () => {
    const { started } = await start({ pingIntervalMs: 50 });
    const socket = await silentClient(started.port, '/ws/v1/host', {
      Authorization: `Bearer ${TOKEN}`,
    });

    // The close listener is attached before anything is awaited, so a
    // connection that dies early is not missed. The socket is checked too:
    // a close that already happened would never fire the event again.
    const closed = new Promise<boolean>((resolve) => {
      if (socket.destroyed) {
        resolve(true);
        return;
      }
      const timer = setTimeout(() => resolve(false), 5000);
      socket.once('close', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    // The client opens a room, so the test can watch the routing state as
    // well as the socket.
    socket.write(clientFrame(JSON.stringify({ op: 'open', machine: 'm1', room: 'r1' })));
    expect(await waitFor(() => started.router.rooms('m1').includes('r1'))).toBe(true);

    // The peer is gone, so the relay gave up on it rather than keeping a
    // dead connection in the routing table.
    expect(await closed).toBe(true);

    // And it is gone from the routing state too: the room went offline with
    // the window that opened it.
    expect(await waitFor(() => started.router.rooms('m1').length === 0)).toBe(true);
  });
});

describe('the machine a host is bound to', () => {
  it('drops an open for another machine than the query named', async () => {
    const { started } = await start();
    const host = await connect(`ws://127.0.0.1:${started.port}/ws/v1/host?machine=m1`, {
      Authorization: `Bearer ${TOKEN}`,
    });

    // The query bound the host to `m1`, so an `open` for `m2` is dropped.
    // The two frames keep their order, so once the second one has been
    // processed the first one has been processed too — no sleep needed.
    host.send(JSON.stringify({ op: 'open', machine: 'm2', room: 'r1' }));
    host.send(JSON.stringify({ op: 'open', machine: 'm1', room: 'r2' }));

    expect(await waitFor(() => started.router.rooms('m1').includes('r2'))).toBe(true);
    // The room of the machine the host was not bound to was never opened.
    expect(started.router.rooms('m2')).toEqual([]);
    // The host is still bound to `m1` — the dropped `open` did not move it
    // to the other machine, so it cannot announce a device there either.
    // The `open` that follows keeps the frame order, so once it has been
    // processed the device list has been processed too.
    host.send(JSON.stringify({ op: 'devices', machine: 'm2', devices: ['d1'] }));
    host.send(JSON.stringify({ op: 'open', machine: 'm1', room: 'r3' }));
    expect(await waitFor(() => started.router.rooms('m1').includes('r3'))).toBe(true);
    expect(started.router.mayConnectDevice('m2', 'd1')).toBe(false);
    // The connection survives the dropped frame.
    expect(host.readyState).toBe(WebSocket.OPEN);
    host.close();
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
