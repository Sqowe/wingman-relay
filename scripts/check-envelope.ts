/**
 * Check that the relay's envelope and the extension's copy are in step.
 *
 * The two repositories cannot import each other — the extension is published
 * to the Marketplace, the relay is cloned from source by whoever deploys it
 * — so the contract is maintained by hand. This script is the guard on that:
 * it compares the two files and fails when their bodies drift apart.
 *
 * ## What is compared
 *
 * The **body** — everything after the file's header comment. The headers
 * differ on purpose: each file says where its other half lives, and they
 * would say the same thing if the files were identical in that part too.
 *
 * The body is the contract: the ops, their fields, the limits and the
 * parsing. A difference there is a difference in what goes on the wire.
 *
 * ## Where the other copy is
 *
 * - `--path <file>` — a checkout of the extension repository. The default is
 *   `../sqowe-wingman/src/shared/remote-envelope.ts`, which is where the two
 *   repositories sit side by side on a development machine.
 * - `--url <url>` — the copy fetched over HTTP, for a published extension.
 *
 * ## Usage
 *
 * ```
 * npm run check:envelope
 * npm run check:envelope -- --path ../sqowe-wingman/src/shared/remote-envelope.ts
 * npm run check:envelope -- --url https://example.com/remote-envelope.ts
 * ```
 *
 * The exit code is 0 when the two are in step, 1 when they are not.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where the relay's own copy lives. */
const RELAY_COPY = path.resolve(process.cwd(), 'src/core/envelope.ts');

/** Where the extension's copy is expected to be, when nothing is said. */
const DEFAULT_EXTENSION_COPY = path.resolve(
  process.cwd(),
  '../sqowe-wingman/src/shared/remote-envelope.ts',
);

/** How long the fetch may take, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 15_000;

/** How large the fetched copy may be, in bytes. A file is a few kilobytes. */
const DEFAULT_MAX_BYTES = 1_000_000;

/** The outcome of the check. */
export type EnvelopeCheckResult =
  | { ok: true; source: string }
  | {
      ok: false;
      /**
       * What went wrong.
       *
       * `drift` is the contract itself — the two bodies differ. Anything
       * else is the check failing to do its job: a file that cannot be
       * read, a server that does not answer. The two are told apart so that
       * an operator is not sent to change the envelope when the copy simply
       * could not be fetched.
       */
      kind: 'drift' | 'unreadable';
      reason: string;
      source: string;
    };

/**
 * The body of an envelope file: everything after its header comment.
 *
 * The header is the leading block comment — the file's own note about where
 * its other half lives. Stripping it leaves the contract itself.
 *
 * The line endings are normalised: a checkout on Windows and a fetched file
 * may disagree about CRLF and LF, and two copies of the same contract must
 * not be reported as drift because of it.
 */
export function bodyOf(source: string): string {
  const trimmed = source.replace(/^﻿/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimStart();
  if (!trimmed.startsWith('/**')) return trimmed.trimEnd();
  const end = trimmed.indexOf('*/');
  // A file without a header is returned whole: there is nothing to strip.
  if (end < 0) return trimmed.trimEnd();
  return trimmed.slice(end + 2).replace(/^\s+/, '').trimEnd();
}

/** The lines where two bodies differ, as a short report. */
export function describeDrift(mine: string, theirs: string): string {
  const mineLines = mine.split('\n');
  const theirLines = theirs.split('\n');
  const differences: string[] = [];
  const max = Math.max(mineLines.length, theirLines.length);
  for (let i = 0; i < max; i++) {
    if (mineLines[i] === theirLines[i]) continue;
    differences.push(
      `  line ${i + 1}:\n` +
        `    relay:     ${mineLines[i] ?? '(missing)'}\n` +
        `    extension: ${theirLines[i] ?? '(missing)'}`,
    );
    // A short report is enough — the full diff is one `diff` away.
    if (differences.length >= 10) {
      differences.push('  … more differences');
      break;
    }
  }
  return differences.join('\n');
}

/**
 * Read a response, refusing to grow without bound.
 *
 * The body is read in pieces and the total is watched: a server that keeps
 * sending must not be able to fill the memory of the machine.
 */
async function readBounded(response: Response, limit: number): Promise<string> {
  const body = response.body;
  if (!body) return await response.text();
  const reader = body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new Error(`the copy is larger than ${limit} bytes`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Read the extension's copy, from a path or from a URL. */
async function readOtherCopy(
  location: string,
  isUrl: boolean,
  timeoutMs: number,
  maxBytes: number,
): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
  if (isUrl) {
    // A deadline: a server that never answers must not hang the check.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(location, { signal: controller.signal });
      if (!response.ok) {
        return { ok: false, reason: `the server answered ${response.status}` };
      }
      return { ok: true, text: await readBounded(response, maxBytes) };
    } catch (err) {
      return { ok: false, reason: `could not fetch it: ${String(err)}` };
    } finally {
      clearTimeout(timer);
    }
  }
  try {
    const stat = fs.statSync(location);
    if (stat.size > maxBytes) {
      return { ok: false, reason: `the copy is larger than ${maxBytes} bytes` };
    }
    return { ok: true, text: fs.readFileSync(location, 'utf8') };
  } catch (err) {
    return { ok: false, reason: `could not read it: ${String(err)}` };
  }
}

/** Compare the two copies. */
export async function checkEnvelope(options: {
  location?: string;
  isUrl?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
}): Promise<EnvelopeCheckResult> {
  const location = options.location ?? DEFAULT_EXTENSION_COPY;
  const isUrl = options.isUrl ?? location.startsWith('http');
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;

  let mine: string;
  try {
    mine = fs.readFileSync(RELAY_COPY, 'utf8');
  } catch (err) {
    return {
      ok: false,
      kind: 'unreadable',
      reason: `could not read the relay's copy: ${String(err)}`,
      source: RELAY_COPY,
    };
  }

  const other = await readOtherCopy(location, isUrl, timeoutMs, maxBytes);
  if (!other.ok) {
    return { ok: false, kind: 'unreadable', reason: `${other.reason} (${location})`, source: location };
  }

  const mineBody = bodyOf(mine);
  const theirBody = bodyOf(other.text);
  if (mineBody === theirBody) return { ok: true, source: location };

  return {
    ok: false,
    kind: 'drift',
    reason:
      'the envelope and its copy have drifted apart:\n' +
      describeDrift(mineBody, theirBody),
    source: location,
  };
}

/**
 * The command line: `--path <file>` or `--url <url>`.
 *
 * Strict: an option without a value, an unknown option or two sources at
 * once are refused. A mistyped argument must not silently check the
 * default copy and report success.
 */
export function parseArgs(
  argv: string[],
): { location?: string; isUrl?: boolean } | { error: string } {
  let location: string | undefined;
  let isUrl: boolean | undefined;

  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (option !== '--path' && option !== '--url') {
      return { error: `unknown option: ${option}` };
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      return { error: `${option} needs a value` };
    }
    if (location !== undefined) {
      return { error: 'only one of --path and --url may be given' };
    }
    location = value;
    isUrl = option === '--url';
    i++;
  }

  return { location, isUrl };
}

/** Run the check. */
export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if ('error' in args) {
    console.error(`the envelope check cannot run: ${args.error}`);
    return 1;
  }
  const result = await checkEnvelope(args);
  if (result.ok) {
    console.log(`the envelope and its copy are in step: ${result.source}`);
    return 0;
  }
  const what = result.kind === 'drift' ? 'have drifted apart' : 'could not be compared';
  console.error(`the envelope and its copy ${what} (${result.source}):\n${result.reason}`);
  return 1;
}

// Run it only when the script is called directly, so the tests can import it.
const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  process.exit(await main(process.argv.slice(2)));
}
