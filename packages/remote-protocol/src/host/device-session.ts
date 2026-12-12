/**
 * The host's side of a session with one paired phone.
 *
 * A paired phone holds a **device key**; the relay knows only its device id.
 * The two of them make an encrypted session over the relay, and this module
 * is the host's half of it (design doc §5.3):
 *
 * 1. **phone → host**, in the clear inside the envelope: `{v, device, nD}` —
 *    the protocol version, the device id and the phone's 16-byte nonce.
 * 2. **host → phone**, still in the clear: `{nH, proof}` — the host's nonce,
 *    and a *proof*: a fixed string sealed under the session key. The phone
 *    can only read it if it holds the device key, which is how it knows it
 *    reached the real host and not a stranger who guessed the relay's
 *    address.
 * 3. Both sides derive the session key:
 *    `k = HKDF-SHA-256(deviceKey, salt = nD‖nH, info = "wingman-session-v1"‖room)`
 *    — a **fresh key per connection**.
 * 4. Everything after that is sealed and counter-ordered.
 *
 * The phone authenticates itself by implication: its first encrypted frame
 * is `hello`, and the host can only open it if it derived the same key —
 * which needs the device key. A phone without the key produces a frame that
 * does not open, and the host simply never answers.
 *
 * ## What the session does not decide
 *
 * The policy — which messages a phone may see, what it may send, what a
 * catch-up contains — belongs to the host app (Wingman's ViewHub, say), which
 * owns this session. This module owns the crypto and the framing, and
 * reports what arrived.
 *
 * ## Question cards
 *
 * One thing the session does know about the app's messages: a **question
 * card** — a question the agent waits on — may be shown before the phone has
 * greeted the host, and waits for the greeting's answer; its **withdrawal**
 * takes it away again. Which messages are cards is the app's to say
 * ({@link QuestionCardClassifier}); an app that says nothing has no cards, and
 * every host message before the greeting is refused like the room.
 *
 * ## The waiting questions
 *
 * The session also tells the phone **how many** questions wait in the room
 * (`waiting`), so that the loader can show a badge for a computer whose UI
 * is not the one on screen. The number is the app's to say
 * ({@link DeviceSessionOptions.waitingQuestions}); the session decides when
 * it goes: right after the greeting's answer, then whenever the app says it
 * changed ({@link DeviceSession.questionsChanged}) — and only to a loader
 * that reads it ({@link REMOTE_LOADER_WAITING_VERSION}).
 *
 * See `docs/design/remote-control.md` §5.3 and §6.2.
 *
 * ## The closing notice
 *
 * A session the host closes is told to the phone (`sessionClosed`), when it
 * still can be: the phone's connection to the relay stays, so without it the
 * phone's next frame would reach a host that has forgotten the key and be
 * dropped without an answer. It goes only to a loader that reads it
 * ({@link REMOTE_LOADER_CLOSED_VERSION}).
 */

import {
  DIRECTION_DEVICE_TO_HOST,
  DIRECTION_HOST_TO_DEVICE,
  REMOTE_PROTOCOL_VERSION,
  base64Decode,
  base64Encode,
  frameAad,
  fromUtf8,
  openFrame,
  sealFrame,
  utf8,
  type RemoteCrypto,
  type RemoteCryptoKey,
} from '../remote-crypto.js';
import {
  buildHandshakeChallenge,
  createHandshakeNonce,
  decodeNonce,
  deriveHandshakeSessionKey,
  isOpenHandshakeFrame,
} from '../remote-handshake.js';
import {
  REMOTE_MAX_WAITING_QUESTIONS,
  parseRemoteHandshakeMessage,
  parseRemoteInnerMessage,
  type RemoteInnerMessage,
} from '../remote-messages.js';
import { messageToPlaintexts } from '../remote-parts.js';
import { sizeOfJson } from '../json-size.js';

/** The UI bundle of the installed app — what the phone page runs. */
export interface RemoteUiBundle {
  /** The version of the app the bundle belongs to. */
  version: string;
  /** SHA-256 of the bundle's bytes, hex. */
  hash: string;
  /** The size of the bundle's bytes, uncompressed. */
  bytes: number;
  /** The bundle, gzip-compressed and base64-encoded. */
  data: string;
}

/** Where the host gets the phone page's UI from. */
export interface RemoteUiProvider {
  /** The bundle of the installed app, or none when there is none. */
  getBundle(): Promise<RemoteUiBundle | undefined>;
}

/** What the session reports. */
export interface DeviceSessionEvents {
  /** An inner message arrived from the phone. */
  onMessage?: (message: RemoteInnerMessage) => void | Promise<void>;
  /** The phone asked for the catch-up of the room. */
  onCatchup?: () => void | Promise<void>;
  /**
   * The phone started a **new** handshake — it is a new connection.
   *
   * Everything the old connection had is gone: the greeting, the room, the
   * events the phone had been sent. The hub resets its own state of the
   * phone when this comes.
   */
  onHandshake?: () => void;
  /** The phone's page went on or off screen. */
  onVisibility?: (visible: boolean) => void;
  /**
   * The phone subscribed to push notifications, with the VAPID public key it
   * subscribed with.
   */
  onPushSubscribe?: (subscription: unknown, vapidPublicKey: string, ref?: number) => void;
  /** The phone unsubscribed from push notifications — from one endpoint, or from all. */
  onPushUnsubscribe?: (endpoint: string | undefined, ref?: number) => void;
  /** The phone asked how push stands for it. */
  onPushQuery?: (ref?: number) => void;
  /** The session ended — the phone went away, or the host closed it. */
  onClosed?: (reason: string) => void;
}

/** What a host message is, as far as question cards go. */
export interface QuestionCardKind {
  /** A card asks a question; a withdrawal takes a card away. */
  kind: 'card' | 'withdrawal';
  /**
   * The id of the question — what ties a withdrawal to its card.
   *
   * Only a non-empty string is an id. A card without one still waits for the
   * greeting, but no withdrawal can reach it; a withdrawal without one is
   * refused.
   */
  id: unknown;
}

/**
 * Which of the app's host messages are question cards — the app's to say.
 *
 * Handed the payload of a `hostMessage` (its `message`), it answers what
 * that payload is, or `undefined` when it is neither a card nor a
 * withdrawal.
 */
export type QuestionCardClassifier = (payload: unknown) => QuestionCardKind | undefined;

/** How a device session is set up. */
export interface DeviceSessionOptions {
  /** The platform's WebCrypto. */
  crypto: RemoteCrypto;
  /** The device id — how the relay knows this phone. */
  deviceId: string;
  /** The device's key, as raw bytes. */
  deviceKey: Uint8Array;
  /** The room this window opened. */
  room: string;
  /**
   * The room's display name — the name of the window's active folder.
   *
   * A function when the name can change while the room lives on: it is read
   * at every greeting (§5.4).
   */
  roomName?: string | (() => string | undefined);
  /** The version of the host app that owns this session. */
  version: string;
  /**
   * The host app's name, as the phone's notices name it — "Sqowe Wingman",
   * say: "Update Sqowe Wingman on the computer." Defaults to "the app".
   */
  appName?: string;
  /** Which host messages are question cards (see {@link QuestionCardClassifier}). */
  questionCards?: QuestionCardClassifier;
  /**
   * How many of the app's questions wait for an answer in this room — the
   * app's to say. Read right after the greeting's answer, and whenever the
   * app calls {@link DeviceSession.questionsChanged}. Without it the phone
   * is never told.
   */
  waitingQuestions?: () => number;
  /** Send a sealed frame to the relay, for this device. */
  send: (ct: string) => boolean;
  /** The phone page's UI. */
  ui?: RemoteUiProvider;
  events?: DeviceSessionEvents;
  /** Where the session's own lines go — the app's log. */
  log?: (line: string) => void;
}

/** How the phone's notices name the app when it has not given its name. */
const DEFAULT_APP_NAME = 'the app';

/**
 * The loader version the host needs.
 *
 * The loader is the small page the relay serves; the phone page's UI is
 * delivered by the host app, but the loader itself can be older than the
 * app expects — a self-hosted relay is updated whenever its owner gets
 * to it. A loader older than this is told to update its relay.
 *
 * The version is the loader's own number: the relay writes it into the
 * loader's `VERSION` record, and the loader reports it in its `hello`.
 */
export const REMOTE_LOADER_MIN_VERSION = 1;

/**
 * The first loader version that reads `waiting`.
 *
 * An older loader hands an inner message it does not know to the UI, so it
 * is not sent one.
 */
export const REMOTE_LOADER_WAITING_VERSION = 2;

/**
 * The first loader version that reads `sessionClosed`.
 *
 * An older loader hands an inner message it does not know to the UI, so it
 * is not sent one — and keeps waiting, as it does today, until its own
 * connection to the relay drops.
 */
export const REMOTE_LOADER_CLOSED_VERSION = 3;

/**
 * The most question cards that may wait for a greeting.
 *
 * A phone that has shaken hands but has not greeted the host yet may be
 * shown the questions that are open (§6.3) — but the waiting room is
 * bounded: a phone that never greets must not make the host's memory grow
 * without end.
 */
export const REMOTE_MAX_DEFERRED_CARDS = 32;

/** The most bytes the cards that wait may take. */
export const REMOTE_MAX_DEFERRED_BYTES = 256 * 1024;

/**
 * The most withdrawals a phone that has not greeted may have waiting.
 *
 * A withdrawn card's id is remembered so that the card is not shown later;
 * the list is bounded, and a phone that would outgrow it has its connection
 * closed rather than an id forgotten (§7.3).
 */
export const REMOTE_MAX_WITHDRAWN_CARDS = 256;

/**
 * The size of a message in the JSON that carries it, in bytes.
 *
 * The waiting room is bounded by size as well as by count: a card with a
 * long question is not a small card.
 */
function messageSizeOf(message: RemoteInnerMessage): number {
  return sizeOfJson(message);
}

/**
 * One phone's encrypted session with this window.
 *
 * One instance per device. The ViewHub owns them and hands the frames over
 * as they arrive.
 */
export class DeviceSession {
  private readonly _options: DeviceSessionOptions;
  /** The session key, once the handshake has happened. */
  private _key?: RemoteCryptoKey;
  /** The counter of the frames the host sends. */
  private _sendCounter = 0;
  /** The counter of the frames the host expects. */
  private _receiveCounter = 0;
  /** The counter that names the runs of parts. */
  private _partCounter = 0;
  /** Whether the phone has said `hello` — it has not until it has. */
  private _greeted = false;
  /**
   * The question cards that arrived before the greeting was answered.
   *
   * A card is a question the phone may be shown before it has opened the
   * room (§6.3) — but it must not take the **first** frame of the session:
   * the answer to the greeting has to be that frame. So the cards wait
   * here, and go out right after the answer.
   */
  private readonly _deferredCards: Array<{ message: RemoteInnerMessage; bytes: number }> = [];
  /** The size of the cards that wait, in bytes. */
  private _deferredBytes = 0;
  /**
   * The cards that were withdrawn before the greeting was answered.
   *
   * A withdrawal that arrives before the greeting has nothing to withdraw
   * on the phone — the card was never shown. But the card must not be
   * shown afterwards either: the question has been answered somewhere else
   * (§7.3). The ids are kept, so that a card that arrives later is not
   * shown.
   */
  private readonly _withdrawnCards = new Set<string>();
  /**
   * The conversation's epoch.
   *
   * The session may be **replaced** while a connection lives on: the
   * conversation it belongs to is gone, and the cards that were asked in
   * it must not be shown in the new one (§7.4). The epoch is how a send
   * that is still queued knows that it belongs to the conversation that
   * is gone.
   */
  private _conversation = 0;
  /**
   * Whether the greeting has been answered.
   *
   * Until it has, the room may not be sent to the phone: the answer to
   * the greeting has to be the **first** frame of the session, or the phone
   * would meet the conversation before it has been told what it is looking
   * at (§6.3).
   */
  private _answered = false;
  /** Whether the phone's page is on screen. */
  private _visible = false;
  /** The loader version the phone's greeting reported, on this connection. */
  private _loaderVersion: string | undefined;
  /**
   * The waiting count the phone has: the number of the latest send that
   * went, on this connection and in this conversation.
   */
  private _waitingSent: number | undefined;
  /** The ticket of that send — a later send's result outranks it. */
  private _waitingSentTicket = 0;
  /** The latest count still on its way, and the outcome its callers share. */
  private _waitingPending: { questions: number; ticket: number; done: Promise<boolean> } | undefined;
  /** The tickets of the count's sends, in the order they were queued. */
  private _waitingTickets = 0;
  /**
   * Moves on with every new connection and every new conversation: the
   * result of a send queued before it belongs to what is gone.
   */
  private _waitingEpoch = 0;
  /** Whether the session is still this window's. */
  private _open = true;
  /**
   * The connection's generation.
   *
   * A phone that starts a new handshake is a **new connection**: the key,
   * the counters, the greeting and everything that was queued for the old
   * one are gone. The generation is how a message that was queued for the
   * old connection knows that it must not go out under the new one.
   */
  private _generation = 0;
  /**
   * The sends, one after another.
   *
   * The frame counter must grow by exactly one, and the frames must leave
   * in that order: two sends that overlap would reserve their counters in
   * order but seal them in whatever order the crypto finished — and the
   * phone would refuse the frame that arrived second.
   */
  private _sendQueue: Promise<unknown> = Promise.resolve();
  /**
   * The frames that arrived, one after another.
   *
   * The counter of the frames the host expects moves in step with them: two
   * frames that are opened at the same time would both be opened under the
   * same counter, and the second would never open. So the session itself
   * handles one frame at a time, in the order the relay delivered them —
   * whatever its caller does.
   */
  private _receiveQueue: Promise<unknown> = Promise.resolve();

  constructor(options: DeviceSessionOptions) {
    this._options = options;
  }

  /** The device this session is with. */
  public get deviceId(): string {
    return this._options.deviceId;
  }

  /** Whether the handshake has happened and the session can carry frames. */
  public get established(): boolean {
    return this._key !== undefined;
  }

  /** Whether the phone has greeted the host and asked for the room. */
  public get greeted(): boolean {
    return this._greeted;
  }

  /** Whether the phone's page is on screen right now. */
  public get visible(): boolean {
    return this._visible;
  }

  /**
   * A frame arrived from the relay for this device.
   *
   * The first two frames of a connection travel in the clear; everything
   * after them is sealed. The first byte tells them apart.
   */
  public onFrame(ct: string): Promise<void> {
    const run = this._receiveQueue.then(
      () => this._onFrameNow(ct),
      () => this._onFrameNow(ct),
    );
    // The queue survives a failure: a frame that could not be handled must
    // not stop the ones after it.
    this._receiveQueue = run.catch(() => undefined);
    return run;
  }

  /** Handle one frame — the queue's turn has come. */
  private async _onFrameNow(ct: string): Promise<void> {
    if (!this._open) return;
    let bytes: Uint8Array;
    try {
      bytes = base64Decode(ct);
    } catch {
      this._log('the phone sent something unreadable');
      return;
    }

    if (isOpenHandshakeFrame(bytes)) {
      await this._onOpenHandshake(bytes);
      return;
    }
    await this._onSealedFrame(bytes);
  }

  /**
   * Send an inner message to the phone.
   *
   * A message larger than a frame travels in parts — the same mechanism the
   * transcript uses, and the one the UI bundle uses.
   *
   * Returns whether the message **left**: a frame that could not be sealed or
   * sent did not reach the phone, and the caller must not claim that it did.
   */
  public send(message: RemoteInnerMessage): Promise<boolean> {
    // The generation is taken **now**: a message that was queued for the
    // old connection must not go out under the new one.
    const generation = this._generation;
    // The conversation is taken with it: a card that was asked in the
    // conversation that has been replaced must not be shown in the new
    // one (§7.4).
    const conversation = this._conversation;
    // The sends are serialised: the counter is reserved inside the queue,
    // so two messages that overlap cannot seal under the same counter and
    // cannot leave in the wrong order.
    const run = this._sendQueue.then(
      () => this._sendNow(message, generation, conversation),
      () => this._sendNow(message, generation, conversation),
    );
    // The queue survives a failure, and the caller never sees a rejection:
    // a message that could not be sent is a message that did not go.
    this._sendQueue = run.catch(() => false);
    return run.catch(() => false);
  }

  /**
   * The number of the app's questions waiting in this room may have changed:
   * the phone is told, when its loader reads it and the number is new.
   *
   * Nothing goes before the greeting's answer — that answer is the first
   * frame of a session (§6.3) — and the answer is followed by the number on
   * its own. Resolves whether the phone has been sent the current number.
   */
  public questionsChanged(): Promise<boolean> {
    return this._sendWaiting();
  }

  /**
   * Send the waiting count, if it may go and it is new.
   *
   * A number already on its way is not queued twice: the caller shares the
   * outcome of that send. A number the phone has is not sent again. Each
   * send has a ticket, so that its result can only ever record what is
   * newer than what is recorded; and the results of sends queued before a
   * new connection or a new conversation change nothing.
   */
  private _sendWaiting(): Promise<boolean> {
    const read = this._options.waitingQuestions;
    if (!read || !this._open || !this._answered) return Promise.resolve(false);
    if (!loaderVersionIsAtLeast(this._loaderVersion ?? '', REMOTE_LOADER_WAITING_VERSION)) {
      return Promise.resolve(false);
    }
    let questions: number;
    try {
      questions = waitingCount(read());
    } catch (err) {
      this._log(`the number of waiting questions could not be read: ${String(err)}`);
      return Promise.resolve(false);
    }
    const pending = this._waitingPending;
    if (pending) {
      if (pending.questions === questions) return pending.done;
    } else if (questions === this._waitingSent) {
      return Promise.resolve(true);
    }
    const epoch = this._waitingEpoch;
    const ticket = ++this._waitingTickets;
    const done = this.send({ t: 'waiting', questions }).then((sent) => {
      if (epoch !== this._waitingEpoch) return sent;
      if (sent && ticket > this._waitingSentTicket) {
        this._waitingSent = questions;
        this._waitingSentTicket = ticket;
      }
      if (this._waitingPending?.ticket === ticket) this._waitingPending = undefined;
      return sent;
    });
    this._waitingPending = { questions, ticket, done };
    return done;
  }

  /** What the phone was sent of the count belongs to what is gone. */
  private _forgetWaiting(): void {
    this._waitingEpoch += 1;
    this._waitingSent = undefined;
    this._waitingPending = undefined;
  }

  /** Seal and send one message. */
  private async _sendNow(
    message: RemoteInnerMessage,
    generation: number,
    conversation: number,
  ): Promise<boolean> {
    if (!this._open) return false;
    if (generation !== this._generation) {
      // The connection was replaced while this message waited: it belonged
      // to the old one and must not go out under the new key.
      this._log('the connection was replaced — the message was not sent');
      return false;
    }
    if (conversation !== this._conversation) {
      // The conversation was replaced while this message waited: a card
      // that was asked in the old one must not be shown in the new one
      // (§7.4).
      this._log('the conversation was replaced — the message was not sent');
      return false;
    }
    if (!this._key) {
      // Nothing can be sealed before the handshake: the phone has no key
      // yet, and a frame sealed under no key is a frame nobody can read.
      this._log('the phone has not said hello yet — the message was not sent');
      return false;
    }
    // The key is taken **now**: a handshake that happens while the message
    // is being sealed replaces it, and the frame must not be sealed under
    // the new key with the old counter.
    const key = this._key;
    if (!this._answered) {
      if (message.t === 'hostMessage' && this._isQuestionCard(message)) {
        // A card that was withdrawn before the greeting was answered must
        // not be shown now: the question has been answered somewhere else
        // (§7.3).
        const id = this._cardIdOf(message);
        if (id !== undefined && this._withdrawnCards.has(id)) {
          this._log('a question card was withdrawn before it was shown');
          return true;
        }
        // The card waits for the greeting's answer, and goes out right
        // after it. The waiting room is **bounded**: a phone that has not
        // greeted the host must not make the host's memory grow without
        // end — and a card that does not fit is a card the phone must not
        // see: the connection is closed instead (§6.3).
        if (!this._deferCard(message)) {
          this._log('too many question cards are waiting — the session is closed');
          this.close('too many question cards are waiting');
          return false;
        }
        return true;
      }
      if (message.t === 'hostMessage' && this._isWithdrawal(message)) {
        // A withdrawal of a card that was never shown: the card is taken
        // out of the waiting room, and it is remembered so that a card
        // that arrives later is not shown either (§7.3).
        const id = this._withdrawalIdOf(message);
        if (id === undefined) return false;
        // The remembered ids are bounded as well — and forgetting one would
        // let its card be shown after all. So a phone that has more
        // withdrawals waiting than the room holds is not kept waiting: the
        // connection is closed, and the phone that greets the host again is
        // given the questions that are open **then** (§6.3).
        if (!this._withdrawnCards.has(id) && this._withdrawnCards.size >= REMOTE_MAX_WITHDRAWN_CARDS) {
          this._log('too many question cards were withdrawn before the greeting — the session is closed');
          this.close('too many question cards were withdrawn');
          return false;
        }
        this._withdrawnCards.add(id);
        // Every waiting copy of the card goes, not only the first.
        this._removeDeferredCards(id);
        return true;
      }
      if (message.t === 'hostBatch' || message.t === 'hostMessage') {
        // The room may not be sent before the greeting has been answered:
        // the answer has to be the first frame of the session.
        this._log('the phone has not been greeted — the room was not sent');
        return false;
      }
    }
    const id = `p${++this._partCounter}`;
    let plaintexts: Uint8Array[];
    try {
      plaintexts = messageToPlaintexts(message, id);
    } catch (err) {
      this._log(`the message could not be cut into parts: ${String(err)}`);
      return false;
    }
    for (const plaintext of plaintexts) {
      if (!await this._sendPlaintext(plaintext, generation, conversation, key)) return false;
    }
    return true;
  }

  /**
   * Close the session — the phone is told when it can be, and the host
   * forgets the key.
   *
   * The phone's connection to the relay stays, so nothing else tells it that
   * the session is over: its next frame would reach a host that has forgotten
   * the key and be dropped without an answer. The notice goes only to a
   * loader that reads it ({@link REMOTE_LOADER_CLOSED_VERSION}) and only when
   * the session can still seal and send — a session that never greeted has no
   * loader version to compare, and a session whose frame could not be sealed
   * has nothing to seal with.
   */
  public close(reason: string): void {
    if (!this._open) return;
    this._open = false;
    const key = this._key;
    this._key = undefined;
    // The cards that were waiting for the greeting go with the session:
    // they belong to a connection that is over.
    this._clearDeferredCards();
    this._withdrawnCards.clear();
    // The session is closed **first**, so that nothing else can leave after
    // the notice: a send that is under way finds the session closed and does
    // not go out. The notice itself is sealed and sent on its own, not behind
    // the send queue — a queue that is long, or stalled, must not hold it
    // back.
    if (key && loaderVersionIsAtLeast(this._loaderVersion ?? '', REMOTE_LOADER_CLOSED_VERSION)) {
      // A notice that cannot be made is not an error of the app: the reason
      // is in the log, and the promise must not become an unhandled rejection.
      void this._tellClosed(key).catch(() => undefined);
    }
    this._options.events?.onClosed?.(reason);
  }

  /**
   * Tell the phone that the session is over — the last frame of the session.
   *
   * It takes the next counter, so it can never share one with a frame that is
   * still being sealed. When a frame was reserved and did not leave, the
   * counter is ahead of what the phone expects: the notice does not open, and
   * the phone starts the session again by the rule it already has — a frame
   * that does not open ends the session. The same holds when the notice
   * arrives between the parts of a message the phone is joining.
   */
  private async _tellClosed(key: RemoteCryptoKey): Promise<void> {
    const notice: RemoteInnerMessage = { t: 'sessionClosed' };
    const counter = this._sendCounter;
    this._sendCounter += 1;
    let sealed: Uint8Array;
    try {
      sealed = await sealFrame(
        this._options.crypto,
        key,
        counter,
        DIRECTION_HOST_TO_DEVICE,
        frameAad(this._options.room, this._options.deviceId),
        utf8(JSON.stringify(notice)),
      );
    } catch (err) {
      this._log(`the closing notice could not be sealed: ${String(err)}`);
      return;
    }
    try {
      if (!this._options.send(base64Encode(sealed))) {
        this._log('the closing notice could not be sent — the relay connection is down');
      }
    } catch (err) {
      this._log(`the closing notice could not be sent: ${String(err)}`);
    }
  }

  /**
   * The session was replaced — the cards that waited for a greeting go.
   *
   * A card belongs to the conversation it was asked in. When the session
   * is replaced, the cards that were waiting for the greeting must not be
   * shown to a phone that greets the host afterwards (§7.4).
   */
  public reset(): void {
    // The conversation is replaced: the cards that waited for the
    // greeting go, and the sends that are still queued for it do not go
    // out (§7.4).
    this._conversation += 1;
    this._clearDeferredCards();
    this._withdrawnCards.clear();
    // A count queued for the old conversation does not go, and the phone may
    // be showing one that belongs to it: the phone is sent the count as it
    // is now, without waiting for the app to say it changed.
    this._forgetWaiting();
    void this._sendWaiting();
  }

  // ─── Internals ─────────────────────────────────────────────────────────────

  /**
   * The phone's opening message, in the clear.
   *
   * A phone that reconnects runs the handshake again — with fresh nonces,
   * so with a fresh key. The old key is dropped, because its frames can no
   * longer arrive: the counters would not line up.
   */
  private async _onOpenHandshake(bytes: Uint8Array): Promise<void> {
    // The generation is taken now: a handshake that replaces the
    // connection while this one is under way makes it stale.
    const generation = this._generation;
    let parsed: unknown;
    try {
      parsed = JSON.parse(fromUtf8(bytes));
    } catch {
      this._log('the phone handshake was not JSON');
      return;
    }
    const handshake = parseRemoteHandshakeMessage(parsed);
    if (!handshake.ok) {
      this._log(`the phone handshake was refused: ${handshake.reason}`);
      return;
    }
    if (!('nD' in handshake.message)) {
      // The host's own answer, echoed back. Nothing to do.
      return;
    }
    if (handshake.message.v !== REMOTE_PROTOCOL_VERSION) {
      // There is no key yet, so nothing can be said to the phone in a way
      // it would read: the handshake is refused, and the phone's loader
      // will time out. The reason is in the output channel.
      this._log(
        `the phone speaks protocol ${handshake.message.v}, this host speaks ${REMOTE_PROTOCOL_VERSION}`,
      );
      return;
    }
    if (handshake.message.device !== this._options.deviceId) {
      // The phone named another device. The relay routes by connection, so
      // this is either a bug or an attempt: either way it is not this
      // phone's session.
      this._log(`the phone handshake named another device: ${handshake.message.device}`);
      return;
    }
    const deviceNonce = decodeNonce(handshake.message.nD);
    if (!deviceNonce) {
      this._log('the phone handshake carried no usable nonce');
      return;
    }

    const hostNonce = createHandshakeNonce(this._options.crypto);
    const key = await deriveHandshakeSessionKey(
      this._options.crypto,
      this._options.deviceKey,
      deviceNonce,
      hostNonce,
      this._options.room,
    );
    // The derivation took time: the session may have ended meanwhile.
    if (!this._open) return;

    const challenge = await buildHandshakeChallenge(
      this._options.crypto,
      this._options.room,
      this._options.deviceId,
      key,
      hostNonce,
    );
    // The challenge took time: the session may have ended, or another
    // handshake may have replaced this one, meanwhile.
    if (!this._open) return;
    if (this._generation !== generation) {
      this._log('the connection was replaced while the handshake was under way');
      return;
    }
    this._key = key;
    // A fresh key means fresh counters — and a **new connection**: the
    // greeting, the room and everything that was queued for the old one
    // are gone.
    this._sendCounter = 0;
    this._receiveCounter = 0;
    this._generation += 1;
    this._greeted = false;
    this._answered = false;
    this._visible = false;
    this._loaderVersion = undefined;
    this._forgetWaiting();
    // A new connection: the cards that were waiting for the old
    // connection's greeting are gone — they belonged to it (§5.3).
    this._clearDeferredCards();
    this._withdrawnCards.clear();
    this._options.events?.onHandshake?.();

    // The answer travels in the clear, as the base64 of its JSON.
    let sent = false;
    try {
      sent = this._options.send(base64Encode(utf8(JSON.stringify(challenge))));
    } catch (err) {
      this._log(`the handshake answer could not be sent: ${String(err)}`);
      this.close('the handshake answer could not be sent');
      return;
    }
    if (!sent) {
      this._log('the handshake answer could not be sent — the relay connection is down');
      this.close('the relay connection is down');
    }
  }

  /** A sealed frame: one of the phone's inner messages. */
  private async _onSealedFrame(bytes: Uint8Array): Promise<void> {
    const key = this._key;
    if (!key) {
      this._log('a sealed frame arrived before the handshake');
      return;
    }
    // The generation is taken **now**: a handshake that replaces the
    // connection while the frame is being opened makes the frame stale —
    // and the counter of the new connection must not move for it (§5.3).
    const generation = this._generation;
    let plaintext: Uint8Array;
    try {
      plaintext = await openFrame(
        this._options.crypto,
        key,
        this._receiveCounter,
        DIRECTION_DEVICE_TO_HOST,
        frameAad(this._options.room, this._options.deviceId),
        bytes,
      );
    } catch (err) {
      this._log(`a frame from the phone did not open: ${String(err)}`);
      return;
    }
    // The frame was opened in time: the connection may have been closed or
    // replaced while it was being decrypted, and the message it carries
    // belongs to a connection that is over.
    if (!this._open) return;
    if (generation !== this._generation) {
      this._log('the connection was replaced — the frame was dropped');
      return;
    }
    if (this._key !== key) return;
    this._receiveCounter += 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(fromUtf8(plaintext));
    } catch {
      this._log('a frame from the phone was not JSON');
      return;
    }
    const message = parseRemoteInnerMessage(parsed);
    if (!message.ok) {
      this._log(`a message from the phone was refused: ${message.reason}`);
      return;
    }
    await this._dispatch(message.message);
  }

  /** What to do with the phone's message. */
  private async _dispatch(message: RemoteInnerMessage): Promise<void> {
    // The greeting is the **first** message of a connection: until it has
    // come, nothing else is taken. A phone that sends a prompt, an abort
    // or an answer before it has greeted the host has not proved that it
    // speaks the protocol, and the version checks have not run (§5.3).
    if (message.t !== 'hello' && !this._greeted) {
      this._log(`the phone sent a ${message.t} before it had greeted the host`);
      return;
    }
    switch (message.t) {
      case 'hello':
        // A second greeting on the same connection is not answered again:
        // the phone has been told what it needed to know.
        if (this._greeted) {
          this._log('the phone greeted the host again');
          return;
        }
        await this._onHello(message);
        return;

      case 'catchup':
        await this._options.events?.onCatchup?.();
        return;

      case 'visibility':
        this._visible = message.visible;
        this._options.events?.onVisibility?.(message.visible);
        return;

      case 'pushSubscribe':
        this._options.events?.onPushSubscribe?.(message.subscription, message.vapidPublicKey, message.ref);
        return;

      case 'pushUnsubscribe':
        this._options.events?.onPushUnsubscribe?.(message.endpoint, message.ref);
        return;

      case 'pushQuery':
        this._options.events?.onPushQuery?.(message.ref);
        return;

      case 'clientMessage':
        await this._options.events?.onMessage?.(message);
        return;

      default:
        // A message the host does not send to a phone: the phone's own
        // messages are the ones above. Anything else is dropped.
        this._log(`a message from the phone that the host does not take: ${message.t}`);
        return;
    }
  }

  /**
   * The phone has said hello.
   *
   * The host answers with the room's name and the UI bundle of the installed
   * app — and sends the bundle itself when the phone does not have
   * this version of it.
   */
  private async _onHello(message: Extract<RemoteInnerMessage, { t: 'hello' }>): Promise<void> {
    // The generation is taken now: a handshake that replaces the
    // connection while the greeting is being answered makes the greeting
    // stale — the new connection has to greet the host itself.
    const generation = this._generation;
    this._greeted = true;
    this._visible = message.visible;
    this._loaderVersion = message.loaderVersion;
    // The greeting says whether the page is on screen; the hub hears it the
    // way it hears every later change, so that a push is not sent to a phone
    // that is being looked at (§9).
    this._options.events?.onVisibility?.(message.visible);

    if (message.protocolVersion !== REMOTE_PROTOCOL_VERSION) {
      await this.send({
        t: 'versionNotice',
        code: 'protocol-mismatch',
        message:
          `This phone and this version of ${this._appName} speak different protocols. ` +
          `Update ${this._appName} on the computer.`,
      });
      this.close('the protocol versions do not match');
      return;
    }
    if (!loaderVersionIsAtLeast(message.loaderVersion, REMOTE_LOADER_MIN_VERSION)) {
      await this.send({
        t: 'versionNotice',
        code: 'update-relay',
        message:
          `The page served by your relay is older than this version of ${this._appName} needs. ` +
          'Update your relay and reload the page.',
      });
      this.close('the loader is too old');
      return;
    }

    const bundle = await this._bundle();
    if (generation !== this._generation) return;
    if (!bundle) {
      // There is no phone UI in this build: the host app cannot deliver
      // the page's UI, and the phone has nothing to run.
      await this.send({
        t: 'versionNotice',
        code: 'update-extension',
        message:
          `This version of ${this._appName} has no phone page to serve. ` +
          `Update ${this._appName} on the computer.`,
      });
      this.close('this build has no phone UI');
      return;
    }

    const roomName =
      typeof this._options.roomName === 'function' ? this._options.roomName() : this._options.roomName;
    const replied = await this.send({
      t: 'helloReply',
      protocolVersion: REMOTE_PROTOCOL_VERSION,
      room: this._options.room,
      ...(roomName !== undefined ? { roomName } : {}),
      uiVersion: bundle.version,
      uiHash: bundle.hash,
      uiBytes: bundle.bytes,
    });
    if (generation !== this._generation || !this._open) return;
    // The answer has to be the first frame of the session: a greeting whose
    // answer did not leave is not answered, and the room is not sent after
    // it. The connection ends, and the phone greets the host again (§6.3).
    if (!replied) {
      this._failGreeting('the answer to the greeting could not be sent');
      return;
    }

    // The bundle travels only when the phone does not have this version of
    // it: `cachedUi` saves the round trip for the usual case.
    if (message.cachedUi === bundle.hash) {
      this._greetingAnswered();
      return;
    }
    const delivered = await this.send({ t: 'bundle', uiHash: bundle.hash, data: bundle.data });
    if (generation !== this._generation || !this._open) return;
    // A phone without its UI has nothing to show the room in.
    if (!delivered) {
      this._failGreeting('the phone page\'s UI could not be sent');
      return;
    }
    this._greetingAnswered();
  }

  /**
   * The greeting has been answered: the room may be sent to the phone from
   * now on. The cards that waited go first, then the number of questions
   * that wait.
   */
  private _greetingAnswered(): void {
    this._answered = true;
    this._flushCards();
    void this._sendWaiting();
  }

  /** A greeting that could not be answered ends the connection. */
  private _failGreeting(reason: string): void {
    this._log(`${reason} — the session is closed`);
    this.close(reason);
  }

  /** Send the question cards that waited for the greeting's answer. */
  private _flushCards(): void {
    const cards = this._deferredCards.splice(0);
    this._deferredBytes = 0;
    for (const card of cards) {
      // A card that was withdrawn while it waited is not shown, whatever
      // way it got into the room (§7.3).
      const id = this._cardIdOf(card.message);
      if (id !== undefined && this._withdrawnCards.has(id)) continue;
      void this.send(card.message);
    }
  }

  /** Take every waiting copy of a card out of the room. */
  private _removeDeferredCards(id: string): void {
    for (let i = this._deferredCards.length - 1; i >= 0; i--) {
      const card = this._deferredCards[i];
      if (!card || this._cardIdOf(card.message) !== id) continue;
      this._deferredCards.splice(i, 1);
      this._deferredBytes -= card.bytes;
    }
  }

  /**
   * Keep a card that waits for the greeting.
   *
   * The waiting room is bounded, by count and by size: a phone that has
   * not greeted the host must not make the host's memory grow without
   * end. A card that does not fit is not kept — and the connection is
   * closed, so that the phone greets the host again and is given the
   * questions that are open then (§6.3).
   */
  private _deferCard(message: RemoteInnerMessage): boolean {
    const size = messageSizeOf(message);
    // The room is full: the card is **not** kept, and the session is
    // closed — a card that was dropped would be a question the phone
    // never sees, and it is still open (§6.3).
    if (this._deferredCards.length >= REMOTE_MAX_DEFERRED_CARDS) return false;
    if (this._deferredBytes + size > REMOTE_MAX_DEFERRED_BYTES) return false;
    this._deferredCards.push({ message, bytes: size });
    this._deferredBytes += size;
    return true;
  }

  /** Forget the cards that wait — and what they weighed. */
  private _clearDeferredCards(): void {
    this._deferredCards.length = 0;
    this._deferredBytes = 0;
  }

  /**
   * The phone page's UI — or none when it could not be read.
   *
   * A provider that throws must not leave the phone without an answer:
   * the session is closed, and the phone may start a new one (§5.3).
   */
  private async _bundle(): Promise<RemoteUiBundle | undefined> {
    if (!this._options.ui) return undefined;
    try {
      return await this._options.ui.getBundle();
    } catch (err) {
      this._log(`the phone page's UI could not be read: ${String(err)}`);
      this.close('the phone page\'s UI could not be read');
      return undefined;
    }
  }

  /** Seal one plaintext and send it. */
  private async _sendPlaintext(
    plaintext: Uint8Array,
    generation: number,
    conversation: number,
    key: RemoteCryptoKey,
  ): Promise<boolean> {
    if (!this._open) return false;
    if (generation !== this._generation) {
      // The connection was replaced while this message waited: the frame
      // belongs to the old one and must not go out under the new key.
      this._log('the connection was replaced — the message was not sent');
      return false;
    }
    if (conversation !== this._conversation) {
      // The conversation was replaced between two parts of the message: the
      // rest of it belongs to the conversation that is gone (§7.4).
      this._log('the conversation was replaced — the message was not sent');
      return false;
    }
    // The counter is **reserved before the seal**: two sends that overlap
    // must never seal under the same counter — under one key that is a
    // reused IV, which in AES-GCM gives away both plaintexts.
    const counter = this._sendCounter;
    this._sendCounter += 1;
    let sealed: Uint8Array;
    try {
      sealed = await sealFrame(
        this._options.crypto,
        key,
        counter,
        DIRECTION_HOST_TO_DEVICE,
        frameAad(this._options.room, this._options.deviceId),
        plaintext,
      );
    } catch (err) {
      this._log(`a message to the phone could not be sealed: ${String(err)}`);
      // A seal that belongs to a connection that has been replaced is that
      // connection's business: the new key and counters are untouched, and
      // the new connection goes on.
      if (generation !== this._generation || this._key !== key) return false;
      // The counter was spent and the phone never learns of it: the
      // connection cannot continue, and the phone has to handshake again.
      this.close('a message to the phone could not be sealed');
      return false;
    }
    // The seal took time, and a handshake may have happened in between:
    // the key and the counters belong to the connection that is gone, and
    // the frame must not go out under the new one.
    if (generation !== this._generation) {
      this._log('the connection was replaced — the message was not sent');
      return false;
    }
    if (!this._open) return false;
    if (conversation !== this._conversation) {
      // The conversation was replaced while the frame was being sealed. The
      // frame must not go out — it belongs to the conversation that is gone
      // (§7.4) — and its counter is spent: the phone's counter and the
      // host's would not line up any more. The connection ends here, as it
      // does for a frame that could not be sent, and the phone starts a new
      // one (§5.3).
      this._log('the conversation was replaced while a frame was sealed — the session is closed');
      this.close('the conversation was replaced while a frame was sealed');
      return false;
    }
    let sent: boolean;
    try {
      sent = this._options.send(base64Encode(sealed));
    } catch (err) {
      this._log(`a message to the phone could not be sent: ${String(err)}`);
      this.close('a message to the phone could not be sent');
      return false;
    }
    if (!sent) {
      this._log('a message to the phone could not be sent — the relay connection is down');
      // The counter was spent and the frame did not go: the phone's counter
      // and the host's would not line up any more. The connection ends
      // here, and the phone starts a new one (§5.3).
      this.close('a message to the phone could not be sent');
      return false;
    }
    return true;
  }

  /** The app's name, as the phone's notices say it. */
  private get _appName(): string {
    const name = this._options.appName?.trim();
    return name ? name : DEFAULT_APP_NAME;
  }

  /**
   * Whether a host message is a question card.
   *
   * A card is a question the phone may be shown before it has opened the
   * room: the developer must see what the agent is waiting for (§6.3).
   */
  private _isQuestionCard(message: RemoteInnerMessage): boolean {
    return this._classify(message)?.kind === 'card';
  }

  /**
   * Whether a host message withdraws a question card.
   *
   * A withdrawal is the answer from another surface (§7.2): the card of the
   * surface that did not answer is taken away.
   */
  private _isWithdrawal(message: RemoteInnerMessage): boolean {
    return this._classify(message)?.kind === 'withdrawal';
  }

  /** The id of the question a card asks about. */
  private _cardIdOf(message: RemoteInnerMessage): string | undefined {
    const kind = this._classify(message);
    return kind?.kind === 'card' ? validQuestionId(kind.id) : undefined;
  }

  /** The id of the question a withdrawal takes away. */
  private _withdrawalIdOf(message: RemoteInnerMessage): string | undefined {
    const kind = this._classify(message);
    return kind?.kind === 'withdrawal' ? validQuestionId(kind.id) : undefined;
  }

  /** What a host message is, as far as question cards go — the app says. */
  private _classify(message: RemoteInnerMessage): QuestionCardKind | undefined {
    const classify = this._options.questionCards;
    if (!classify || message.t !== 'hostMessage') return undefined;
    return classify(message.message);
  }

  private _log(line: string): void {
    this._options.log?.(`[remote] ${this._options.deviceId}: ${line}`);
  }
}

/**
 * Whether a loader's version is at least the one the host needs.
 *
 * The loader reports its own number — the relay writes it into the loader's
 * `VERSION` record — so the comparison is numeric, and a version that is
 * not a number is not new enough.
 */
export function loaderVersionIsAtLeast(version: string, minimum: number): boolean {
  const parsed = Number.parseInt(version, 10);
  if (!Number.isFinite(parsed)) return false;
  return parsed >= minimum;
}

/**
 * The app's count as the phone is sent it: a whole number from 0 to
 * {@link REMOTE_MAX_WAITING_QUESTIONS}. Anything that is not a number counts
 * as none.
 */
function waitingCount(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(Math.max(Math.floor(value), 0), REMOTE_MAX_WAITING_QUESTIONS);
}

/**
 * A question id as the session keeps it: a non-empty string, or nothing.
 *
 * The app's classifier hands over what the message carries; the session
 * takes only a non-empty string, so that an empty or non-string id cannot
 * stand for every card.
 */
function validQuestionId(id: unknown): string | undefined {
  return typeof id === 'string' && id !== '' ? id : undefined;
}
