/**
 * What each entry of the package may import.
 *
 * The package's main entry runs in a phone's browser as well as in Node, and
 * a phone UI that imports only it must bundle nothing else. Its build
 * already refuses Node's globals — it is compiled without Node's types — but
 * the types of `ws` and the other host packages are installed for the host
 * side, so a stray `import 'ws'` in a protocol module would still compile.
 * This test is the boundary: the main entry's modules import only one
 * another.
 *
 * The host side and the test tools are for Node, and may import Node and
 * their peer dependencies — and the protocol, but never the other way round.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC = path.dirname(fileURLToPath(import.meta.url));

/** The specifiers a module imports or re-exports from. */
function importsOf(file: string): string[] {
  const text = fs.readFileSync(file, 'utf8');
  const specifiers: string[] = [];
  // `import … from '…'`, `export … from '…'` and `import '…'` — over one line
  // or several; and a dynamic `import('…')`.
  const patterns = [
    /\b(?:import|export)\s[^'"]*?\sfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) specifiers.push(match[1]!);
  }
  return specifiers;
}

/** The source files of one directory, without their tests. */
function modulesIn(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'))
    .map((name) => path.join(dir, name));
}

describe('the entries of the package', () => {
  it('finds the imports it is meant to find', () => {
    // The check is only as good as its reading of the source: make sure it
    // reads the forms the modules use.
    const probe = path.join(SRC, 'remote-device-client.ts');
    expect(importsOf(probe)).toContain('./remote-crypto.js');
    expect(importsOf(path.join(SRC, 'host', 'relay-client.ts'))).toContain('ws');
  });

  it('keeps the main entry to its own modules — no platform, no npm package', () => {
    const outside: string[] = [];
    for (const file of modulesIn(SRC)) {
      for (const specifier of importsOf(file)) {
        // A module of the main entry: a sibling in `src/`, never a module of
        // the host side or the test tools.
        if (/^\.\/[\w-]+\.js$/.test(specifier)) continue;
        outside.push(`${path.basename(file)} imports ${specifier}`);
      }
    }
    expect(outside).toEqual([]);
  });

  it('keeps the host side and the test tools out of the main entry', () => {
    const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8');
    expect(index).not.toMatch(/['"]\.\/(host|testing)\//);
  });
});
