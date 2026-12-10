/**
 * Write the subpath stubs beside `dist/`.
 *
 * `package.json`'s `exports` is how Node — and TypeScript under `node16`,
 * `nodenext` or `bundler` resolution — finds `@sqowe/remote-protocol/envelope`.
 * A consumer whose TypeScript still resolves modules the old way
 * (`moduleResolution: node`) does not read `exports` at all: it looks for a
 * *directory* of that name inside the package. These stubs are those
 * directories — three tiny files each, re-exporting the built module.
 *
 * They are written by the build rather than committed, so a published package
 * can never carry a stub that disagrees with `dist/`.
 *
 * Usage: node scripts/write-subpath-stubs.mjs
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The package's root — the directory that holds `package.json`. */
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The subpaths that need a directory of their own, and what each re-exports. */
const SUBPATHS = [
  { dir: 'envelope', target: '../dist/remote-envelope.js' },
  { dir: 'host', target: '../dist/host/index.js' },
  { dir: 'testing', target: '../dist/testing/index.js' },
];

for (const { dir, target } of SUBPATHS) {
  const built = path.resolve(packageRoot, dir, target);
  if (!fs.existsSync(built)) {
    console.error(
      `the subpath stub for "${dir}" cannot be written: ${built} does not exist.\n` +
        'Build the package first.',
    );
    process.exit(1);
  }

  const stubDir = path.join(packageRoot, dir);
  fs.mkdirSync(stubDir, { recursive: true });
  fs.writeFileSync(
    path.join(stubDir, 'package.json'),
    `${JSON.stringify({ type: 'module', main: './index.js', types: './index.d.ts' }, null, 2)}\n`,
  );
  const reexport = `export * from '${target}';\n`;
  fs.writeFileSync(path.join(stubDir, 'index.js'), reexport);
  fs.writeFileSync(path.join(stubDir, 'index.d.ts'), reexport);
  console.log(`wrote ${dir}/ — ${target}`);
}
