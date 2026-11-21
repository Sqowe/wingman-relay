/**
 * The envelope check's own tests.
 *
 * The check is the guard on the contract the two repositories share: the
 * relay's `src/core/envelope.ts` and the extension's copy of it. It is
 * tooling rather than behaviour, but a guard that quietly stops guarding is
 * worse than no guard — so it is tested like anything else here.
 */

import { describe, expect, it, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { bodyOf, checkEnvelope, describeDrift, main, parseArgs } from '../scripts/check-envelope.js';

/** The directories the tests made, removed when the test is done. */
const temporary: string[] = [];

afterEach(() => {
  while (temporary.length > 0) {
    const dir = temporary.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A file in a temporary directory, removed when the test is done. */
function tempFile(content: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wingman-relay-'));
  temporary.push(dir);
  const file = path.join(dir, 'remote-envelope.ts');
  fs.writeFileSync(file, content, 'utf8');
  return file;
}

/** A server that answers in the way the test asks for. */
async function serve(
  handler: (request: http.IncomingMessage, response: http.ServerResponse) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}/remote-envelope.ts`,
    close: () =>
      new Promise<void>((resolve) => {
        // A request that is still open would keep the server alive.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

describe('the envelope check', () => {
  it('takes the body of a file, without its header', () => {
    const source = ['/**', ' * A note about where the other half lives.', ' */', '', 'export const A = 1;', ''].join(
      '\n',
    );
    expect(bodyOf(source)).toBe('export const A = 1;');
  });

  it('takes the whole file when it has no header', () => {
    expect(bodyOf('export const A = 1;\n')).toBe('export const A = 1;');
  });

  it('reports where two bodies differ', () => {
    const report = describeDrift('one\ntwo\nthree', 'one\nTWO\nthree');
    expect(report).toContain('line 2');
    expect(report).toContain('relay:');
    expect(report).toContain('extension:');
  });

  it('says the two are in step when they are', async () => {
    const mine = fs.readFileSync('src/core/envelope.ts', 'utf8');
    const file = tempFile(mine);
    const result = await checkEnvelope({ location: file });
    expect(result.ok).toBe(true);
  });

  it('says the two have drifted apart when they have', async () => {
    const mine = fs.readFileSync('src/core/envelope.ts', 'utf8');
    const file = tempFile(mine.replace('export const RELAY_MAX_ROOMS = 64;', 'export const RELAY_MAX_ROOMS = 65;'));
    const result = await checkEnvelope({ location: file });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.kind).toBe('drift');
      expect(result.reason).toContain('RELAY_MAX_ROOMS');
    }
  });

  it('tells an unreadable copy apart from a drift', async () => {
    const result = await checkEnvelope({ location: path.join(os.tmpdir(), 'does-not-exist-at-all.ts') });
    expect(result.ok).toBe(false);
    // Not a drift: the copy could not be read, and an operator must not be
    // sent to change the envelope for that.
    if (!result.ok) expect(result.kind).toBe('unreadable');
  });

  it('says so when the other copy cannot be read', async () => {
    const result = await checkEnvelope({ location: path.join(os.tmpdir(), 'does-not-exist-at-all.ts') });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('could not read it');
  });

  it('reads the other copy over HTTP', async () => {
    const mine = fs.readFileSync('src/core/envelope.ts', 'utf8');
    const server = await serve((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end(mine);
    });
    try {
      const result = await checkEnvelope({ location: server.url, isUrl: true });
      expect(result.ok).toBe(true);
    } finally {
      await server.close();
    }
  });

  it('gives up on a server that does not answer', async () => {
    const server = await serve(() => {
      // Never answers: the check must not wait for ever.
    });
    try {
      const result = await checkEnvelope({ location: server.url, isUrl: true, timeoutMs: 200 });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain('could not fetch it');
    } finally {
      await server.close();
    }
  });

  it('refuses a copy that is larger than it may be', async () => {
    const server = await serve((_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/plain' });
      response.end('x'.repeat(10_000));
    });
    try {
      const result = await checkEnvelope({ location: server.url, isUrl: true, maxBytes: 100 });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain('larger than');
    } finally {
      await server.close();
    }
  });

  it('does not mistake a line ending for a drift', () => {
    const mine = fs.readFileSync('src/core/envelope.ts', 'utf8');
    // The working copy may itself have CRLF endings, so both variants are
    // made from one normalised source.
    const lf = mine.replace(/\r\n?/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    expect(bodyOf(crlf)).toBe(bodyOf(lf));
  });

  it('refuses an option without a value', () => {
    const args = parseArgs(['--path']);
    expect('error' in args).toBe(true);
  });

  it('refuses an unknown option', () => {
    const args = parseArgs(['--nonsense', 'value']);
    expect('error' in args).toBe(true);
  });

  it('refuses two sources at once', () => {
    const args = parseArgs(['--path', 'a.ts', '--url', 'http://example.com/a.ts']);
    expect('error' in args).toBe(true);
  });

  it('takes the source it is given', () => {
    const args = parseArgs(['--path', 'a.ts']);
    expect('error' in args).toBe(false);
    if (!('error' in args)) {
      expect(args.location).toBe('a.ts');
      expect(args.isUrl).toBe(false);
    }
  });

  it('runs from the command line', async () => {
    const mine = fs.readFileSync('src/core/envelope.ts', 'utf8');
    const file = tempFile(mine);
    expect(await main(['--path', file])).toBe(0);
    expect(await main(['--nonsense'])).toBe(1);
  });
});
