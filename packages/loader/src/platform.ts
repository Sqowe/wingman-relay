/**
 * What the loader needs from the phone's browser, beyond the protocol.
 *
 * - **gunzip** — the UI arrives compressed; the browser's
 *   `DecompressionStream` unpacks it, and is stopped at a bound so that a
 *   small stream cannot unpack to gigabytes.
 * - **running the UI** — the UI's two files become `blob:` URLs: the page's
 *   security policy allows scripts and styles from the relay and from
 *   `blob:`, and nothing else (design doc §8.1).
 * - **the device's name** — a guess the user can change, shown in the
 *   computer's approval.
 * - **where the page runs** — an iPhone's Home Screen app keeps its storage
 *   apart from Safari's, so a phone paired in a Safari tab is not paired in
 *   the app (§5.2).
 * - **a service worker per computer** — every computer signs its pushes with
 *   its own key, and a registration holds one push subscription: each paired
 *   computer gets a registration of its own, under its own scope
 *   (`/m/<machine>/`). The page itself never lives under those paths; the
 *   registrations are there to hold the subscriptions and show the pushes.
 */

import {
  REMOTE_MAX_DEVICE_NAME_CHARS,
  base64UrlEncode,
  type LoaderPushRegistration,
  type RemoteGunzip,
  type RemoteUiFiles,
} from '@sqowe/remote-protocol';

/** Unpack gzip with the browser's own decompression, at most `maxBytes`. */
export const browserGunzip: RemoteGunzip = async (compressed, maxBytes) => {
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) throw new Error(`the UI unpacks to more than ${maxBytes} bytes`);
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
};

/** Where the UI's files are put into the page. */
export interface UiTarget {
  /** Add the stylesheet. */
  addStyle(url: string): void;
  /** Add the script; resolves when it has run, rejects when it did not load. */
  addScript(url: string): Promise<void>;
  createUrl(blob: Blob): string;
}

/** The page itself. */
export const documentTarget: UiTarget = {
  addStyle(url) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = url;
    document.head.appendChild(link);
  },
  addScript(url) {
    return new Promise<void>((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url;
      script.onload = () => resolve();
      script.onerror = () => reject(new Error('the UI did not load'));
      document.body.appendChild(script);
    });
  },
  createUrl(blob) {
    return URL.createObjectURL(blob);
  },
};

/** Put the UI's files into the page, the style first. */
export async function runUi(files: RemoteUiFiles, target: UiTarget = documentTarget): Promise<void> {
  if (files.css.length > 0) {
    target.addStyle(target.createUrl(new Blob([files.css], { type: 'text/css' })));
  }
  await target.addScript(target.createUrl(new Blob([files.js], { type: 'text/javascript' })));
}

/**
 * Start the page again whenever its fragment changes.
 *
 * The loader reads the fragment once, when it starts: it names the room to
 * open (`#room=…`, `#rooms`) or carries a pairing link. A tapped
 * notification moves a page that is open already to its room's address —
 * and when only the fragment differs, the browser changes it without
 * loading the page, so nothing would read it. Loading the page again makes
 * the fragment the start of a new run. The loader's own changes to the
 * address (`history.replaceState`) do not fire this.
 */
export function restartOnFragmentChange(target: Window, reload: () => void): () => void {
  const listener = (): void => reload();
  target.addEventListener('hashchange', listener);
  return () => target.removeEventListener('hashchange', listener);
}

/** A name for the phone, from what the browser says it is. */
export function guessDeviceName(userAgent: string, maxTouchPoints = 0): string {
  const ua = userAgent;
  // An iPad asks for the desktop site and calls itself a Mac; a Mac has no
  // touch screen.
  const device = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && maxTouchPoints > 1)
      ? 'iPad'
      : /Android/.test(ua)
        ? /Mobile/.test(ua)
          ? 'Android phone'
          : 'Android tablet'
        : /Macintosh/.test(ua)
          ? 'Mac'
          : /Windows/.test(ua)
            ? 'Windows'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Phone';
  const browser = /EdgiOS|EdgA|Edg\//.test(ua)
    ? 'Edge'
    : /FxiOS|Firefox\//.test(ua)
      ? 'Firefox'
      : /CriOS|Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : '';
  const name = browser ? `${device} ${browser}` : device;
  return name.slice(0, REMOTE_MAX_DEVICE_NAME_CHARS);
}

/** Where the page runs. */
export interface PageKind {
  /** An iPhone or iPad. */
  ios: boolean;
  /** Opened from the Home Screen, not in a browser tab. */
  installed: boolean;
}

export function pageKind(): PageKind {
  const nav = navigator as Navigator & { standalone?: boolean };
  const ua = navigator.userAgent;
  const ios = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  const installed =
    nav.standalone === true ||
    (typeof matchMedia === 'function' && matchMedia('(display-mode: standalone)').matches);
  return { ios, installed };
}

/** The service worker script — the same file for every registration. */
export const SERVICE_WORKER_URL = '/sw.js';

/**
 * The scope of a computer's own registration — a path of its own under
 * `/m/`, which no other computer's and not the root's can ever be.
 *
 * A machine id made of letters, digits, `-` and `_` — every id a host makes
 * — stands as it is. Any other is the base64url of its UTF-8 behind a `~`,
 * which such an id never starts with: a path segment that is only dots
 * would be read as "here" or "up", and `/m/../` is the root.
 */
export function machineScope(machine: string): string {
  const segment = /^[A-Za-z0-9_-]+$/.test(machine)
    ? machine
    : `~${base64UrlEncode(new TextEncoder().encode(machine))}`;
  return `/m/${segment}/`;
}

/** The service worker registrations, one per computer. */
export interface PushWorkers {
  /** Register the computer's worker — or find the registration it has. */
  register(machine: string): Promise<LoaderPushRegistration | undefined>;
  /** Remove it, and the push subscription it holds. */
  unregister(machine: string): Promise<void>;
}

/** The parts of `ServiceWorkerContainer` the registrations use. */
export interface WorkerContainer {
  register(script: string, options: { scope: string }): Promise<LoaderPushRegistration>;
  /**
   * The registration whose scope **covers** a page at this address — not the
   * one with this scope: with none for the address, the root's covers it.
   */
  getRegistration(
    clientUrl: string,
  ): Promise<{ readonly scope: string; unregister(): Promise<boolean> } | undefined>;
}

/** The registrations in a browser — none where it has no service workers. */
export function browserPushWorkers(container: WorkerContainer | undefined): PushWorkers {
  return {
    async register(machine) {
      if (!container) return undefined;
      return container.register(SERVICE_WORKER_URL, { scope: machineScope(machine) });
    },
    async unregister(machine) {
      if (!container) return;
      const scope = machineScope(machine);
      const registration = await container.getRegistration(scope);
      // Only the computer's own: when it has none, the registration that
      // covers its path is the root's, which stays.
      if (!registration || new URL(registration.scope).pathname !== scope) return;
      await registration.unregister();
    },
  };
}
