/**
 * The phone page's service worker — `sw.js`, served by the relay.
 *
 * It does one thing: show a push notification, and open the room it is
 * about when it is tapped (design doc §9). It caches nothing — the loader
 * always comes fresh from the relay, and the UI comes from the host app.
 *
 * The worker is served by each user's relay and updated rarely, so it was
 * written for the push format before the host app sent it (stage 6): a
 * relay should not have to be updated twice. Loader 2 registers it once at
 * the root and once for every paired computer (`platform.ts`); the same file
 * serves them all. What a message says, and
 * where a tap may lead, is read by `src/push-notice.ts`, which the
 * tests cover; this file only wires the browser's events to it.
 *
 * It has its own TypeScript settings (`tsconfig.sw.json`): a worker's
 * global scope is not a page's.
 */

/// <reference lib="webworker" />

import {
  notificationTarget,
  openNotificationTarget,
  readPushNotice,
  type NoticeClients,
} from '../src/push-notice';

declare const self: ServiceWorkerGlobalScope;

self.addEventListener('install', () => {
  void self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let raw: unknown;
  try {
    raw = event.data?.json();
  } catch {
    return;
  }
  const notice = readPushNotice(raw);
  if (!notice) return;
  event.waitUntil(
    self.registration.showNotification(notice.title, {
      ...(notice.body !== undefined ? { body: notice.body } : {}),
      ...(notice.tag !== undefined ? { tag: notice.tag } : {}),
      icon: '/icon-192.png',
      data: { navigate: notificationTarget(notice.navigate, self.location.origin) },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = event.notification.data as { navigate?: unknown } | undefined;
  const target = notificationTarget(
    typeof data?.navigate === 'string' ? data.navigate : undefined,
    self.location.origin,
  );
  event.waitUntil(
    openNotificationTarget(
      self.clients as unknown as NoticeClients,
      self.location.origin,
      target,
    ),
  );
});
