/**
 * The Durable Object's core — the part of the Cloudflare target that routes.
 *
 * The Durable Object itself (`src/cf/worker.ts`) is a thin wrapper: it owns
 * the Workers-specific plumbing and hands every decision to this class. That
 * split is what makes the target testable without a Workers runtime — the
 * tests drive this class directly with in-memory sockets.
 *
 * ## The four things this class gets right
 *
 * 1. **The machine id is the external one.** A Durable Object created with
 *    `idFromName(machine)` exposes a *generated* id in `ctx.id` — not the
 *    name it was created under. The machine id the router works with is the
 *    one from the request (`?machine=`), and the one the attachments carry,
 *    and those are the same string. Using `ctx.id` would split the state in
 *    two: admission would consult one id and persistence another, and every
 *    device would be refused.
 *
 * 2. **One adapter per raw socket.** The session keys its peers by the
 *    socket object, so the same raw socket must always be presented as the
 *    same adapter — a fresh wrapper per callback would make the peer
 *    unrecognisable and every message would be dropped.
 *
 * 3. **Restore before admitting.** An idle Durable Object is evicted from
 *    memory, and its routing table has to come back from the sockets'
 *    attachments before it can answer "may this device connect?". A device
 *    that reconnects to a woken object would otherwise be refused, because
 *    the table is empty even though the attachments still hold the machine's
 *    allowed devices.
 *
 * 4. **One machine per object.** The object is named after the machine, so
 *    a request naming a different machine is refused rather than allowed to
 *    mix two machines' state.
 *
 * See `docs/protocol.md` for the contract and `src/cf/session.ts` for how the
 * state survives a hibernation.
 */

import {
  RELAY_DEVICE_PATH,
  RELAY_HOST_PATH,
  RELAY_PAIR_PATH,
} from '@sqowe/remote-protocol/envelope';
import { deviceRefusal, pairRefusal } from '../core/router.js';
import {
  LOADER_VERSION_FILE,
  LOADER_VERSION_UNKNOWN,
  parseLoaderVersion,
  versionReport,
} from '../core/version.js';
import { MachineSession, type SessionSocket, type SessionStorage } from './session.js';

/**
 * The environment the Durable Object reads.
 *
 * The Workers-specific binding (`MACHINE_ROOM`) lives in the Worker's own
 * `Env`, so this file stays free of the Workers types and can be compiled
 * and tested outside that runtime.
 */
export interface RoomEnv {
  /** The token the host app presents as `Authorization: Bearer <token>`. */
  RELAY_TOKEN: string;
  /** Maximum connections per IP within the rate-limit window. */
  RELAY_RATE_LIMIT?: string;
  /** The length of the rate-limit window, in milliseconds. */
  RELAY_RATE_WINDOW_MS?: string;
}

/**
 * The static assets binding, as this module needs it.
 *
 * Declared structurally so this file stays free of the Workers types — the
 * Workers' own `Fetcher` satisfies it, and so does a test double.
 */
export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

/**
 * The security policy the relay sends with the phone's page: no other site
 * may show it inside a frame of its own.
 *
 * The page's own policy is a `<meta>` tag in the loader's `index.html`, and a
 * `<meta>` tag cannot say who may frame a page — only a header can. The
 * browser enforces both policies, so this one adds the framing rule and
 * loosens nothing. The Node target sends the same header
 * (`src/node/server.ts`).
 */
export const PAGE_FRAME_POLICY = "frame-ancestors 'none'";

/** The path the pairing QR code points at. */
const PAIR_PAGE_PATH = '/pair';

/**
 * Serve the phone's page from the static assets.
 *
 * The page — the loader, the manifest, the service worker and the icons — is
 * served by Cloudflare's static assets. The relay's own code does two things
 * on the way:
 *
 * - **`/pair` is the page.** The QR code points at `/pair`, and the assets
 *   hold no file of that name, so the assets are asked for `/`, where they
 *   serve `index.html`. Not for `/index.html`: the assets answer that with a
 *   redirect to `/`.
 * - **Every response forbids framing** ({@link PAGE_FRAME_POLICY}). This only
 *   reaches every file because the Worker runs before the assets
 *   (`run_worker_first = true` in `wrangler.toml.example`); without it, a
 *   file that exists is served without the Worker ever running.
 *
 * The function lives here rather than in the Worker so that it can be tested
 * without the Workers runtime.
 */
export async function serveStatic(
  request: Request,
  assets: AssetFetcher | undefined,
): Promise<Response> {
  if (!assets) {
    return forbidFraming(new Response('the ASSETS binding is missing', { status: 500 }));
  }
  const url = new URL(request.url);
  if (url.pathname === PAIR_PAGE_PATH) {
    const page = new URL(url);
    page.pathname = '/';
    return forbidFraming(await assets.fetch(new Request(page, request)));
  }
  return forbidFraming(await assets.fetch(request));
}

/**
 * The same response, with the header that forbids framing.
 *
 * A response from the assets has headers that cannot be changed, so the
 * response is copied — its status, its other headers and its body are kept.
 */
function forbidFraming(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set('Content-Security-Policy', PAGE_FRAME_POLICY);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * Say which relay this is, and which loader it serves.
 *
 * The loader's version is read from the assets — the record `npm run
 * copy:loader` writes into the loader directory is one of its files — so a
 * relay that serves a loader it cannot name says `'unknown'` rather than
 * guess. The Node target reads the same record from disk
 * (`src/node/server.ts`) and answers the same JSON.
 *
 * Like everything else the relay serves over plain HTTP, the answer forbids
 * other sites to frame it. It lives here rather than in the Worker so that it
 * can be tested without the Workers runtime.
 */
export async function serveVersion(
  request: Request,
  assets: AssetFetcher | undefined,
): Promise<Response> {
  let loader = LOADER_VERSION_UNKNOWN;
  if (assets) {
    try {
      const record = new URL(request.url);
      record.pathname = `/${LOADER_VERSION_FILE}`;
      const answer = await assets.fetch(new Request(record));
      if (answer.ok) loader = parseLoaderVersion(await answer.text());
    } catch {
      // The record could not be read — that is what `'unknown'` is for.
    }
  }
  return new Response(JSON.stringify(versionReport(loader)), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Content-Security-Policy': PAGE_FRAME_POLICY,
    },
  });
}

/**
 * The Durable Object's own context, as this class needs it.
 *
 * Narrow on purpose: the class never touches the Workers API directly, so
 * the tests can supply a fake.
 */
export interface RoomContext {
  /** Accept a WebSocket: the HTTP response and the socket itself. */
  acceptWebSocket(): { response: Response; socket: SessionSocket };
  /**
   * Accept a WebSocket only to close it at once with a code — how a phone
   * is refused, because a browser does not show a page the status of a
   * refused upgrade but does show a close code. The socket is not handed to
   * the object: nothing is ever routed on it.
   */
  refuseWebSocket(code: number, reason: string): Response;
  /**
   * The sockets this object holds.
   *
   * This is what survives a hibernation: the object is evicted from memory,
   * but the sockets it accepted are still there, each with its attachment.
   */
  getWebSockets(): SessionSocket[];
  /**
   * The Durable Object's key-value storage.
   *
   * The machine's *shared* state lives here rather than in a socket's
   * attachment: an attachment may hold at most 16 KiB, and the allow-list,
   * the pairing channels and the rooms together can be larger than that.
   */
  storage?: SessionStorage;
}

/** The Durable Object that owns one machine — the part of the Workers target. */
export class MachineRoomCore {
  /** The canonical machine id — the name the object was created under. */
  private _machine = '';
  /** The routing session, created once the machine is known. */
  private _session: MachineSession | undefined;
  /** The rate limiter: one bucket per client address. */
  private readonly _rate = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly _ctx: RoomContext,
    private readonly _env: RoomEnv,
    private readonly _onLog?: (message: string) => void,
  ) {}

  /** The machine this object owns. */
  public get machine(): string {
    return this._machine;
  }

  /** The routing session, if it exists yet. */
  public get session(): MachineSession | undefined {
    return this._session;
  }

  /**
   * Handle a WebSocket upgrade.
   *
   * The machine comes from the request; the Worker routed the upgrade here
   * *because* of it, so the two always agree. A request naming a different
   * machine than the one this object owns is refused.
   */
  public async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const machine = url.searchParams.get('machine') ?? '';

    if (!machine) {
      return new Response('machine is required', { status: 400 });
    }
    if (this._machine && this._machine !== machine) {
      return new Response('this object serves another machine', { status: 409 });
    }
    this._machine = machine;

    // Every upgrade path is rate-limited, not only the host's: the limit
    // exists to keep a stranger from opening connections in bulk, whichever
    // endpoint they aim at.
    if (!this._allowByIp(request)) {
      return new Response('rate limited', { status: 429 });
    }

    // Restore before admitting: the object may have just woken up, and the
    // table that says which devices are allowed lives in the storage and the
    // attachments.
    const session = await this._ensureSession();

    const device = url.searchParams.get('device') ?? '';
    const pairId = url.searchParams.get('pair') ?? '';

    let role: 'host' | 'device' | 'pair';
    if (url.pathname === RELAY_HOST_PATH) {
      role = 'host';
      const expected = this._env.RELAY_TOKEN ? `Bearer ${this._env.RELAY_TOKEN}` : '';
      if (!expected || request.headers.get('Authorization') !== expected) {
        return new Response('unauthorized', { status: 401 });
      }
    } else if (url.pathname === RELAY_DEVICE_PATH) {
      role = 'device';
      if (!device) return new Response('device is required', { status: 400 });
      // A phone is refused with a close code rather than an HTTP status:
      // the browser shows a page the one and not the other.
      const admission = session.deviceAdmission(device);
      if (admission !== 'ok') {
        const refusal = deviceRefusal(admission);
        return this._ctx.refuseWebSocket(refusal.code, refusal.reason);
      }
    } else if (url.pathname === RELAY_PAIR_PATH) {
      role = 'pair';
      if (!pairId) return new Response('pair is required', { status: 400 });
      const admission = session.pairAdmission(pairId);
      if (admission !== 'ok') {
        const refusal = pairRefusal(admission);
        return this._ctx.refuseWebSocket(refusal.code, refusal.reason);
      }
    } else {
      return new Response('unknown path', { status: 404 });
    }

    const { response, socket } = this._ctx.acceptWebSocket();
    await session.accept(socket, role, machine, device, pairId);
    return response;
  }

  /** A message arrived on a socket. */
  public async webSocketMessage(socket: SessionSocket, message: string | ArrayBuffer): Promise<void> {
    const session = await this._ensureSession();
    await session.handleMessage(socket, message);
  }

  /**
   * A socket closed.
   *
   * The session is restored first: the object may have just woken up, and
   * without the routing table there would be nobody to report the departure
   * to — a device that left would go unreported, and a host that left would
   * leave the other devices with stale "online" state.
   */
  public async webSocketClose(socket: SessionSocket): Promise<void> {
    await (await this._ensureSession()).close(socket);
  }

  /** A socket errored — treated as a close. */
  public async webSocketError(socket: SessionSocket): Promise<void> {
    await (await this._ensureSession()).close(socket);
  }

  /**
   * The rate limiter.
   *
   * The bucket is per client address, and expired entries are dropped rather
   * than kept for ever. The counter lives in the object, so it does not
   * survive a hibernation — an object that is woken by a flood is a flood
   * that the Durable Object's own request limits already cover.
   */
  private _allowByIp(request: Request): boolean {
    const limit = Number.parseInt(this._env.RELAY_RATE_LIMIT ?? '20', 10);
    if (!Number.isFinite(limit) || limit <= 0) return true;
    const window = Number.parseInt(this._env.RELAY_RATE_WINDOW_MS ?? '60000', 10);
    const now = Date.now();
    const ip = request.headers.get('CF-Connecting-IP') ?? 'unknown';

    if (this._rate.size > 256) {
      for (const [key, entry] of this._rate) {
        if (now > entry.resetAt) this._rate.delete(key);
      }
    }

    const entry = this._rate.get(ip);
    if (!entry || now > entry.resetAt) {
      this._rate.set(ip, { count: 1, resetAt: now + window });
      return true;
    }
    entry.count += 1;
    return entry.count <= limit;
  }

  /**
   * The routing session, created and restored if it is not there yet.
   *
   * The restore is what makes a woken object usable: the routing table comes
   * back from the sockets' attachments, so a device that reconnects to a
   * hibernated object is admitted on the strength of the host's announcement
   * rather than an empty table.
   */
  private async _ensureSession(): Promise<MachineSession> {
    if (this._session) return this._session;
    if (!this._machine) {
      // The object woke without a request: the machine id comes from the
      // sockets' attachments, which carry the canonical id. The Durable
      // Object's own id is *not* it — that one is generated.
      this._machine = MachineSession.machineFromAttachments(this._ctx.getWebSockets()) ?? '';
    }
    const session = new MachineSession(this._machine, this._onLog, this._ctx.storage);
    this._session = session;
    await session.restore(this._ctx.getWebSockets());
    return session;
  }

}
