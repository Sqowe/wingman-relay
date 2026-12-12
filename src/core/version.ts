/**
 * The relay's own version, and the report both targets answer `/version` with.
 *
 * A relay is deployed by its owner and updated whenever they get to it, so
 * "which relay is this?" is asked from the outside: an operator checks a
 * deployment, reads a bug report, or follows the phone's "update your relay".
 * Nothing in the relay's behaviour depends on this number — compatibility is
 * the envelope's business (the path `/ws/v1/…` and the revision sent in
 * `welcome`, see `docs/protocol.md`) — so the version exists to be **read**,
 * and it is deliberately not on the wire.
 *
 * It lives in the platform-neutral core because both targets answer the same
 * question with the same words: the number, the paths and the shape of the
 * report are shared here, and only the way each target *reads* the loader's
 * record differs — a file on Node, a static asset on Cloudflare.
 *
 * `RELAY_VERSION` is kept in step with `package.json` by a test
 * (`test/version.test.ts`), so there is one number to raise and no second
 * place to forget. What a raise means is written down in `ARCHITECTURE.md`
 * §7.
 */

import { RELAY_REVISION } from '@sqowe/remote-protocol/envelope';

/**
 * The relay's version, in semver.
 *
 * Independent of the version of `@sqowe/remote-protocol` and of the wire
 * revision: the relay is a deployment, the package is a library, and the
 * revision says what the wire speaks.
 */
export const RELAY_VERSION = '0.2.0';

/**
 * The path both targets answer with {@link versionReport}.
 *
 * Matched exactly, so the loader's own record — the file `loader/VERSION`,
 * which is a public URL like every file of that directory — stays reachable
 * at `/VERSION`.
 */
export const RELAY_VERSION_PATH = '/version';

/** The file `npm run copy:loader` writes into the loader directory. */
export const LOADER_VERSION_FILE = 'VERSION';

/** What the report says about the loader when the relay cannot tell. */
export const LOADER_VERSION_UNKNOWN = 'unknown';

/** What a relay says about itself at {@link RELAY_VERSION_PATH}. */
export interface RelayVersionReport {
  /** The relay's own version ({@link RELAY_VERSION}). */
  relay: string;
  /** The loader this relay serves, or `'unknown'`. */
  loader: string;
  /** The wire revision the relay speaks (`RELAY_REVISION` of the envelope). */
  revision: number;
}

/**
 * The loader's version, read out of the record `npm run copy:loader` writes.
 *
 * The record's first line is `loader <version>`; the lines after it say when
 * it was installed and which files came with it, and are not this function's
 * business. The line is read **strictly**: a record that is not in that form
 * says nothing, and a relay that cannot tell what it serves says so
 * (`'unknown'`) rather than repeat something it half understood.
 */
export function parseLoaderVersion(record: string): string {
  const firstLine = record.split('\n', 1)[0]?.trim() ?? '';
  const match = /^loader\s+(\S+)$/.exec(firstLine);
  return match?.[1] ?? LOADER_VERSION_UNKNOWN;
}

/** The report for a relay that serves the loader of this version. */
export function versionReport(loader: string): RelayVersionReport {
  return { relay: RELAY_VERSION, loader, revision: RELAY_REVISION };
}
