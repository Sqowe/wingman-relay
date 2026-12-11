/**
 * The loader this relay serves — the record and the files in `loader/`.
 *
 * `loader/` is the phone's page: it is built from `packages/loader` and
 * installed here by `npm run build:loader`, which writes `VERSION` — what
 * was installed and when. An operator reads that record when a phone says
 * "update your relay", so it has to name the version the loader package
 * states: `LOADER_VERSION` is the number the page sends to the host, and
 * the host compares it with what it needs.
 *
 * The install command's own rules are tested in `copy-loader.test.ts`, on
 * temporary directories; this file looks at the real one, so that a loader
 * installed from somewhere else — or a version raised without installing —
 * fails here rather than on a phone. What it cannot see is the bundle's own
 * number: that is in the built `loader.js`, which a test does not build.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { REQUIRED_LOADER_FILES } from '../scripts/copy-loader.js';
import { LOADER_VERSION } from '../packages/loader/src/version.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const loaderDir = path.resolve(here, '../loader');

/** The record the install command wrote: three lines. */
const record = fs.readFileSync(path.join(loaderDir, 'VERSION'), 'utf8').split('\n');

describe('the installed loader', () => {
  it('records the version the loader package states', () => {
    expect(record[0]).toBe(`loader ${LOADER_VERSION}`);
  });

  it('names every file the relay serves', () => {
    // The third line is `files <name>, <name>, …`, sorted by the command.
    const files = record[2]?.slice('files '.length).split(', ') ?? [];
    expect(files).toEqual([...REQUIRED_LOADER_FILES].sort());
  });

  it('holds every file the relay serves, none of them empty', () => {
    for (const file of REQUIRED_LOADER_FILES) {
      const stat = fs.statSync(path.join(loaderDir, file));
      expect(stat.isFile(), file).toBe(true);
      expect(stat.size, file).toBeGreaterThan(0);
    }
  });
});
