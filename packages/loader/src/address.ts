/**
 * The page's address — what the fragment says the page is to show.
 *
 * The loader reads the fragment once, when it starts, and moves by starting
 * the page again at another one (`LoaderLocation.restart`):
 *
 * - `#machine=<id>` — that computer's UI, on the room it opens by itself;
 * - `#machine=<id>&room=<id>` — that computer's UI, on that room (what a
 *   notification leads to);
 * - `#machine=<id>&rooms` — that computer's UI, on its list of rooms;
 * - `#machines` — the loader's own list of the computers;
 * - nothing — the only computer, or the list when there are several.
 *
 * A loader before version 2 knew one computer, and wrote `#room=<id>` and
 * `#rooms` alone; they still mean the same while the phone has one pairing.
 * A pairing link (`/pair#m=…&s=…`) is read elsewhere (`parsePairingLink`).
 */

/** What an address asks for. */
export interface PageAddress {
  machine?: string;
  room?: string;
  /** The computer's list of rooms, not one of them. */
  rooms: boolean;
  /** The loader's list of the computers. */
  machines: boolean;
}

/** Where the page starts again. */
export type PageTarget =
  | { machine: string; room?: string }
  | { machine: string; rooms: true }
  | { machines: true }
  /** The start: the only computer, or the list. */
  | undefined;

/** Read an address — the fragment, with or without its `#`. */
export function readAddress(hash: string): PageAddress {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const machine = params.get('machine');
  const room = params.get('room');
  return {
    ...(machine ? { machine } : {}),
    ...(room ? { room } : {}),
    rooms: params.has('rooms'),
    machines: params.has('machines'),
  };
}

/** The fragment of a target, with its `#` — empty for the start. */
export function addressOf(target: PageTarget): string {
  if (target === undefined) return '';
  if ('machines' in target) return '#machines';
  const machine = `machine=${encodeURIComponent(target.machine)}`;
  if ('rooms' in target) return `#${machine}&rooms`;
  return target.room === undefined
    ? `#${machine}`
    : `#${machine}&room=${encodeURIComponent(target.room)}`;
}
