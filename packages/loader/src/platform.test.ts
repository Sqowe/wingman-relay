// @vitest-environment node
/**
 * What the loader needs from the browser: unpacking with a bound, running
 * the UI's files, the phone's name, a service worker for every computer.
 */

import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  SERVICE_WORKER_URL,
  browserGunzip,
  browserPushWorkers,
  guessDeviceName,
  machineScope,
  runUi,
  type UiTarget,
  type WorkerContainer,
} from './platform';

describe("the browser's gunzip", () => {
  it('unpacks what was packed', async () => {
    const text = 'the phone page '.repeat(1000);
    const packed = new Uint8Array(gzipSync(Buffer.from(text)));

    const bytes = await browserGunzip(packed, 1_000_000);

    expect(new TextDecoder().decode(bytes)).toBe(text);
  });

  it('stops at the bound, however small the stream is', async () => {
    const packed = new Uint8Array(gzipSync(new Uint8Array(4 * 1024 * 1024)));

    await expect(browserGunzip(packed, 1000)).rejects.toThrow(/more than 1000 bytes/);
  });

  it('refuses what is not gzip', async () => {
    await expect(browserGunzip(new TextEncoder().encode('plain'), 1000)).rejects.toThrow();
  });
});

describe('running the UI', () => {
  it('adds the style before the script, each from a blob URL', async () => {
    const added: string[] = [];
    const target: UiTarget = {
      addStyle: (url) => added.push(`style ${url}`),
      addScript: async (url) => {
        added.push(`script ${url}`);
      },
      createUrl: (blob) => `blob:${blob.type}`,
    };

    await runUi({ js: 'x();', css: 'body{}' }, target);

    expect(added).toEqual(['style blob:text/css', 'script blob:text/javascript']);
  });

  it('adds no stylesheet for a UI without one', async () => {
    const added: string[] = [];
    await runUi(
      { js: 'x();', css: '' },
      {
        addStyle: (url) => added.push(url),
        addScript: async () => undefined,
        createUrl: () => 'blob:x',
      },
    );

    expect(added).toEqual([]);
  });
});

describe("the phone's name", () => {
  const cases: Array<[string, string, number?]> = [
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
      'iPhone Safari',
    ],
    [
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1',
      'iPhone Chrome',
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'iPad Safari',
      5,
    ],
    [
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15',
      'Mac Safari',
      0,
    ],
    [
      'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36',
      'Android phone Chrome',
    ],
    [
      'Mozilla/5.0 (Android 15; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0',
      'Android phone Firefox',
    ],
    ['something else entirely', 'Phone'],
  ];

  it.each(cases)('names %s', (ua, name, touch) => {
    expect(guessDeviceName(ua, touch ?? 0)).toBe(name);
  });
});

describe('a service worker for every computer', () => {
  const ORIGIN = 'https://relay.test';

  /**
   * A browser's service worker container, kept in memory the way a browser
   * keeps it: scopes are absolute, and `getRegistration` finds the
   * registration whose scope covers the address — the longest one.
   */
  function container(options: { root?: boolean } = {}) {
    const registrations = new Map<string, { scope: string; pushManager: never; unregister: () => Promise<boolean> }>();
    const scripts: string[] = [];
    const add = (scope: string) => {
      const absolute = new URL(scope, ORIGIN).href;
      const registration = registrations.get(absolute) ?? {
        scope: absolute,
        pushManager: undefined as never,
        unregister: async () => registrations.delete(absolute),
      };
      registrations.set(absolute, registration);
      return registration;
    };
    if (options.root) add('/');
    const fake: WorkerContainer = {
      register: async (script, registerOptions) => {
        scripts.push(script);
        return add(registerOptions.scope);
      },
      getRegistration: async (clientUrl) => {
        const url = new URL(clientUrl, ORIGIN).href;
        return [...registrations.values()]
          .filter((registration) => url.startsWith(registration.scope))
          .sort((a, b) => b.scope.length - a.scope.length)[0];
      },
    };
    const paths = () => [...registrations.keys()].map((scope) => new URL(scope).pathname).sort();
    return { fake, paths, scripts };
  }

  it("gives an ordinary machine id a scope of its own, as it is", () => {
    expect(machineScope('0123abcdef')).toBe('/m/0123abcdef/');
    expect(machineScope('A-b_9')).toBe('/m/A-b_9/');
  });

  it('gives any other id a scope that no other id, and not the root, can have', () => {
    const odd = ['.', '..', '', '../x?y#z', 'a/b', '%2e%2e', '~x', 'ключ'];
    const scopes = odd.map(machineScope);
    for (const [index, scope] of scopes.entries()) {
      // What a browser makes of it: a path that stays itself, under /m/.
      const path = new URL(scope, ORIGIN).pathname;
      expect(path, JSON.stringify(odd[index])).toBe(scope);
      expect(path.startsWith('/m/') && path.length > '/m//'.length, scope).toBe(true);
    }
    expect(new Set(scopes).size).toBe(scopes.length);
    expect(scopes).not.toContain(machineScope('0123abcdef'));
  });

  it("registers the same worker under every computer's scope, and removes one", async () => {
    const browser = container();
    const workers = browserPushWorkers(browser.fake);

    const one = await workers.register('m1');
    await workers.register('m2');
    expect(new URL(one?.scope ?? '').pathname).toBe('/m/m1/');
    expect(browser.paths()).toEqual(['/m/m1/', '/m/m2/']);
    expect(browser.scripts).toEqual([SERVICE_WORKER_URL, SERVICE_WORKER_URL]);

    await workers.unregister('m1');
    expect(browser.paths()).toEqual(['/m/m2/']);
  });

  it("never removes the root's registration for a computer that has none of its own", async () => {
    // The root's scope covers every path: asked for a computer's, the
    // browser answers with the root's.
    const browser = container({ root: true });
    const workers = browserPushWorkers(browser.fake);
    await workers.register('m1');

    await workers.unregister('m1');
    await workers.unregister('m1');
    await workers.unregister('never-registered');

    expect(browser.paths()).toEqual(['/']);
  });

  it('does nothing in a browser without service workers', async () => {
    const workers = browserPushWorkers(undefined);
    expect(await workers.register('m1')).toBeUndefined();
    await workers.unregister('m1');
  });
});
