/**
 * The relay's own version — the number, the record the loader's version is
 * read out of, and the report both targets answer `/version` with.
 *
 * The first test is the point of the file: there is **one** number.
 * `RELAY_VERSION` and `package.json` have to agree, so a raise cannot be made
 * in one place and forgotten in the other.
 */

import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import { RELAY_REVISION } from '@sqowe/remote-protocol/envelope';
import {
  LOADER_VERSION_FILE,
  LOADER_VERSION_UNKNOWN,
  RELAY_VERSION,
  RELAY_VERSION_PATH,
  parseLoaderVersion,
  versionReport,
} from '../src/core/version.js';

/** The repository's own `package.json`. */
const packageJson = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
) as { version: string };

/** The record the repository carries for the loader it serves. */
const installedRecord = fs.readFileSync(
  new URL(`../loader/${LOADER_VERSION_FILE}`, import.meta.url),
  'utf8',
);

describe('the relay version', () => {
  it('is the version package.json states', () => {
    expect(RELAY_VERSION).toBe(packageJson.version);
  });

  it('is a semantic version', () => {
    expect(RELAY_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('is answered at a path of its own, so the loader record stays reachable', () => {
    // The loader's record is the file `VERSION` in the loader directory, and
    // every file there is a public URL — `/VERSION` must keep answering it.
    expect(RELAY_VERSION_PATH).toBe('/version');
    expect(RELAY_VERSION_PATH).not.toBe(`/${LOADER_VERSION_FILE}`);
  });
});

describe('the loader version, read out of its record', () => {
  it('reads the version from the first line, and ignores the rest', () => {
    expect(
      parseLoaderVersion('loader 3\ninstalled 2026-12-12\nfiles index.html, loader.js\n'),
    ).toBe('3');
    expect(parseLoaderVersion('loader 1.2.0\n')).toBe('1.2.0');
    expect(parseLoaderVersion('loader 3')).toBe('3');
    // What `copy-loader` writes when the source states no version.
    expect(parseLoaderVersion('loader unknown\ninstalled 2026-12-12\n')).toBe(
      LOADER_VERSION_UNKNOWN,
    );
  });

  it('tolerates the whitespace a record may carry', () => {
    expect(parseLoaderVersion('  loader 3  \r\ninstalled 2026-12-12\r\n')).toBe('3');
  });

  it('says nothing rather than half-understand a record it cannot read', () => {
    for (const record of [
      '',
      '\n',
      'installed 2026-12-12\n',
      'loader\n',
      'loader \n',
      'loader 3 4\n',
      'the loader is 3\n',
      '3\n',
    ]) {
      expect(parseLoaderVersion(record), JSON.stringify(record)).toBe(LOADER_VERSION_UNKNOWN);
    }
  });

  it('reads the record this repository carries', () => {
    expect(parseLoaderVersion(installedRecord)).not.toBe(LOADER_VERSION_UNKNOWN);
  });
});

describe('the version report', () => {
  it('says which relay this is, which loader it serves and what the wire speaks', () => {
    expect(versionReport('3')).toEqual({
      relay: RELAY_VERSION,
      loader: '3',
      revision: RELAY_REVISION,
    });
  });
});
