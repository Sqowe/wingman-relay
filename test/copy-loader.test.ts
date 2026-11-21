/**
 * The loader copy's own tests.
 *
 * The copy installs the phone's page into the relay — the one part of the
 * system that is built somewhere else and shipped here. A copy that is
 * wrong in a small way breaks the phone's page, so the rules are tested:
 * what is copied, what is not, what happens when the source is incomplete,
 * and what happens when the installation itself fails.
 */

import { describe, expect, it, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as fsModule from 'node:fs';
import { spawn } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  REAL_FS,
  REQUIRED_LOADER_FILES,
  copyLoader,
  main,
  missingFiles,
  pathsOverlap,
  readVersion,
  releaseLock,
  takeLock,
} from '../scripts/copy-loader.js';

/** The directories the tests made, removed when the test is done. */
const temporary: string[] = [];

afterEach(() => {
  while (temporary.length > 0) {
    const dir = temporary.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A directory in the temporary area, removed when the test is done. */
function tempDir(name: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `wingman-relay-${name}-`));
  temporary.push(dir);
  return dir;
}

/**
 * The process id of a process that is not there any more.
 *
 * A child that has exited is the portable way to get one: no hard-coded
 * process id, and no assumption about which one always exists.
 */
async function deadPid(): Promise<string> {
  const child = spawn(process.execPath, ['--eval', '0'], { stdio: 'ignore' });
  await new Promise((resolve) => child.on('close', resolve));
  return String(child.pid);
}

/**
 * A process that is alive right now.
 *
 * A child that is still running is the portable way to get one: no
 * hard-coded process id, and no assumption about which one always exists.
 */
async function livePid(): Promise<{ pid: string; stop: () => void }> {
  const child = spawn(process.execPath, ['--eval', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  return { pid: String(child.pid), stop: () => child.kill() };
}

/** A lock as an installation that is not running leaves it. */
function lockHeldBy(dir: string, pid: string): void {
  const lock = path.join(dir, '.loader.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), `${pid}\n2026-11-21T10:00:00Z\n`, 'utf8');
}

/** A built loader: every file the relay needs. */
function builtLoader(dir: string, extra: Record<string, string> = {}): string {
  fs.mkdirSync(dir, { recursive: true });
  for (const file of REQUIRED_LOADER_FILES) {
    fs.writeFileSync(path.join(dir, file), `content of ${file}\n`, 'utf8');
  }
  for (const [file, content] of Object.entries(extra)) {
    fs.writeFileSync(path.join(dir, file), content, 'utf8');
  }
  return dir;
}

describe('the loader copy', () => {
  it('copies the loader into the relay', () => {
    const source = builtLoader(tempDir('source'));
    const destination = tempDir('destination');

    const result = copyLoader({ source, destination, now: new Date('2026-11-21T10:00:00Z') });
    expect(result.ok).toBe(true);
    expect(result.copied.sort()).toEqual([...REQUIRED_LOADER_FILES].sort());

    for (const file of REQUIRED_LOADER_FILES) {
      expect(fs.existsSync(path.join(destination, file))).toBe(true);
    }
  });

  it('records what was installed', () => {
    const source = builtLoader(tempDir('source'), { 'version.txt': '1.2.0\n' });
    const destination = tempDir('destination');

    const result = copyLoader({ source, destination, now: new Date('2026-11-21T10:00:00Z') });
    expect(result.version).toBe('1.2.0');

    const recorded = fs.readFileSync(path.join(destination, 'VERSION'), 'utf8');
    expect(recorded).toContain('1.2.0');
    expect(recorded).toContain('2026-11-21');
    // The record names the files, so an operator can tell what is served.
    expect(recorded).toContain('index.html');
  });

  it('takes the version from the command line when the source has none', () => {
    const source = builtLoader(tempDir('source'));
    const destination = tempDir('destination');

    const result = copyLoader({ source, destination, version: '9.9.9' });
    expect(result.version).toBe('9.9.9');
  });

  it('does not copy a file the loader does not have', () => {
    const source = builtLoader(tempDir('source'), { 'notes.txt': 'stray' });
    const destination = tempDir('destination');

    copyLoader({ source, destination });
    expect(fs.existsSync(path.join(destination, 'notes.txt'))).toBe(false);
  });

  it('removes the files of an older loader', () => {
    const source = builtLoader(tempDir('source'));
    const destination = tempDir('destination');
    fs.writeFileSync(path.join(destination, 'icon-1024.png'), 'from an older loader', 'utf8');
    fs.writeFileSync(path.join(destination, 'README.md'), 'not the loader', 'utf8');

    const result = copyLoader({ source, destination });
    expect(result.removed).toEqual(['icon-1024.png']);
    expect(fs.existsSync(path.join(destination, 'icon-1024.png'))).toBe(false);
    // The repository's own note about the directory stays.
    expect(fs.existsSync(path.join(destination, 'README.md'))).toBe(true);
  });

  it('refuses an incomplete loader and copies nothing', () => {
    const source = builtLoader(tempDir('source'));
    fs.rmSync(path.join(source, 'sw.js'));
    const destination = tempDir('destination');

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    expect(result.missing).toEqual(['sw.js']);
    expect(result.reason).toContain('incomplete');
    // Nothing was installed — a half-copied loader would break the page.
    expect(fs.existsSync(path.join(destination, 'index.html'))).toBe(false);
    expect(fs.existsSync(path.join(destination, 'VERSION'))).toBe(false);
  });

  it('refuses a loader with an empty file', () => {
    const source = builtLoader(tempDir('source'));
    fs.writeFileSync(path.join(source, 'loader.js'), '', 'utf8');
    const destination = tempDir('destination');

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    expect(result.missing).toEqual(['loader.js']);
  });

  it('refuses a source that was never built', () => {
    const destination = tempDir('destination');
    const result = copyLoader({ source: path.join(tempDir('elsewhere'), 'never-built'), destination });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('was not built');
  });

  it('refuses a source that overlaps the destination', () => {
    const destination = tempDir('destination');
    // The source inside the destination: the installation would delete the
    // very files it reads.
    const source = path.join(destination, 'new-build');
    builtLoader(source);

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('overlap');
    // The source is untouched.
    expect(fs.existsSync(path.join(source, 'loader.js'))).toBe(true);
  });

  it('refuses the destination as its own source', () => {
    const destination = tempDir('destination');
    builtLoader(destination);

    const result = copyLoader({ source: destination, destination });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('overlap');
  });

  it('leaves the old loader alone when the staging fails', () => {
    // The staging and the backup are siblings of the destination, so both
    // the source and the destination live in a sandbox that is removed.
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    fs.mkdirSync(destination, { recursive: true });
    // An installation that is already there.
    fs.writeFileSync(path.join(destination, 'index.html'), 'the old loader', 'utf8');
    fs.writeFileSync(path.join(destination, 'VERSION'), 'loader 0.9.0\n', 'utf8');

    // The copy of the third file fails: the staging never completes.
    let copied = 0;
    const result = copyLoader({
      source,
      destination,
      fs: {
        copyFile: (from, to) => {
          copied++;
          if (copied === 3) throw new Error('the copy failed');
          fsModule.copyFileSync(from, to);
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('could not be staged');
    // The relay still serves what it served before.
    expect(fs.readFileSync(path.join(destination, 'index.html'), 'utf8')).toBe('the old loader');
    expect(fs.readFileSync(path.join(destination, 'VERSION'), 'utf8')).toContain('0.9.0');
    // And the staging was cleaned up.
    const leftovers = fs
      .readdirSync(path.dirname(destination))
      .filter((name) => name.includes(`.${path.basename(destination)}.staging`));
    expect(leftovers).toEqual([]);
  });

  it('refuses a destination that is not a directory', () => {
    const source = builtLoader(tempDir('source'));
    const destination = path.join(tempDir('elsewhere'), 'loader');
    fs.writeFileSync(destination, 'not a directory', 'utf8');

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('not a directory');
    // Nothing was touched.
    expect(fs.readFileSync(destination, 'utf8')).toBe('not a directory');
  });

  it('refuses an unknown option', () => {
    const exit = main(['--nonsense', 'value'], { destination: tempDir('destination') });
    expect(exit).toBe(1);
  });

  it('refuses an option without a value', () => {
    const exit = main(['--from'], { destination: tempDir('destination') });
    expect(exit).toBe(1);
  });

  it('puts the old loader back when the swap fails', () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    fs.mkdirSync(destination, { recursive: true });
    fs.writeFileSync(path.join(destination, 'index.html'), 'the old loader', 'utf8');

    let renames = 0;
    const result = copyLoader({
      source,
      destination,
      fs: {
        rename: (from, to) => {
          renames++;
          // The first rename moves the old loader aside, the second one fails.
          if (renames === 2) throw new Error('the swap failed');
          fsModule.renameSync(from, to);
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('could not be put in place');
    // The old loader is back where it was.
    expect(fs.readFileSync(path.join(destination, 'index.html'), 'utf8')).toBe('the old loader');
  });

  it('says where the previous loader is when the rollback fails', () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    fs.mkdirSync(destination, { recursive: true });
    fs.writeFileSync(path.join(destination, 'index.html'), 'the old loader', 'utf8');

    let renames = 0;
    const result = copyLoader({
      source,
      destination,
      fs: {
        rename: (from, to) => {
          renames++;
          // Both the swap and the rollback fail.
          if (renames >= 2) throw new Error('the rename failed');
          fsModule.renameSync(from, to);
        },
      },
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('could not be put back');
    expect(result.reason).toContain('.previous');
  });

  it('keeps the new loader when the old one cannot be removed', () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    fs.mkdirSync(destination, { recursive: true });
    fs.writeFileSync(path.join(destination, 'index.html'), 'the old loader', 'utf8');

    const result = copyLoader({
      source,
      destination,
      fs: {
        remove: (target) => {
          // The removal of the backup fails; the removal of the staging works.
          if (target.includes('.previous')) throw new Error('the removal failed');
          fsModule.rmSync(target, { recursive: true, force: true });
        },
      },
    });

    // The installation succeeded — the new loader is live.
    expect(result.ok).toBe(true);
    expect(result.warning).toContain('could not be removed');
    expect(fs.readFileSync(path.join(destination, 'index.html'), 'utf8')).toContain('index.html');
  });

  it('leaves no staging directory behind', () => {
    const source = builtLoader(tempDir('source'));
    const destination = tempDir('destination');
    fs.mkdirSync(path.join(destination, 'icon-1024.png'), { recursive: true });

    copyLoader({ source, destination });
    const leftovers = fs
      .readdirSync(path.dirname(destination))
      .filter(
        (name) =>
          name.includes(`.${path.basename(destination)}.staging`) ||
          name.includes(`.${path.basename(destination)}.previous`),
      );
    expect(leftovers).toEqual([]);
  });

  it('names the files the source is missing', () => {
    const source = builtLoader(tempDir('source'));
    fs.rmSync(path.join(source, 'icon-512.png'));
    expect(missingFiles(source)).toEqual(['icon-512.png']);
  });

  it('reads the version the source states', () => {
    const source = builtLoader(tempDir('source'), { 'version.txt': ' 2.0.0 \n' });
    expect(readVersion(source)).toBe('2.0.0');
    expect(readVersion(source, 'fallback')).toBe('2.0.0');
    expect(readVersion(tempDir('empty'), 'fallback')).toBe('fallback');
  });

  it('refuses a child whose name begins with two dots', () => {
    const destination = tempDir('destination');
    // `..build` is inside the destination, not above it.
    const source = path.join(destination, '..build');
    builtLoader(source);

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('overlap');
    // The source is untouched.
    expect(fs.existsSync(path.join(source, 'loader.js'))).toBe(true);
  });

  it('puts the loader back when a previous swap was interrupted', () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // A swap that was cut short: the loader is under a backup name and the
    // path itself is gone.
    const backup = path.join(sandbox, '.loader.previous.abcdef');
    fs.mkdirSync(backup);
    fs.writeFileSync(path.join(backup, 'index.html'), 'the old loader', 'utf8');

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(true);
    expect(result.warning).toContain('recovered');
    // The backup was used, and the new loader is in place.
    expect(fs.existsSync(backup)).toBe(false);
    expect(fs.existsSync(path.join(destination, 'index.html'))).toBe(true);
  });

  it('refuses to run while another installation is running', () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // The lock of an installation that is still running: this very process.
    lockHeldBy(sandbox, String(process.pid));

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('another installation is running');
  });

  it('refuses to take over the lock of an installation that is gone', async () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // The lock of an installation that was cut short: a process that is
    // not there any more.
    lockHeldBy(sandbox, await deadPid());

    const result = copyLoader({ source, destination });
    // The lock is not taken over automatically: taking a lock over means
    // moving it aside for a moment, and in that moment somebody else could
    // take it — then two installers would believe they hold it.
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('no longer running');
    // The instruction is not a shell command: a checkout path may hold
    // anything, and an operator pastes it verbatim.
    expect(result.reason).not.toContain('rm -rf');
    // And the lock is still where it was.
    expect(fsModule.existsSync(path.join(sandbox, '.loader.lock'))).toBe(true);
  });

  it('does not recover a loader when the lock cannot be read', async () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // A lock whose owner cannot be read: nobody can say whose it is.
    fsModule.mkdirSync(path.join(sandbox, '.loader.lock'));
    const backup = path.join(sandbox, '.loader.previous.0000000000001-aaa');
    fsModule.mkdirSync(backup);
    fsModule.writeFileSync(path.join(backup, 'index.html'), 'the old loader', 'utf8');

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    // The recovery fails closed: the loader is not moved while it is not
    // known whether an installation is running.
    expect(result.warning).toContain('could not be recovered');
    expect(fsModule.existsSync(destination)).toBe(false);
    expect(fsModule.existsSync(path.join(backup, 'index.html'))).toBe(true);
  });

  it('leaves the recovery to an installation that is running', async () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // Another installation holds the lock, and the destination is missing
    // for a moment — it is in the middle of its swap.
    const live = await livePid();
    try {
      lockHeldBy(sandbox, live.pid);
      const backup = path.join(sandbox, '.loader.previous.0000000000001-aaa');
      fsModule.mkdirSync(backup);
      fsModule.writeFileSync(path.join(backup, 'index.html'), 'the old loader', 'utf8');

      const result = copyLoader({ source, destination });
      expect(result.ok).toBe(false);
      expect(result.reason).toContain('another installation is running');
      // The live installation's swap is not disturbed, and the reason says
      // everything there is to say.
      expect(result.warning).toBeUndefined();
      expect(fsModule.existsSync(destination)).toBe(false);
    } finally {
      live.stop();
    }
  });

  it('does not recover a loader behind a lock of the same process', async () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // A lock with this very process id, but a generation of its own: it
    // belongs to somebody else — a worker thread of the same process, say.
    lockHeldBy(sandbox, String(process.pid));
    const backup = path.join(sandbox, '.loader.previous.0000000000001-aaa');
    fsModule.mkdirSync(backup);
    fsModule.writeFileSync(path.join(backup, 'index.html'), 'the old loader', 'utf8');

    const result = copyLoader({ source, destination });
    expect(result.ok).toBe(false);
    // The lock is not ours, and its holder is alive: nothing is moved.
    expect(fsModule.existsSync(destination)).toBe(false);
    expect(fsModule.existsSync(path.join(backup, 'index.html'))).toBe(true);
  });

  it('gives up when the lock cannot record its owner', () => {
    const sandbox = tempDir('sandbox');
    const lock = path.join(sandbox, '.loader.lock');
    const outcome = takeLock(lock, {
      ...REAL_FS,
      writeFile: () => {
        throw new Error('the write failed');
      },
    });
    expect(outcome.taken).not.toBe(true);
    expect(outcome.reason).toContain('could not record its owner');
    // The lock is gone: it cannot be judged, so it is not left behind.
    expect(fsModule.existsSync(lock)).toBe(false);
  });

  it('says so when the lock cannot be cleaned up either', () => {
    const sandbox = tempDir('sandbox');
    const lock = path.join(sandbox, '.loader.lock');
    const outcome = takeLock(lock, {
      ...REAL_FS,
      writeFile: () => {
        throw new Error('the write failed');
      },
      remove: () => {
        throw new Error('the removal failed');
      },
    });
    expect(outcome.taken).not.toBe(true);
    expect(outcome.reason).toContain('could not record its owner');
    expect(outcome.reason).toContain('could not be removed');
  });

  it('never moves a lock it does not own', async () => {
    const sandbox = tempDir('sandbox');
    const lock = path.join(sandbox, '.loader.lock');
    lockHeldBy(sandbox, await deadPid());

    let renamed = false;
    const outcome = takeLock(lock, {
      ...REAL_FS,
      rename: (from: string, to: string) => {
        renamed = true;
        fsModule.renameSync(from, to);
      },
    });

    expect(outcome.taken).not.toBe(true);
    expect(renamed).toBe(false);
    expect(fsModule.existsSync(lock)).toBe(true);
  });

  it('does not remove a lock whose owner cannot be read', () => {
    const sandbox = tempDir('sandbox');
    const lock = path.join(sandbox, '.loader.lock');
    fsModule.mkdirSync(lock);
    // The owner file is missing: nobody can say whose lock this is.
    releaseLock(lock, 'some-generation');
    expect(fsModule.existsSync(lock)).toBe(true);
  });

  it('does not remove a lock that was taken over', () => {
    const sandbox = tempDir('sandbox');
    const lock = path.join(sandbox, '.loader.lock');
    fsModule.mkdirSync(lock);
    // The same process, but a different lock: the old installation must
    // not remove the new one's lock.
    fsModule.writeFileSync(path.join(lock, 'owner'), `${process.pid}\nnew-generation\n`, 'utf8');
    releaseLock(lock, 'old-generation');
    expect(fsModule.existsSync(lock)).toBe(true);
  });

  it('recovers a loader left behind by a crash', async () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // A crash between the two renames of a swap: the lock is there, the
    // loader is under a backup name and the path is gone.
    lockHeldBy(sandbox, await deadPid());
    const backup = path.join(sandbox, '.loader.previous.0000000000001-aaa');
    fsModule.mkdirSync(backup);
    fsModule.writeFileSync(path.join(backup, 'index.html'), 'the old loader', 'utf8');

    const result = copyLoader({ source, destination });
    // The installation itself is refused — the stale lock is the
    // operator's to remove — but the loader is back, which is what matters
    // for the relay.
    expect(result.ok).toBe(false);
    expect(result.warning).toContain('recovered');
    expect(fsModule.readFileSync(path.join(destination, 'index.html'), 'utf8')).toBe(
      'the old loader',
    );
  });

  it('says both things when a recovery and a leftover happen at once', () => {
    const sandbox = tempDir('sandbox');
    const source = builtLoader(path.join(sandbox, 'source'));
    const destination = path.join(sandbox, 'loader');
    // A swap that was cut short: the loader is under a backup name.
    const backup = path.join(sandbox, '.loader.previous.0000000000001-aaa');
    fsModule.mkdirSync(backup);
    fsModule.writeFileSync(path.join(backup, 'index.html'), 'the old loader', 'utf8');

    const result = copyLoader({
      source,
      destination,
      fs: {
        remove: (target) => {
          // The removal of the backup fails; everything else works.
          if (target.includes('.previous')) throw new Error('the removal failed');
          fsModule.rmSync(target, { recursive: true, force: true });
        },
      },
    });

    expect(result.ok).toBe(true);
    // Both the recovery and the leftover are said: neither hides the other.
    expect(result.warning).toContain('recovered');
    expect(result.warning).toContain('could not be removed');
  });

  it('knows when two paths overlap', () => {
    const dir = tempDir('paths');
    expect(pathsOverlap(dir, dir)).toBe(true);
    expect(pathsOverlap(path.join(dir, 'a'), dir)).toBe(true);
    expect(pathsOverlap(dir, path.join(dir, 'a'))).toBe(true);
    expect(pathsOverlap(path.join(dir, '..build'), dir)).toBe(true);
    expect(pathsOverlap(dir, tempDir('other'))).toBe(false);
  });

  it('runs from the command line', () => {
    const source = builtLoader(tempDir('source'), { 'version.txt': '3.1.4\n' });
    const destination = tempDir('destination');

    // The command line takes the source and the version; the destination is
    // given separately, so the test never touches the repository's own
    // loader directory.
    const exit = main(['--from', source, '--version', 'ignored'], { destination });

    expect(exit).toBe(0);
    for (const file of REQUIRED_LOADER_FILES) {
      expect(fs.existsSync(path.join(destination, file))).toBe(true);
    }
    // The version the source states wins over the one on the command line.
    expect(fs.readFileSync(path.join(destination, 'VERSION'), 'utf8')).toContain('3.1.4');
  });

  it('reports a failure on the command line', () => {
    const exit = main(['--from', path.join(tempDir('nowhere'), 'never-built')], {
      destination: tempDir('destination'),
    });
    expect(exit).toBe(1);
  });
});
