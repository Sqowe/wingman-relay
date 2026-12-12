/**
 * The Node target — the relay as a single process.
 *
 * This is the "own server" deployment: a Docker container, a small VM, a
 * home server behind a tunnel. One process holds the whole routing table in
 * memory, which is the simplest thing that can possibly work, and it is what
 * most self-hosters will run.
 *
 * The routing itself lives in `src/core/router.ts` and is shared with the
 * Cloudflare Workers target; this module only does the Node-specific parts:
 * the HTTP server, the WebSocket handshake, the host token, the rate limit,
 * the keep-alive, the frame size cap, and serving the phone's page.
 *
 * ## The keep-alive is the one thing this target does on its own
 *
 * The Cloudflare target gets its keep-alive from the platform: the Workers
 * runtime answers protocol pings itself and does not even wake the hibernated
 * object for them. Node has no such thing, so the relay pings every
 * connection here and closes the ones that do not answer.
 *
 * The ping is a **protocol** ping, never an application message — the design
 * requires it: on the Cloudflare free plan every application message is a
 * Durable Object request, while a protocol ping is free.
 *
 * See `docs/self-hosting.md`.
 */

import { WebSocketServer, WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  RELAY_DEVICE_PATH,
  RELAY_HOST_PATH,
  RELAY_MAX_FRAME_BYTES,
  RELAY_MAX_MESSAGE_BYTES,
  RELAY_PAIR_PATH,
  encodeRelayEnvelope,
  type RelayEnvelope,
} from '@sqowe/remote-protocol/envelope';
import {
  RelayRouter,
  deviceRefusal,
  pairRefusal,
  type RelayPeer,
  type Refusal,
} from '../core/router.js';
import {
  LOADER_VERSION_FILE,
  LOADER_VERSION_UNKNOWN,
  RELAY_VERSION_PATH,
  parseLoaderVersion,
  versionReport,
} from '../core/version.js';

/**
 * The default keep-alive interval, in milliseconds.
 *
 * A peer that has vanished — a sleeping laptop, a dropped network — otherwise
 * stays in the routing table until the TCP stack gives up, which can take
 * minutes. Half a minute is a good answer to "is anybody still there?".
 */
const DEFAULT_PING_INTERVAL_MS = 30_000;

/**
 * The largest delay Node's timers represent.
 *
 * Above this — and for NaN or Infinity — Node clamps the delay to 1 ms. A
 * heartbeat on a 1 ms timer is a ping storm, and it would close healthy
 * connections: the pong of a connection that is merely slow would arrive
 * after the next tick.
 */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** Options for {@link RelayServer}. */
export interface RelayServerOptions {
  /** Port to listen on. `0` picks a free one. Defaults to 8080. */
  port?: number;
  /** Address to bind. Defaults to `0.0.0.0`. */
  host?: string;
  /**
   * The relay token.
   *
   * The relay's owner chooses it; the host app presents it as
   * `Authorization: Bearer <token>`. It stops strangers from opening rooms on
   * somebody else's relay, so it should be long and random.
   */
  token?: string;
  /**
   * Maximum number of connections per IP within {@link rateWindowMs}.
   * `0` disables the limit. Defaults to 20.
   */
  rateLimit?: number;
  /** Length of the rate-limit window, in milliseconds. Defaults to 60 000. */
  rateWindowMs?: number;
  /**
   * How often the relay pings a connection, in milliseconds.
   *
   * A connection that does not answer the ping is closed: the peer behind it
   * is gone, and the routing table must not keep it. The ping is a protocol
   * ping, never an application message.
   *
   * `0` turns the keep-alive off. Defaults to 30 seconds, or to
   * `RELAY_PING_INTERVAL_MS` when that is set.
   *
   * The value must be a whole number of milliseconds between 0 and
   * 2 147 483 647 — the largest delay Node's timers represent. Anything
   * else is refused with a `RangeError`, because Node would clamp it to
   * 1 ms and the heartbeat would close healthy connections.
   */
  pingIntervalMs?: number;
  /**
   * Trust `X-Forwarded-For` when it names the client.
   *
   * A relay is normally behind a reverse proxy, and the proxy's address is
   * what the socket sees — so without this the limit would be one shared
   * bucket for everybody behind that proxy. Only turn it on when the proxy
   * is the only thing that can reach the relay, and when it overwrites the
   * header rather than appending to it.
   *
   * Defaults to the `RELAY_TRUST_PROXY` environment variable.
   */
  trustProxy?: boolean;
  /**
   * The directory the phone's page is served from.
   *
   * The loader's files are built from `packages/loader` and installed into
   * `loader/` with `npm run build:loader`. Defaults to `loader` in the
   * current directory.
   */
  loaderDir?: string;
  /** Called for every refusal and every dropped frame. */
  onLog?: (message: string) => void;
}

/**
 * A `ws` socket, with the state the keep-alive tracks.
 *
 * The flag lives on the socket because the socket *is* the connection: a
 * heartbeat that kept its own bookkeeping in a map would have to be cleaned
 * up in step with the socket's own events.
 */
interface TrackedSocket extends WebSocket {
  /** Whether the socket answered the last keep-alive ping. */
  isAlive: boolean;
}

/** A `ws` socket, seen as a {@link RelayPeer}. */
class WsPeer implements RelayPeer {
  constructor(private readonly _socket: WebSocket) {}

  public send(envelope: RelayEnvelope): void {
    this._socket.send(encodeRelayEnvelope(envelope));
  }

  public close(code?: number, reason?: string): void {
    try {
      this._socket.close(code, reason);
    } catch {
      // The socket may already be gone.
      this._socket.terminate();
    }
  }
}

/**
 * The security policy the relay sends with everything it serves over plain
 * HTTP: no other site may show the phone's page inside a frame of its own.
 *
 * The page's own policy is a `<meta>` tag in the loader's `index.html`, and a
 * `<meta>` tag cannot say who may frame a page — only a header can. The
 * browser enforces both policies, so this one adds the framing rule and
 * loosens nothing. The Cloudflare target sends the same header
 * (`src/cf/room.ts`).
 */
export const PAGE_FRAME_POLICY = "frame-ancestors 'none'";

/** The loader's page, the one file whose absence means the loader is not installed. */
const LOADER_PAGE = 'index.html';

/** The relay, running on Node. */
export class RelayServer {
  private readonly _server: WebSocketServer;
  private readonly _http: http.Server;
  private readonly _router: RelayRouter;
  private readonly _token: string;
  private readonly _rateLimit: number;
  private readonly _rateWindowMs: number;
  private readonly _trustProxy: boolean;
  private readonly _loaderDir: string;
  private readonly _onLog: (message: string) => void;
  private readonly _pingIntervalMs: number;
  private readonly _connectionsByIp = new Map<string, { count: number; resetAt: number }>();
  /** The live sockets, so `stop()` can tear them down at once. */
  private readonly _sockets = new Set<TrackedSocket>();
  /** The keep-alive timer, while the relay runs. */
  private _pingTimer: NodeJS.Timeout | undefined;
  private _port = 0;

  private constructor(
    server: WebSocketServer,
    httpServer: http.Server,
    router: RelayRouter,
    token: string,
    rateLimit: number,
    rateWindowMs: number,
    trustProxy: boolean,
    loaderDir: string,
    onLog: (message: string) => void,
    pingIntervalMs: number,
  ) {
    this._server = server;
    this._http = httpServer;
    this._router = router;
    this._token = token;
    this._rateLimit = rateLimit;
    this._rateWindowMs = rateWindowMs;
    this._trustProxy = trustProxy;
    this._loaderDir = loaderDir;
    this._onLog = onLog;
    this._pingIntervalMs = pingIntervalMs;
  }

  /** Start the relay. */
  public static async start(options: RelayServerOptions = {}): Promise<RelayServer> {
    const router = new RelayRouter({ onLog: options.onLog });
    const server = new WebSocketServer({
      // The frame cap is enforced by the library as well as by the routing
      // code: an oversized message is refused at the socket, before it is
      // ever parsed. The limit is on the *message*, so it has to allow for
      // the base64 the ciphertext travels in.
      maxPayload: RELAY_MAX_MESSAGE_BYTES,
      noServer: true,
    });
    const httpServer = http.createServer((req, res) => relay._onRequest(req, res));

    const relay = new RelayServer(
      server,
      httpServer,
      router,
      options.token ?? process.env['RELAY_TOKEN'] ?? '',
      options.rateLimit ?? 20,
      options.rateWindowMs ?? 60_000,
      options.trustProxy ?? process.env['RELAY_TRUST_PROXY'] === 'true',
      options.loaderDir ?? path.resolve(process.cwd(), 'loader'),
      options.onLog ?? (() => {}),
      checkPingInterval(options.pingIntervalMs ?? pingIntervalFromEnv()),
    );

    httpServer.on('upgrade', (request, socket, head) => relay._onUpgrade(request, socket, head));

    await new Promise<void>((resolve, reject) => {
      httpServer.once('error', reject);
      httpServer.listen(options.port ?? 8080, options.host ?? '0.0.0.0', () => {
        httpServer.removeListener('error', reject);
        resolve();
      });
    });

    const address = httpServer.address() as AddressInfo;
    relay._port = address.port;
    relay._startHeartbeat();
    return relay;
  }

  /** The port the relay listens on. */
  public get port(): number {
    return this._port;
  }

  /** The routing core, for the status endpoint and for tests. */
  public get router(): RelayRouter {
    return this._router;
  }

  /** Stop the relay and close every connection. */
  public async stop(): Promise<void> {
    this._stopHeartbeat();
    // `terminate()` rather than `close()`: the closing handshake is polite
    // but slow, and the HTTP server will not finish closing while a
    // half-closed socket is still attached to it.
    for (const socket of this._sockets) socket.terminate();
    this._sockets.clear();
    try {
      this._server.close();
    } catch {
      // The server was never listening.
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this._http.close(finish);
      // Force any connection the HTTP server still considers open.
      const closeAll = (
        this._http as unknown as { closeAllConnections?: () => void }
      ).closeAllConnections;
      closeAll?.call(this._http);
      // A test helper must never hang the suite, so the close is capped.
      const timer = setTimeout(finish, 2000);
      timer.unref?.();
    });
  }

  // ─── Ordinary HTTP ─────────────────────────────────────────────────────────

  /**
   * The phone's page, the health check, the version, and nothing else.
   *
   * The relay is not a website: it serves the loader's files, answers a
   * health probe and says which relay it is, and every other path is a 404.
   *
   * Every response here — the page, its files, the health check, the version,
   * a refusal — forbids other sites to frame it ({@link PAGE_FRAME_POLICY}).
   * A WebSocket upgrade does not come through here.
   */
  private _onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost');
    // Set before any `writeHead`, which merges it into every response below.
    res.setHeader('Content-Security-Policy', PAGE_FRAME_POLICY);

    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok\n');
      return;
    }

    // Answered before the loader's files, and matched exactly: the loader's
    // own record is the file `VERSION` in the loader directory, and it stays
    // reachable at `/VERSION`.
    if (url.pathname === RELAY_VERSION_PATH) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(versionReport(this._loaderVersion())));
      return;
    }

    if (url.pathname === '/pair' || url.pathname === '/') {
      this._serveLoaderFile(res, LOADER_PAGE);
      return;
    }

    this._serveLoaderFile(res, url.pathname.slice(1));
  }

  /**
   * The version of the loader this relay serves.
   *
   * Read from the record `npm run copy:loader` writes into the loader
   * directory, per request: the record is the only place that says what is
   * installed, and a relay that serves a loader it cannot name says
   * `'unknown'` rather than guess.
   */
  private _loaderVersion(): string {
    try {
      const record = fs.readFileSync(path.join(this._loaderDir, LOADER_VERSION_FILE), 'utf8');
      return parseLoaderVersion(record);
    } catch {
      return LOADER_VERSION_UNKNOWN;
    }
  }

  /**
   * Serve one file from the loader directory.
   *
   * The path is resolved and then checked to be *inside* the directory, so a
   * request cannot walk out of it (`../../etc/passwd`).
   */
  private _serveLoaderFile(res: http.ServerResponse, requested: string): void {
    let target = path.resolve(this._loaderDir, requested);
    const root = path.resolve(this._loaderDir);
    if (target !== root && !target.startsWith(root + path.sep)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('forbidden\n');
      return;
    }

    let content: Buffer;
    try {
      content = fs.readFileSync(target);
    } catch {
      // The file is not there. That says the loader is missing only when its
      // page is missing too; otherwise it is a path the loader does not have
      // (a browser asks for `/favicon.ico` on its own, say).
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      if (fs.existsSync(path.join(root, LOADER_PAGE))) {
        res.end('not found\n');
      } else {
        res.end(
          'The phone page has not been built into this relay yet.\n' +
            'Build it into the loader/ directory with npm run build:loader.\n',
        );
      }
      return;
    }

    const type = contentTypeFor(target);
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(content);
  }

  // ─── Connection handling ───────────────────────────────────────────────────

  /**
   * Decide a connection before anything is routed on it.
   *
   * A host, a malformed request and a request over the rate limit are
   * refused as an HTTP error, before the WebSocket handshake. A phone — a
   * device or a pairing session — that may not connect is accepted and
   * closed at once with a close code instead, because a browser shows a page
   * the code but not the status. Either way no ciphertext is ever exchanged
   * with a stranger.
   */
  private _onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const path = url.pathname;

    // Every upgrade path is rate-limited, not just the host's: the limit
    // exists to keep a stranger from opening connections in bulk, whichever
    // endpoint they aim at.
    if (!this._allowByIp(request)) {
      rejectUpgrade(socket, 429, 'rate limited');
      return;
    }

    if (path === RELAY_HOST_PATH) {
      const expected = this._token ? `Bearer ${this._token}` : '';
      if (!expected || request.headers['authorization'] !== expected) {
        this._router.noteRefusal('host');
        rejectUpgrade(socket, 401, 'unauthorized');
        return;
      }
      this._accept(request, socket, head, {
        role: 'host',
        // The machine the host belongs to. The host app always sends it,
        // and a host that names one is **bound** to it at the upgrade — so
        // its first `open` must name the same machine, and an `open` for
        // another one is dropped by the core.
        //
        // The Cloudflare target needs the query for the routing itself (the
        // Durable Object that owns a machine is chosen by name); the Node
        // target does not need it, but binding early is the stricter of the
        // two and keeps the two targets' behaviour the same.
        machine: url.searchParams.get('machine') ?? '',
        device: '',
        pairId: '',
      });
      return;
    }

    if (path === RELAY_DEVICE_PATH) {
      const machine = url.searchParams.get('machine') ?? '';
      const device = url.searchParams.get('device') ?? '';
      if (!machine || !device) {
        rejectUpgrade(socket, 400, 'machine and device are required');
        return;
      }
      const admission = this._router.deviceAdmission(machine, device);
      if (admission !== 'ok') {
        this._router.noteRefusal('device');
        this._refuseAfterUpgrade(request, socket, head, deviceRefusal(admission));
        return;
      }
      this._accept(request, socket, head, {
        role: 'device',
        machine,
        device,
        pairId: '',
      });
      return;
    }

    if (path === RELAY_PAIR_PATH) {
      const machine = url.searchParams.get('machine') ?? '';
      const pairId = url.searchParams.get('pair') ?? '';
      if (!machine || !pairId) {
        rejectUpgrade(socket, 400, 'machine and pair are required');
        return;
      }
      const admission = this._router.pairAdmission(machine, pairId);
      if (admission !== 'ok') {
        this._refuseAfterUpgrade(request, socket, head, pairRefusal(admission));
        return;
      }
      this._accept(request, socket, head, {
        role: 'pair',
        machine,
        device: '',
        pairId,
      });
      return;
    }

    rejectUpgrade(socket, 404, 'unknown path');
  }

  /**
   * Refuse a phone: accept its connection and close it at once with a code.
   *
   * A browser does not show a page the status of a refused upgrade — the
   * page sees only an abnormal closure, the same as a dropped network — but
   * it does show a close code. The connection is never registered with the
   * router, and nothing but the close is ever sent on it.
   */
  private _refuseAfterUpgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    refusal: Refusal,
  ): void {
    this._server.handleUpgrade(request, socket, head, (ws) => {
      const tracked = ws as TrackedSocket;
      tracked.isAlive = true;
      // Tracked so that `stop()` can tear it down if the peer never answers
      // the close.
      this._sockets.add(tracked);
      ws.on('close', () => this._sockets.delete(tracked));
      ws.on('error', () => ws.terminate());
      ws.close(refusal.code, refusal.reason);
    });
  }

  private _accept(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    registration: { role: 'host' | 'device' | 'pair'; machine: string; device: string; pairId: string },
  ): void {
    this._server.handleUpgrade(request, socket, head, (ws) => {
      const peer = new WsPeer(ws);
      const tracked = ws as TrackedSocket;
      tracked.isAlive = true;
      // A pong is the answer to the keep-alive ping — and the only proof
      // that the peer is still there.
      tracked.on('pong', () => {
        tracked.isAlive = true;
      });
      this._sockets.add(tracked);
      this._router.register(peer, registration);
      ws.on('message', (data: Buffer) => {
        this._router.handleMessage(peer, data.toString('utf8'));
      });
      ws.on('close', () => {
        this._sockets.delete(tracked);
        this._router.unregister(peer);
      });
      ws.on('error', (err: Error) => {
        // A frame beyond the size cap, or a connection that dropped. Without
        // a handler the error would be an uncaught exception.
        if ((err as { code?: string }).code === 'WS_ERR_UNSUPPORTED_MESSAGE_LENGTH') {
          this._router.noteTooLarge();
        }
        ws.terminate();
      });
    });
  }

  /**
   * The keep-alive.
   *
   * The relay pings every connection on an interval and closes the ones that
   * do not answer: a peer that has vanished — a sleeping laptop, a dropped
   * network — otherwise stays in the routing table until the TCP stack gives
   * up, which can take minutes. The phone would show the room as online for
   * all that time.
   *
   * The ping is a **protocol** ping, never an application message. The
   * design requires it (§5.5): on the Cloudflare free plan an application
   * message is a Durable Object request, while a protocol ping is free — and
   * the Cloudflare target gets the same behaviour from the platform, which
   * answers pings itself without waking the hibernated object.
   *
   * A socket that has not ponged within one interval is closed, so a slow
   * round trip has a full interval to make.
   */
  private _startHeartbeat(): void {
    if (this._pingIntervalMs <= 0) return;
    this._pingTimer = setInterval(() => {
      for (const socket of this._sockets) {
        // A socket that is not open is on its way out; the 'close' handler
        // takes it out of the set.
        if (socket.readyState !== WebSocket.OPEN) continue;
        if (!socket.isAlive) {
          this._onLog('closed a connection that did not answer the keep-alive ping');
          socket.terminate();
          continue;
        }
        socket.isAlive = false;
        socket.ping();
      }
    }, this._pingIntervalMs);
    // The heartbeat must not keep the process alive on its own.
    this._pingTimer.unref?.();
  }

  /** Stop the keep-alive. */
  private _stopHeartbeat(): void {
    if (!this._pingTimer) return;
    clearInterval(this._pingTimer);
    this._pingTimer = undefined;
  }

  /**
   * The rate limiter.
   *
   * The bucket is per client address, and entries that have expired are
   * dropped rather than kept for ever.
   */
  private _allowByIp(request: IncomingMessage): boolean {
    if (this._rateLimit <= 0) return true;
    const ip = this._clientAddress(request);
    const now = Date.now();

    // Expire the stale buckets, so the map does not grow for ever.
    if (this._connectionsByIp.size > 256) {
      for (const [key, entry] of this._connectionsByIp) {
        if (now > entry.resetAt) this._connectionsByIp.delete(key);
      }
    }

    const entry = this._connectionsByIp.get(ip);
    if (!entry || now > entry.resetAt) {
      this._connectionsByIp.set(ip, { count: 1, resetAt: now + this._rateWindowMs });
      return true;
    }
    entry.count += 1;
    return entry.count <= this._rateLimit;
  }

  /**
   * The client's address.
   *
   * With a reverse proxy in front, the socket's address is the proxy's, so
   * every client would share one bucket. `trustProxy` says to believe the
   * `X-Forwarded-For` header instead — only safe when the proxy is the only
   * thing that can reach the relay, and when it overwrites the header rather
   * than appending to it.
   */
  private _clientAddress(request: IncomingMessage): string {
    if (this._trustProxy) {
      const forwarded = request.headers['x-forwarded-for'];
      const first = typeof forwarded === 'string' ? forwarded.split(',')[0]?.trim() : undefined;
      if (first) return first;
    }
    return request.socket.remoteAddress ?? 'unknown';
  }
}

/**
 * Refuse a WebSocket upgrade with an HTTP status.
 *
 * The socket is destroyed rather than closed, so the client sees the status
 * code instead of a bare close — which is the difference between "your token
 * is wrong" and "the connection dropped".
 */
function rejectUpgrade(socket: Duplex, status: number, message: string): void {
  try {
    socket.write(
      `HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
  } catch {
    // The socket may already be gone; the destroy below is what matters.
  }
  socket.destroy();
}

/**
 * Whether a value is a delay Node's timers can represent, in milliseconds.
 *
 * The bound is shared by both ways the interval is configured — the
 * environment and the code — so neither can reach Node's clamping.
 */
function isUsableInterval(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_TIMER_DELAY_MS;
}

/**
 * The keep-alive interval from the environment.
 *
 * The whole value is parsed, not a numeric prefix of it: `parseInt('1e6')`
 * is 1 and `parseInt('0.5')` is 0, and either would be a surprise. A value
 * that is not a whole number of milliseconds in range falls back to the
 * default rather than becoming a 1 ms timer.
 */
function pingIntervalFromEnv(): number {
  const raw = process.env['RELAY_PING_INTERVAL_MS'];
  if (raw === undefined || raw.trim() === '') return DEFAULT_PING_INTERVAL_MS;
  const parsed = Number(raw.trim());
  if (!isUsableInterval(parsed)) return DEFAULT_PING_INTERVAL_MS;
  return parsed;
}

/**
 * The keep-alive interval from the code.
 *
 * A bad value here is a bug in the calling code, not an operator's typo, so
 * it is refused loudly: a NaN, an Infinity or a delay Node cannot represent
 * would become a 1 ms timer and close healthy connections.
 *
 * `0` is kept — it is the explicit "no keep-alive" value.
 */
function checkPingInterval(value: number): number {
  if (!isUsableInterval(value)) {
    throw new RangeError(
      `pingIntervalMs must be a whole number of milliseconds between 0 and ${MAX_TIMER_DELAY_MS}, not ${String(value)}`,
    );
  }
  return value;
}

/** The content type for a file the loader serves. */
function contentTypeFor(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
    case '.webmanifest':
      return 'application/manifest+json; charset=utf-8';
    case '.png':
      return 'image/png';
    case '.svg':
      return 'image/svg+xml';
    case '.ico':
      return 'image/x-icon';
    default:
      return 'application/octet-stream';
  }
}
