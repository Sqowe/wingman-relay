/**
 * The loader's entry — `loader.js`, the script the relay's page runs.
 *
 * It checks that the page may run here at all, puts its own stylesheet in,
 * hands the browser to the loader (`loader-app.ts`), and starts it.
 */

import css from './loader.css?inline';
import {
  relayWebSocketBase,
  LOADER_API_GLOBAL,
  type PhoneSocketFactory,
  type RemoteCrypto,
} from '@sqowe/remote-protocol';
import { addressOf } from './address';
import { LoaderApp } from './loader-app';
import { IndexedDbStore } from './storage';
import { DomView, showFramed, showUnsupported } from './view';
import {
  SERVICE_WORKER_URL,
  browserGunzip,
  browserPushWorkers,
  guessDeviceName,
  pageKind,
  restartOnFragmentChange,
  runUi,
} from './platform';

/**
 * The key the room opened last on a computer is remembered under. Loader 1
 * knew one computer and kept one room, under the key alone: it is read when
 * a computer has none of its own — a room of another computer is simply not
 * found among its rooms.
 */
const LAST_ROOM_KEY = 'wingman.lastRoom';

function boot(): void {
  const root = document.getElementById('loader');
  const app = document.getElementById('root');
  if (!root || !app) return;
  addStylesheet(css);

  // Inside another page the loader does not run: a page that framed it
  // could lay its own buttons over the phone's answers.
  if (window.top !== window.self) {
    showFramed(root);
    return;
  }

  const missing = missingFeature();
  if (missing) {
    showUnsupported(root, missing);
    return;
  }

  const relayBase = relayWebSocketBase(location.origin);
  if (!relayBase) {
    showUnsupported(root, 'secure address');
    return;
  }

  const loader = new LoaderApp({
    crypto: crypto as unknown as RemoteCrypto,
    store: new IndexedDbStore(),
    connect: browserSocket,
    relayBase,
    pageOrigin: location.origin,
    view: new DomView(root, app),
    location: {
      hash: () => location.hash,
      clearHash: () => history.replaceState(null, '', location.pathname + location.search),
      restart: (target) => {
        const hash = addressOf(target);
        if (location.pathname === '/') {
          // The same page: a change of the fragment alone loads nothing, so
          // the address is rewritten and the page loaded again.
          history.replaceState(null, '', `/${hash}`);
          location.reload();
        } else {
          // Another path (`/pair`): one navigation loads the page.
          location.replace(`${location.origin}/${hash}`);
        }
      },
    },
    gunzip: browserGunzip,
    runUi: (files) => runUi(files),
    publish: (api) => {
      Object.defineProperty(window, LOADER_API_GLOBAL, {
        value: api,
        writable: false,
        configurable: false,
      });
    },
    persist: async () => {
      await navigator.storage?.persist?.();
    },
    deviceName: () => guessDeviceName(navigator.userAgent, navigator.maxTouchPoints),
    inIosTab: () => {
      const kind = pageKind();
      return kind.ios && !kind.installed;
    },
    lastRoom: {
      get: (machine) => {
        try {
          return (
            localStorage.getItem(`${LAST_ROOM_KEY}.${machine}`) ??
            localStorage.getItem(LAST_ROOM_KEY) ??
            undefined
          );
        } catch {
          return undefined;
        }
      },
      set: (machine, room) => {
        try {
          localStorage.setItem(`${LAST_ROOM_KEY}.${machine}`, room);
        } catch {
          // Not remembered: the next start shows the list.
        }
      },
    },
    workers: browserPushWorkers('serviceWorker' in navigator ? navigator.serviceWorker : undefined),
    visible: () => document.visibilityState === 'visible',
    now: () => Date.now(),
    log: (line) => console.info(`[sqowe-remote] ${line}`),
  });

  restartOnFragmentChange(window, () => location.reload());
  document.addEventListener('visibilitychange', () => {
    loader.onVisible(document.visibilityState === 'visible');
  });
  window.addEventListener('online', () => loader.onOnline());

  // The page's own registration, at the root: a UI before version 2 of the
  // loader's interface subscribes through it (`navigator.serviceWorker.ready`),
  // and WebKit ties it to `window.pushManager`. Every computer has a
  // registration of its own besides (`platform.ts`).
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register(SERVICE_WORKER_URL, { scope: '/' }).catch((err: unknown) => {
      console.info(`[sqowe-remote] the service worker was not registered: ${String(err)}`);
    });
  }

  void loader.start();
}

/** The phone's socket: the browser's WebSocket, text only. */
const browserSocket: PhoneSocketFactory = (url, handlers) => {
  const socket = new WebSocket(url);
  socket.onopen = () => handlers.onOpen();
  socket.onmessage = (event: MessageEvent) => {
    if (typeof event.data === 'string') handlers.onMessage(event.data);
  };
  socket.onclose = (event: CloseEvent) => handlers.onClose(event.code, event.reason);
  return {
    send: (text) => {
      if (socket.readyState !== WebSocket.OPEN) return false;
      socket.send(text);
      return true;
    },
    close: (code, reason) => socket.close(code, reason),
  };
};

/** What the page needs and this browser does not have, if anything. */
function missingFeature(): string | undefined {
  if (!globalThis.crypto?.subtle) return 'WebCrypto (the page must be opened over https)';
  if (typeof indexedDB === 'undefined') return 'IndexedDB';
  if (typeof DecompressionStream === 'undefined') return 'DecompressionStream';
  if (typeof WebSocket === 'undefined') return 'WebSocket';
  return undefined;
}

/** Add a stylesheet from a string: as a `blob:` URL, which the page's policy allows. */
function addStylesheet(text: string): void {
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = URL.createObjectURL(new Blob([text], { type: 'text/css' }));
  document.head.appendChild(link);
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot, { once: true });
} else {
  boot();
}
