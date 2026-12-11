/**
 * Install the phone's loader into this relay.
 *
 * The loader — the loader script, the web app manifest, the service worker
 * and the icons — is **built in this repository** by the workspace package
 * `packages/loader`, and installed into `loader/` with this command: it is
 * the last step of `npm run build:loader`. It installs a loader built
 * elsewhere too (`--from`). The installation is rare on purpose: the relay
 * is the one part of the system that lags behind, and the phone's UI never
 * does, because the host app delivers it through the encrypted channel.
 *
 * ## What it does
 *
 * 1. Checks that the source holds every file the relay needs, and that
 *    none of them is empty. A half-copied loader would break the phone's
 *    page, so an incomplete source is refused outright rather than
 *    installed.
 * 2. Builds the whole installation — the loader's files and the record of
 *    what was installed — in a **staging directory** next to the target.
 *    The live loader is not touched until every file is in place.
 * 3. Swaps the staged installation into place, and puts the old one back
 *    if the swap fails.
 * 4. Writes `loader/VERSION`: what was installed and when. The operator
 *    needs it when the phone says "update your relay" — that notice means
 *    the loader the relay serves is older than the host app expects.
 *
 * ## Two things worth knowing
 *
 * **The swap has a window.** A directory cannot be renamed over another
 * one, so the old loader is moved aside first and the new one moved in
 * after it. Between the two renames — two system calls, a fraction of a
 * millisecond — the loader's path does not exist, and a request in that
 * window is answered with a 404. The window is not avoidable without
 * changing the repository's layout, and it is the price of never serving
 * half of one loader and half of another.
 *
 * **An interrupted swap is recovered.** If the process dies between the two
 * renames, the previous loader is left under a backup name and the path is
 * gone. The next run finds that and puts the loader back before it does
 * anything else — even when the lock of the installation that was cut
 * short is still there.
 *
 * **The lock is never taken over.** One installation runs at a time, and
 * the lock is a directory, because creating one is atomic. A lock whose
 * holder was killed stays where it is: taking a lock over means moving it
 * aside for a moment, and in that moment somebody else could take it —
 * and then two installers would believe they hold it. The operator is told
 * how to remove it instead; the installation is rare, and the price of
 * never doing that is one command by hand.
 *
 * ## What the directory holds
 *
 * The loader's files and nothing else. A file that is not part of the
 * loader is removed — the relay serves everything in this directory, so a
 * stray file would become a URL on the public interface of the relay. The
 * repository's own `README.md` is the one exception: it is kept.
 *
 * ## Usage
 *
 * ```
 * npm run build:loader                (build packages/loader, then this)
 * npm run copy:loader                 (install packages/loader/dist as built)
 * npm run copy:loader -- --from <dir>  (install a loader built elsewhere)
 * npm run copy:loader -- --from <dir> --version 1.2.0
 * ```
 *
 * The exit code is 0 when the loader was installed, 1 when it was not.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * The files the loader is made of.
 *
 * The list is fixed rather than "whatever the source holds": the relay
 * serves every file in its loader directory, so a stray file would become
 * a URL on the public interface of the relay.
 */
export const REQUIRED_LOADER_FILES: readonly string[] = [
  'index.html',
  'loader.js',
  'manifest.webmanifest',
  'sw.js',
  'icon-192.png',
  'icon-512.png',
];

/** The files in the loader directory that are not part of the loader. */
const NOT_THE_LOADER: readonly string[] = ['README.md', 'VERSION'];

/** The outcome of the copy. */
export interface CopyLoaderResult {
  ok: boolean;
  /** The files that were installed. */
  copied: string[];
  /** The files of an older loader that were removed. */
  removed: string[];
  /** The files the source did not have. */
  missing: string[];
  /** The version that was recorded. */
  version: string;
  /** Why the copy did not happen, when it did not. */
  reason?: string;
  /** Something the operator should know, but that did not stop the copy. */
  warning?: string;
}

/** The file operations, injectable so that the failures can be tested. */
export interface LoaderFs {
  mkdir: (dir: string) => void;
  rename: (from: string, to: string) => void;
  remove: (target: string) => void;
  copyFile: (from: string, to: string) => void;
  writeFile: (file: string, content: string) => void;
}

/** The file operations as they really are. */
export const REAL_FS: LoaderFs = {
  // Not recursive on purpose: creating a directory that is already there
  // must **fail**, because that is how the lock excludes a second
  // installer. A recursive `mkdir` would succeed and take the lock twice.
  mkdir: (dir) => fs.mkdirSync(dir),
  rename: (from, to) => fs.renameSync(from, to),
  remove: (target) => fs.rmSync(target, { recursive: true, force: true }),
  copyFile: (from, to) => fs.copyFileSync(from, to),
  writeFile: (file, content) => fs.writeFileSync(file, content, 'utf8'),
};

/**
 * A path, resolved as far as the file system allows.
 *
 * A path that does not exist yet is resolved through its deepest existing
 * ancestor: a temporary directory under `/var` really is under `/private/var`
 * on macOS, and comparing the two forms would say that a directory is not
 * inside itself.
 */
function realPathOf(target: string): string {
  const resolved = path.resolve(target);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent === resolved) return resolved;
    return path.join(realPathOf(parent), path.basename(resolved));
  }
}

/**
 * Whether `target` is inside `directory`.
 *
 * Only a real parent traversal counts: a child whose name begins with two
 * dots — `..build` — is inside, not above.
 */
function isInside(directory: string, target: string): boolean {
  const relative = path.relative(directory, target);
  if (relative === '') return false;
  if (path.isAbsolute(relative)) return false;
  if (relative === '..') return false;
  if (relative.startsWith('..' + path.sep)) return false;
  return true;
}

/**
 * Whether two paths are the same, or one is inside the other.
 *
 * The source and the destination must not overlap: a source inside the
 * destination would be deleted by the installation — it is neither a loader
 * file nor a file of the repository.
 */
export function pathsOverlap(a: string, b: string): boolean {
  const first = realPathOf(a);
  const second = realPathOf(b);
  if (first === second) return true;
  return isInside(first, second) || isInside(second, first);
}

/** The loader's version, as the source states it. */
export function readVersion(source: string, fallback?: string): string {
  const file = path.join(source, 'version.txt');
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (text !== '') return text;
  } catch {
    // The source does not state a version — that is allowed.
  }
  return fallback ?? 'unknown';
}

/**
 * The files the source is missing, or that are empty.
 *
 * An empty file is as broken as a missing one: the loader would fail to
 * load, and the phone's page would be blank.
 */
export function missingFiles(source: string): string[] {
  const missing: string[] = [];
  for (const file of REQUIRED_LOADER_FILES) {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(path.join(source, file));
    } catch {
      missing.push(file);
      continue;
    }
    if (!stat.isFile() || stat.size === 0) missing.push(file);
  }
  return missing;
}

/** The record of what was installed. */
function versionFile(version: string, when: string, files: readonly string[]): string {
  return (
    `loader ${version}\n` +
    `installed ${when}\n` +
    `files ${[...files].sort().join(', ')}\n`
  );
}

/** A name that will not collide with anything else. */
function uniqueName(base: string): string {
  return `${base}.${randomBytes(4).toString('hex')}`;
}

/** The outcome of the installation itself. */
interface InstallOutcome {
  ok: boolean;
  copied: string[];
  removed: string[];
  version: string;
  reason?: string;
  warning?: string;
}

/**
 * Stage the installation and swap it into place.
 *
 * The live loader is only replaced once the whole installation has been
 * staged, so a failure anywhere leaves the relay serving what it served
 * before.
 */
function install(options: {
  source: string;
  destination: string;
  version: string;
  when: string;
  existing: string[];
  fileSystem: LoaderFs;
  /** Whether the lock is still this installation's. */
  lockStillOurs: () => boolean;
}): InstallOutcome {
  const { source, destination, version, when, existing } = options;
  const fileSystem = options.fileSystem;

  // The files that are in the destination and are not part of the loader:
  // they are the older loader's leftovers and go away.
  const removed = existing.filter(
    (file) => !REQUIRED_LOADER_FILES.includes(file) && !NOT_THE_LOADER.includes(file),
  );

  const parent = path.dirname(destination);
  const staging = path.join(parent, uniqueName(`.${path.basename(destination)}.staging`));
  // The name carries the time, so that the backups sort by age: the newest
  // one is the loader that was there before.
  const backup = path.join(
    parent,
    `.${path.basename(destination)}.previous.${Date.now().toString().padStart(13, '0')}-${randomBytes(3).toString('hex')}`,
  );

  // ─── Stage the whole installation ────────────────────────────────────────
  try {
    fileSystem.mkdir(staging);
    for (const file of REQUIRED_LOADER_FILES) {
      fileSystem.copyFile(path.join(source, file), path.join(staging, file));
    }
    // The repository's own note about the directory stays.
    for (const file of NOT_THE_LOADER) {
      const from = path.join(destination, file);
      if (file === 'VERSION') continue; // it is written fresh below
      if (fs.existsSync(from)) fileSystem.copyFile(from, path.join(staging, file));
    }
    fileSystem.writeFile(
      path.join(staging, 'VERSION'),
      versionFile(version, when, REQUIRED_LOADER_FILES),
    );
  } catch (err) {
    // The live loader was never touched — only the staging was.
    try {
      fileSystem.remove(staging);
    } catch {
      // The staging could not be removed either — it is a leftover, not a
      // broken installation.
    }
    return {
      ok: false,
      copied: [],
      removed: [],
      version,
      reason: `the installation could not be staged: ${String(err)}`,
    };
  }

  // ─── Swap it into place ─────────────────────────────────────────────────
  // The lock is checked once more, right before anything is moved: if
  // another installation has taken it over, this one does not touch the
  // relay at all.
  if (!options.lockStillOurs()) {
    try {
      fileSystem.remove(staging);
    } catch {
      // A leftover staging directory is litter, not a broken installation.
    }
    return {
      ok: false,
      copied: [],
      removed: [],
      version,
      reason:
        'the installation lock was taken over by another installation — ' +
        'nothing was changed',
    };
  }

  const hadDestination = fs.existsSync(destination);
  try {
    if (hadDestination) fileSystem.rename(destination, backup);
    fileSystem.rename(staging, destination);
  } catch (err) {
    // Put the old loader back: a relay that serves nothing is worse than
    // one that serves the previous loader.
    if (hadDestination && !fs.existsSync(destination) && fs.existsSync(backup)) {
      try {
        fileSystem.rename(backup, destination);
      } catch {
        // The rollback failed too — the staging is still on disk, and the
        // operator has to know it.
        return {
          ok: false,
          copied: [],
          removed: [],
          version,
          reason:
            `the installation could not be put in place (${String(err)}) and the ` +
            `previous loader could not be put back. It is at ${backup}.`,
        };
      }
    }
    try {
      fileSystem.remove(staging);
    } catch {
      // The staging could not be removed — a leftover, not a broken
      // installation.
    }
    return {
      ok: false,
      copied: [],
      removed: [],
      version,
      reason: `the installation could not be put in place: ${String(err)}`,
    };
  }

  // The new loader is live. The previous one is only a leftover now: a
  // failure to remove it must not fail the installation.
  let warning: string | undefined;
  if (hadDestination) {
    try {
      fileSystem.remove(backup);
    } catch (err) {
      warning = `the previous loader could not be removed (${backup}): ${String(err)}`;
    }
  }

  return { ok: true, copied: [...REQUIRED_LOADER_FILES], removed, version, warning };
}

/** The outcome of taking the installation lock. */
interface LockOutcome {
  /** Whether the lock was taken. */
  taken?: boolean;
  /** The generation of the lock that was taken. */
  generation?: string;
  /** Why the lock could not be taken. */
  reason?: string;
}

/** The file inside the lock directory that says who holds it. */
const LOCK_OWNER = 'owner';

/** Whether a process is alive. */
function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process is there — it belongs to somebody else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Who holds the lock. */
export interface LockOwner {
  pid: number;
  /** The generation of the lock — it changes with every new lock. */
  generation: string;
  /** Whether that somebody is still there. */
  alive: boolean;
}

/**
 * Who holds the lock, and whether that somebody is still there.
 *
 * A lock that cannot be read says nothing, and nothing is treated as
 * "somebody is there": a lock is only ever *removed* by the installation
 * that took it, and only when it is still that installation's.
 */
export function readLockOwner(lock: string): LockOwner | undefined {
  try {
    const text = fs.readFileSync(path.join(lock, LOCK_OWNER), 'utf8');
    const [pidText, generation] = text.split('\n');
    const pid = Number.parseInt(pidText ?? '', 10);
    if (!Number.isInteger(pid) || pid <= 0 || !generation) return undefined;
    return { pid, generation, alive: processIsAlive(pid) };
  } catch {
    return undefined;
  }
}

/** The lock's own generation — a new one for every lock. */
function newGeneration(): string {
  return `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

/**
 * Take the installation lock.
 *
 * One installation at a time: two of them would fight over the same
 * directory. The lock is a **directory**, because creating one is atomic:
 * exactly one installer can create it, and the other is told so.
 *
 * A lock is **never taken over automatically**. A lock whose holder was
 * killed stays where it is, and the operator is told how to remove it.
 * That is deliberate: taking a lock over means moving it aside for a
 * moment, and in that moment somebody else can take it — and then two
 * installers would believe they hold it. The installation is rare, and the
 * price of never doing that is one command by hand.
 */
export function takeLock(lock: string, fileSystem: LoaderFs = REAL_FS): LockOutcome {
  const generation = newGeneration();
  try {
    fileSystem.mkdir(lock);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== 'EEXIST') {
      // Not a concurrency problem: a permission, a missing directory, a
      // process limit. The operator has to know which.
      return { reason: `the installation lock could not be created: ${String(err)}` };
    }
    const owner = readLockOwner(lock);
    if (!owner) {
      // The lock cannot be read: fail closed. It may be an installer that
      // has just taken it and has not written its owner yet.
      return {
        reason:
          `the installation lock (${lock}) cannot be read — an installation may ` +
          'be running, or one was cut short',
      };
    }
    if (owner.alive) {
      return { reason: `another installation is running (${lock}, process ${owner.pid})` };
    }
    // The holder is gone. The lock stays: it is the operator's to remove.
    return {
      reason:
        `the lock of an installation that is no longer running is there: ` +
        `${lock} (process ${owner.pid} is gone). If no installation is running, ` +
        'delete that directory — it holds the lock and nothing else.',
    };
  }

  try {
    fileSystem.writeFile(
      path.join(lock, LOCK_OWNER),
      `${process.pid}\n${generation}\n${new Date().toISOString()}\n`,
    );
  } catch (err) {
    // The lock is ours, but it cannot say who holds it: give it up rather
    // than leave a lock nobody can judge.
    let cleaned = '';
    try {
      fileSystem.remove(lock);
    } catch (cleanupErr) {
      cleaned = ` — and the lock could not be removed either: ${String(cleanupErr)}`;
    }
    return {
      reason: `the installation lock could not record its owner: ${String(err)}${cleaned}`,
    };
  }
  return { taken: true, generation };
}

/**
 * Give the lock back.
 *
 * Only the lock of *this* installation is given back: the process id **and**
 * the generation have to match, so a lock that was taken over in the
 * meantime — or one that cannot be read — is left alone.
 */
export function releaseLock(
  lock: string,
  generation: string | undefined,
  fileSystem: LoaderFs = REAL_FS,
): void {
  try {
    const owner = readLockOwner(lock);
    if (!owner) return; // not readable — not ours to remove
    if (owner.pid !== process.pid || owner.generation !== generation) return;
    fileSystem.remove(lock);
  } catch {
    // A leftover lock is a lock the operator has to remove.
  }
}

/**
 * Install the loader.
 *
 * Nothing is copied when the source is incomplete: a loader installed
 * half-way is worse than no loader at all, because the relay would serve a
 * broken page and say nothing about it.
 */
export function copyLoader(options: {
  source: string;
  destination: string;
  version?: string;
  now?: Date;
  /** The file operations — injectable so that the failures can be tested. */
  fs?: Partial<LoaderFs>;
}): CopyLoaderResult {
  const source = path.resolve(options.source);
  const destination = path.resolve(options.destination);
  const fileSystem: LoaderFs = { ...REAL_FS, ...options.fs };

  if (pathsOverlap(source, destination)) {
    return {
      ok: false,
      copied: [],
      removed: [],
      missing: [],
      version: 'unknown',
      reason:
        `the source and the destination overlap: ${source} and ${destination} ` +
        'must be two different directories',
    };
  }

  const parent = path.dirname(destination);
  const base = path.basename(destination);
  const lock = path.join(parent, `.${base}.lock`);

  // ─── One installation at a time ──────────────────────────────────────────
  const lockOutcome = takeLock(lock, fileSystem);

  // ─── An installation that was interrupted ────────────────────────────────
  // A swap that was cut short leaves the previous loader under a backup
  // name and no loader at all. It is put back before anything else: the
  // relay has to have a loader, even when the new one cannot be installed.
  //
  // When the lock was taken, the recovery is fully serialised with the
  // installation. When it was not — a lock whose holder was killed — the
  // lock is still there, so no live installation can be holding it, and
  // the owner is read again right before the loader is put back.
  let warning: string | undefined;
  /**
   * Put the loader back after an interrupted swap.
   *
   * The lock is this installation's only when it *took* it, and only while
   * the generation still matches: a lock with the same process id but a
   * different generation belongs to somebody else.
   */
  const recover = (holdsLock: boolean): string | undefined => {
    if (fs.existsSync(destination)) return undefined;
    let orphans: string[] = [];
    try {
      orphans = fs
        .readdirSync(parent)
        .filter((name) => name.startsWith(`.${base}.previous.`))
        .sort();
    } catch (err) {
      return `the interrupted installation could not be looked for in ${parent}: ${String(err)}`;
    }
    const newest = orphans[orphans.length - 1];
    if (!newest) return undefined;
    // The owner is read again: an installation that has started since must
    // not have its swap disturbed. This installation's own lock does not
    // stop it — it holds that lock.
    //
    // The recovery **fails closed**: it happens only when this run holds
    // the lock, or when the holder is *positively* gone. A lock whose
    // owner cannot be read says nothing, and nothing is not a permission.
    const owner = readLockOwner(lock);
    const ours =
      holdsLock && owner?.pid === process.pid && owner.generation === lockOutcome.generation;
    const holderIsGone = owner !== undefined && !owner.alive;
    if (!ours && !holderIsGone) {
      if (owner?.alive) {
        // Another installation is running. Its own reason says so; there is
        // nothing to add here, and the loader is in its hands.
        return undefined;
      }
      return (
        `the interrupted installation could not be recovered: the lock ` +
        `(${lock}) cannot be read, and it is not known whether an installation ` +
        'is running'
      );
    }
    try {
      fs.renameSync(path.join(parent, newest), destination);
      return `an interrupted installation was recovered: ${newest} was put back`;
    } catch (err) {
      return `an interrupted installation was found (${newest}) and could not be recovered: ${String(err)}`;
    }
  };

  if (!lockOutcome.taken) {
    // The lock could not be taken. The loader is still put back if it is
    // missing: that is what the relay needs.
    const recovered = recover(false);
    return {
      ok: false,
      copied: [],
      removed: [],
      missing: [],
      version: 'unknown',
      reason: lockOutcome.reason ?? 'the installation lock could not be taken',
      ...(recovered ? { warning: recovered } : {}),
    };
  }
  const generation = lockOutcome.generation;

  try {
    {
      const recovered = recover(true);
      if (recovered) warning = recovered;
    }

    // ─── The source ────────────────────────────────────────────────────────
    if (!fs.existsSync(source)) {
      return {
        ok: false,
        copied: [],
        removed: [],
        missing: [...REQUIRED_LOADER_FILES],
        version: 'unknown',
        reason: `the loader was not built: ${source} does not exist`,
        ...(warning ? { warning } : {}),
      };
    }
    let sourceIsDirectory = false;
    try {
      sourceIsDirectory = fs.statSync(source).isDirectory();
    } catch (err) {
      return {
        ok: false,
        copied: [],
        removed: [],
        missing: [...REQUIRED_LOADER_FILES],
        version: 'unknown',
        reason: `the loader could not be read: ${String(err)}`,
        ...(warning ? { warning } : {}),
      };
    }
    if (!sourceIsDirectory) {
      return {
        ok: false,
        copied: [],
        removed: [],
        missing: [...REQUIRED_LOADER_FILES],
        version: 'unknown',
        reason: `the loader was not built: ${source} is not a directory`,
        ...(warning ? { warning } : {}),
      };
    }

    const missing = missingFiles(source);
    if (missing.length > 0) {
      return {
        ok: false,
        copied: [],
        removed: [],
        missing,
        version: 'unknown',
        reason:
          `the built loader is incomplete — missing: ${missing.join(', ')}. ` +
          'Build it with `npm run build:loader`.',
        ...(warning ? { warning } : {}),
      };
    }

    // The version is read before anything is written: the source may be
    // removed by the installation, and the record must not depend on it.
    const version = readVersion(source, options.version);
    const when = (options.now ?? new Date()).toISOString().slice(0, 10);

    // The files that are in the destination and are not part of the loader:
    // they are the older loader's leftovers and go away.
    let existing: string[] = [];
    if (fs.existsSync(destination)) {
      try {
        if (!fs.statSync(destination).isDirectory()) {
          return {
            ok: false,
            copied: [],
            removed: [],
            missing: [],
            version,
            reason: `the destination is not a directory: ${destination}`,
            ...(warning ? { warning } : {}),
          };
        }
        existing = fs.readdirSync(destination);
      } catch (err) {
        return {
          ok: false,
          copied: [],
          removed: [],
          missing: [],
          version,
          reason: `the destination could not be read: ${String(err)}`,
          ...(warning ? { warning } : {}),
        };
      }
    }

    const outcome = install({
      source,
      destination,
      version,
      when,
      existing,
      fileSystem,
      lockStillOurs: () => {
        const owner = readLockOwner(lock);
        return owner?.pid === process.pid && owner.generation === generation;
      },
    });

    // The warnings add up: a recovery and a leftover are both worth saying.
    const warnings = [warning, outcome.warning].filter(Boolean).join('; ');

    return {
      ok: outcome.ok,
      copied: outcome.copied,
      removed: outcome.removed,
      missing: [],
      version: outcome.version,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(warnings ? { warning: warnings } : {}),
    };
  } finally {
    releaseLock(lock, generation, fileSystem);
  }
}

/**
 * The command line: `--from <dir>` and `--version <v>`.
 *
 * Strict: an option without a value or an unknown option is refused. A
 * mistyped argument must not silently install the default source.
 */
export function parseArgs(
  argv: string[],
): { from?: string; version?: string } | { error: string } {
  const result: { from?: string; version?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    const option = argv[i];
    if (option !== '--from' && option !== '--version') {
      return { error: `unknown option: ${option}` };
    }
    const value = argv[i + 1];
    if (!value || value.startsWith('--')) {
      return { error: `${option} needs a value` };
    }
    if (option === '--from') {
      if (result.from !== undefined) return { error: '--from may be given only once' };
      result.from = value;
    } else {
      result.version = value;
    }
    i++;
  }
  return result;
}

/** Where the loader is built, when nothing is said: `packages/loader`'s build. */
export const DEFAULT_SOURCE = path.resolve(process.cwd(), 'packages/loader/dist');

/** Where the loader is served from. */
export const DEFAULT_DESTINATION = path.resolve(process.cwd(), 'loader');

/** Run the copy. */
export function main(argv: string[], options: { destination?: string } = {}): number {
  const args = parseArgs(argv);
  if ('error' in args) {
    console.error(`the loader copy cannot run: ${args.error}`);
    return 1;
  }
  const source = args.from ? path.resolve(args.from) : DEFAULT_SOURCE;
  const destination = options.destination ?? DEFAULT_DESTINATION;
  const result = copyLoader({
    source,
    destination,
    version: args.version,
  });

  if (!result.ok) {
    console.error(`the loader was not installed: ${result.reason}`);
    if (result.warning) console.warn(`  warning: ${result.warning}`);
    return 1;
  }

  console.log(`the loader was installed into ${destination}`);
  console.log(`  version: ${result.version}`);
  console.log(`  files:   ${result.copied.join(', ')}`);
  if (result.removed.length > 0) {
    console.log(`  removed: ${result.removed.join(', ')}`);
  }
  if (result.warning) {
    console.warn(`  warning: ${result.warning}`);
  }
  return 0;
}

// Run it only when the script is called directly, so the tests can import it.
const invokedDirectly =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  process.exit(main(process.argv.slice(2)));
}
