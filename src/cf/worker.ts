/**
 * The Cloudflare Workers target — a relay with no server to run.
 *
 * A Worker plus one Durable Object per machine. The Worker terminates TLS
 * and routes each upgrade to the Durable Object that owns the machine; the
 * Durable Object holds the routing table and forwards the frames.
 *
 * ## Why a Durable Object
 *
 * The host and the phones have to meet in the same place: a frame sent by
 * the host has to reach a specific phone, and a frame sent by that phone has
 * to reach the host. On the Node target that place is the process. Here it
 * is the Durable Object — one per machine, so a machine's routing table
 * lives in exactly one place.
 *
 * ## Hibernation
 *
 * A Durable Object that is idle is *hibernated*: it is evicted from memory
 * and its state has to come back when it wakes. The WebSocket Hibernation
 * API is what makes that free — an idle connection costs nothing, which
 * matters on the free plan, where a Durable Object accrues "active time"
 * only while it is doing something.
 *
 * So the routing table is not kept in the Durable Object's memory across a
 * hibernation. The machine's shared state (the allowed devices, the pairing
 * channels and their owners) lives in the Durable Object's storage, and what
 * is about one socket (its role, its ids, the rooms a window opened) lives in
 * that socket's attachment — see `src/cf/session.ts`.
 *
 * ## The upgrade
 *
 * A WebSocket upgrade in the Workers runtime is a `WebSocketPair`: the
 * client half becomes the response's body, and the server half is handed to
 * `ctx.acceptWebSocket()`, which is what lets the object be hibernated while
 * the socket stays open. The Durable Object's `acceptWebSocket()` returns
 * **nothing** — the pair is created by the caller.
 *
 * ## The split
 *
 * The Durable Object here is a thin wrapper: it owns the Workers plumbing and
 * hands every decision to {@link MachineRoomCore}, which is plain TypeScript
 * and is exercised by the tests without a Workers runtime.
 *
 * ## The keep-alive comes from the platform
 *
 * The Node target has to ping its connections by hand and close the ones
 * that do not answer. This target does not: the Workers runtime answers
 * protocol pings itself, and does not even wake the hibernated object for
 * them (Cloudflare's "Automatic ping/pong handling" — see the Durable
 * Objects WebSocket best practices). So the keep-alive here is free, and an
 * application-level one would only cost a Durable Object request per ping
 * against a metered free plan.
 *
 * ## The host's machine id
 *
 * The host knows its machine id before it connects — the host app keeps it
 * in a file under its global storage — so it sends it as `?machine=<id>` on
 * the host path.
 * Here it is what routes the upgrade to the right Durable Object; the Node
 * target does not need it for routing (one process holds every machine), but
 * binds the host to that machine at the upgrade, as this target does.
 *
 * See `docs/self-hosting.md`.
 */

import { DurableObject } from 'cloudflare:workers';
import {
  MachineRoomCore,
  serveStatic,
  serveVersion,
  type RoomContext,
  type RoomEnv,
} from './room.js';
import { RELAY_VERSION_PATH } from '../core/version.js';
import type { SessionSocket } from './session.js';

/**
 * The environment the Worker and the Durable Object run in.
 *
 * `MACHINE_ROOM` is the Durable Object namespace the Worker dispatches to.
 * It comes from the environment binding — *not* from the Worker's execution
 * context, which is what `fetch` receives as its third argument.
 *
 * `ASSETS` serves the phone's page: the loader, the manifest, the service
 * worker and the icons.
 */
export interface Env extends RoomEnv {
  MACHINE_ROOM?: DurableObjectNamespace;
  ASSETS?: Fetcher;
}

/**
 * The Durable Object that owns one machine.
 *
 * Its name is the machine id, so the Worker can route an upgrade to it with
 * `idFromName(machine)`.
 */
export class MachineRoom extends DurableObject<Env> {
  private readonly _core: MachineRoomCore;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const context: RoomContext = {
      acceptWebSocket: () => {
        // The upgrade is a WebSocketPair: the client half is the response's
        // body, the server half is what the object takes over.
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        this.ctx.acceptWebSocket(server);
        return {
          response: new Response(null, { status: 101, webSocket: client }),
          // The Workers WebSocket already satisfies the session's socket
          // interface — including the hibernation attachment methods — so it
          // is used directly. Wrapping it would give the session a different
          // object on every callback, and the peers would not be found.
          socket: server as unknown as SessionSocket,
        };
      },
      refuseWebSocket: (code, reason) => {
        // A phone is refused after the handshake, with a close code, because
        // a browser does not show a page the status of a refused upgrade.
        // The server half is accepted on its own — not handed to the object,
        // since nothing is ever routed on it — and closed at once; the client
        // half is the response's body.
        const pair = new WebSocketPair();
        const client = pair[0];
        const server = pair[1];
        server.accept();
        server.close(code, reason);
        return new Response(null, { status: 101, webSocket: client });
      },
      getWebSockets: () => this.ctx.getWebSockets() as unknown as SessionSocket[],
      // The machine's shared state goes to the Durable Object's storage —
      // it is the machine's state, and it does not fit in a socket's
      // attachment.
      storage: {
        get: async <T>(key: string): Promise<T | undefined> =>
          (await this.ctx.storage.get<T>(key)) ?? undefined,
        put: async <T>(key: string, value: T): Promise<void> => {
          await this.ctx.storage.put(key, value);
        },
        delete: async (key: string): Promise<void> => {
          await this.ctx.storage.delete(key);
        },
      },
    };
    this._core = new MachineRoomCore(context, env, (message) =>
      console.log(`[relay ${ctx.id.toString()}] ${message}`),
    );
  }

  /** Handle a WebSocket upgrade for this machine. */
  public async fetch(request: Request): Promise<Response> {
    return this._core.fetch(request);
  }

  /** A message arrived on a socket — the object may have just woken up. */
  public async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    await this._core.webSocketMessage(ws as unknown as SessionSocket, message);
  }

  /** A socket closed. */
  public async webSocketClose(ws: WebSocket): Promise<void> {
    await this._core.webSocketClose(ws as unknown as SessionSocket);
  }

  /** A socket errored. */
  public async webSocketError(ws: WebSocket): Promise<void> {
    await this._core.webSocketError(ws as unknown as SessionSocket);
  }
}

/**
 * The Worker.
 *
 * It does four things: it serves the loader's static files, it says which
 * relay this is, it checks that an upgrade is really an upgrade, and it
 * routes each upgrade to the Durable Object that owns the machine.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/ws/v1/')) {
      // Only a real WebSocket upgrade belongs here; anything else would
      // wake a Durable Object for nothing.
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('expected a WebSocket upgrade', { status: 426 });
      }
      const machine = url.searchParams.get('machine');
      if (!machine || machine.length > 128) {
        return new Response('machine is required', { status: 400 });
      }
      // The Durable Object namespace comes from the environment binding, not
      // from the Worker's execution context: `ctx` is an ExecutionContext.
      const namespace = env.MACHINE_ROOM;
      if (!namespace) {
        return new Response('the MACHINE_ROOM binding is missing', { status: 500 });
      }
      const id = namespace.idFromName(machine);
      const stub = namespace.get(id);
      return stub.fetch(request);
    }

    // Which relay this is, and which loader it serves. Answered here, before
    // the assets: the Worker runs ahead of them (`run_worker_first = true`),
    // and the path is matched exactly, so the loader's own record stays at
    // `/VERSION`.
    if (url.pathname === RELAY_VERSION_PATH) {
      return serveVersion(request, env.ASSETS);
    }

    // The phone's page, the manifest, the service worker and the icons — with
    // `/pair` mapped to the page, and the header that forbids framing.
    return serveStatic(request, env.ASSETS);
  },
};
