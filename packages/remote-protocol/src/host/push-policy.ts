/**
 * When a push notification is sent, and how it is shaped.
 *
 * - **When.** A question the agent is waiting on, or — with
 *   `notifyOnFinish` — a finished run. Only while the host app's window is
 *   **not focused** and **no** phone has the page on screen: a developer who
 *   is looking at either surface needs no buzz.
 * - **What.** Short and generic: the app's name, the room's name and what
 *   happened — never the command or the question. The details are read on
 *   the page, over the encrypted channel. The payload is encrypted to the
 *   browser (RFC 8291), but a lock screen shows what it carries. **The words
 *   are the app's** ({@link PushWording}); the shape is the kit's.
 * - **How.** Declarative Web Push (`{web_push: 8030, notification}`) with
 *   `navigate` the room's page on the user's relay — shown without a service
 *   worker on iOS / iPadOS 18.4+, and by the loader's service worker
 *   elsewhere. A `Topic` per room and kind, so that a
 *   newer notice replaces one the push service has not delivered yet, and the
 *   same value as the notification's `tag`, so that the phone shows one.
 *   `Urgency: high` for a question; the `TTL` is the time the question has
 *   left, or 15 minutes.
 *
 * Pure apart from a hash: no I/O.
 */

import { createHash } from 'node:crypto';
import { isLoopbackHost } from './relay-url.js';

/** What a notification is about. */
export type PushKind = 'question' | 'finished';

/** How long a notice is kept by the push service when nothing says otherwise. */
export const PUSH_DEFAULT_TTL_SECONDS = 15 * 60;

/** The longest a notice is kept, whatever the question's deadline: a day. */
export const PUSH_MAX_TTL_SECONDS = 24 * 60 * 60;

/** The longest room name a notification carries, in characters. */
export const PUSH_MAX_ROOM_NAME_CHARS = 60;

/**
 * What a notification says, and who sends it — the host app's part.
 *
 * The kit decides when a notice goes out and how it is shaped; the words
 * belong to the app, so that a phone paired with two apps can tell their
 * notices apart.
 */
export interface PushWording {
  /** The app's name — the title, before the room's name: `<appName> · <room>`. */
  appName: string;
  /** The body of a notice about a question that waits for an answer. */
  questionBody: string;
  /** The body of a notice about a finished run. */
  finishedBody: string;
  /** The language of the words, a BCP 47 tag. Defaults to `en`. */
  lang?: string;
  /** The direction of the words. Defaults to `ltr`. */
  dir?: 'ltr' | 'rtl' | 'auto';
  /**
   * The VAPID subject used when the relay's own address cannot be: an
   * `https:` page or a `mailto:` address that speaks for the app.
   *
   * Apple's push service refuses a subject on `localhost` (`403
   * BadJwtToken`), and a relay on this computer is the only one reached over
   * plain `http`.
   */
  fallbackSubject: string;
}

/** What the decision is made from. */
export interface PushSituation {
  kind: PushKind;
  /** Whether the host app's window has the focus. */
  windowFocused: boolean;
  /** Whether any connected phone has the page on screen. */
  phoneVisible: boolean;
  /** Whether the user wants a notice when a run finishes — the app's setting. */
  notifyOnFinish: boolean;
  /** When the question runs out, epoch ms — the agent's timeout. */
  expiresAt?: number;
  /** Now, epoch ms. */
  now: number;
}

/** Whether to send, and for how long the push service keeps it. */
export type PushDecision =
  | { send: true; ttlSeconds: number; urgency: 'high' | 'normal' }
  | { send: false; reason: string };

/** Decide whether a notification goes out. */
export function decidePush(situation: PushSituation): PushDecision {
  if (situation.kind === 'finished' && !situation.notifyOnFinish) {
    return { send: false, reason: 'notifications for a finished run are off' };
  }
  if (situation.windowFocused) return { send: false, reason: 'the window has the focus' };
  if (situation.phoneVisible) return { send: false, reason: 'a phone has the page on screen' };
  if (situation.kind === 'finished') {
    return { send: true, ttlSeconds: PUSH_DEFAULT_TTL_SECONDS, urgency: 'normal' };
  }
  let ttlSeconds = PUSH_DEFAULT_TTL_SECONDS;
  if (situation.expiresAt !== undefined && Number.isFinite(situation.expiresAt)) {
    const left = Math.ceil((situation.expiresAt - situation.now) / 1000);
    // A question that has run out is not worth a buzz: the agent has
    // answered it.
    if (left <= 0) return { send: false, reason: 'the question has run out' };
    ttlSeconds = Math.min(left, PUSH_MAX_TTL_SECONDS);
  }
  return { send: true, ttlSeconds, urgency: 'high' };
}

/** The notification, as it is sent. */
export interface PushNotice {
  /** The JSON the push message carries. */
  payload: string;
  /** The `Topic` header — and the notification's `tag`. */
  topic: string;
}

/** What a notification is built from. */
export interface PushNoticeInput {
  kind: PushKind;
  /** The room — the window — it is about. */
  room: string;
  /**
   * The machine the room belongs to. With it, the link names the machine as
   * well as the room, which a page paired with several computers needs.
   */
  machine?: string;
  /** The room's display name: the window's folder. */
  roomName?: string;
  /** The relay's base URL, normalised (`normalizeRelayUrl`). */
  relayBase: string;
  /** What the notice says — the app's words. */
  wording: PushWording;
}

/** Build the notification. */
export function buildPushNotice(input: PushNoticeInput): PushNotice {
  const topic = pushTopic(input.room, input.kind);
  const name = displayRoomName(input.roomName);
  const { wording } = input;
  const notification = {
    title: name ? `${wording.appName} · ${name}` : wording.appName,
    body: input.kind === 'question' ? wording.questionBody : wording.finishedBody,
    navigate: roomPageUrl(input.relayBase, input.room, input.machine),
    tag: topic,
    lang: wording.lang ?? 'en',
    dir: wording.dir ?? 'ltr',
  };
  return { payload: JSON.stringify({ web_push: 8030, notification }), topic };
}

/**
 * The `Topic` for a room and a kind.
 *
 * A topic is at most 32 characters of base64url, and a room id may be 128:
 * the topic is a hash of the two, cut to 24 bytes — 32 characters.
 */
export function pushTopic(room: string, kind: PushKind): string {
  return createHash('sha256').update(`${kind}\n${room}`, 'utf8').digest().subarray(0, 24).toString('base64url');
}

/**
 * The page a tapped notification opens: the loader at the root of the
 * relay, with the room in the fragment — the address the loader reads, and
 * the only kind the service worker opens.
 *
 * With the machine, `#machine=<id>&room=<id>`: a page paired with several
 * computers needs to know whose room it is. A loader before version 2 reads
 * only `room` and ignores the rest, so the longer link suits every page.
 * Without it, `#room=<id>`.
 */
export function roomPageUrl(relayBase: string, room: string, machine?: string): string {
  const fragment =
    machine === undefined
      ? `room=${encodeURIComponent(room)}`
      : `machine=${encodeURIComponent(machine)}&room=${encodeURIComponent(room)}`;
  return `${new URL(relayBase).origin}/#${fragment}`;
}

/**
 * The VAPID subject: the relay's address — the contact a push service sees
 * for whoever sends.
 *
 * A relay on this computer cannot be one (Apple refuses `localhost`, and a
 * loopback address is nobody's contact): then the app's own subject is
 * ({@link PushWording.fallbackSubject}).
 */
export function vapidSubject(relayBase: string, fallbackSubject: string): string {
  try {
    const url = new URL(relayBase);
    if (url.protocol === 'https:' && !isLoopbackHost(url.hostname)) return url.origin;
  } catch {
    // An address that is not one: the fallback.
  }
  return fallbackSubject;
}

/**
 * The room's name as a notification shows it: one line, no control or
 * direction marks, at most {@link PUSH_MAX_ROOM_NAME_CHARS} characters.
 */
function displayRoomName(name: string | undefined): string {
  if (!name) return '';
  // Control characters, line breaks and the marks that change the
  // direction of text: a folder's name must not rearrange a lock screen.
  const clean = name
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chars = Array.from(clean);
  return chars.length > PUSH_MAX_ROOM_NAME_CHARS
    ? `${chars.slice(0, PUSH_MAX_ROOM_NAME_CHARS - 1).join('')}…`
    : clean;
}
