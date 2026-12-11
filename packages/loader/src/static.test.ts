// @vitest-environment node
/**
 * The loader's static files — what the relay serves as they are.
 *
 * The relay's install command takes exactly six files from the build in
 * `dist/` and refuses an incomplete loader; the page's security
 * policy is in its `index.html`, because the file is the same for every
 * relay; the relay adds only the one rule a `<meta>` tag cannot carry. Both
 * are checked here on the source, so that a change that would break them
 * fails a test rather than a phone.
 */

import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const staticDir = path.join(here, 'static');
const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');

/** The files the relay's install command requires (scripts/copy-loader.ts at the repository's root). */
const RELAY_LOADER_FILES = [
  'icon-192.png',
  'icon-512.png',
  'index.html',
  'loader.js',
  'manifest.webmanifest',
  'sw.js',
];

/** The page's policy, directive by directive. */
function policy(): Map<string, string[]> {
  const match = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  if (!match?.[1]) throw new Error('the page has no security policy');
  const directives = new Map<string, string[]>();
  for (const part of match[1].split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives.set(name, values);
  }
  return directives;
}

describe("the loader's static files", () => {
  it('are, with the two built scripts, exactly the files the relay copies', () => {
    const files = [...readdirSync(staticDir), 'loader.js', 'sw.js'].sort();

    expect(files).toEqual(RELAY_LOADER_FILES);
  });

  it('load the loader and nothing else, from the relay', () => {
    const scripts = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
    expect(scripts).toEqual(['<script src="/loader.js" defer>']);
    // No inline script, no inline style.
    expect(html).not.toMatch(/<script>(?!\s*<\/script>)/);
    expect(html).not.toMatch(/<style\b/);
    expect(html).not.toMatch(/\sstyle="/);
  });

  it('carry a policy that allows the relay and blob: URLs, and nothing inline', () => {
    const csp = policy();

    expect(csp.get('default-src')).toEqual(["'none'"]);
    expect(csp.get('script-src')).toEqual(["'self'", 'blob:']);
    expect(csp.get('style-src')).toEqual(["'self'", 'blob:']);
    expect(csp.get('worker-src')).toEqual(["'self'"]);
    expect(csp.get('base-uri')).toEqual(["'none'"]);
    expect(csp.get('form-action')).toEqual(["'none'"]);
    for (const values of csp.values()) {
      expect(values).not.toContain("'unsafe-inline'");
      expect(values).not.toContain("'unsafe-eval'");
      expect(values).not.toContain('*');
      expect(values).not.toContain('https:');
    }
  });

  it('name a manifest whose icons are there', () => {
    expect(html).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
    const manifest = JSON.parse(readFileSync(path.join(staticDir, 'manifest.webmanifest'), 'utf8'));
    const files = readdirSync(staticDir);

    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');
    for (const icon of manifest.icons as Array<{ src: string }>) {
      expect(files).toContain(icon.src.replace(/^\//, ''));
    }
  });

  it('name the web app Sqowe Remote, on the Home Screen as well', () => {
    const manifest = JSON.parse(readFileSync(path.join(staticDir, 'manifest.webmanifest'), 'utf8'));

    expect(manifest.name).toBe('Sqowe Remote');
    expect(manifest.short_name).toBe('Sqowe Remote');
    expect(html).toContain('<title>Sqowe Remote</title>');
    expect(html).toContain('<meta name="apple-mobile-web-app-title" content="Sqowe Remote" />');
    expect(html).not.toMatch(/Wingman/);
  });

  it('have opaque icons of the sizes they say', () => {
    // An iPhone fills the transparent parts of a Home Screen icon with black.
    const manifest = JSON.parse(readFileSync(path.join(staticDir, 'manifest.webmanifest'), 'utf8'));
    for (const icon of manifest.icons as Array<{ src: string; sizes: string }>) {
      const png = readFileSync(path.join(staticDir, icon.src.replace(/^\//, '')));
      // The IHDR chunk: width and height, then bit depth and colour type.
      expect(png.subarray(1, 4).toString('latin1')).toBe('PNG');
      const width = png.readUInt32BE(16);
      const height = png.readUInt32BE(20);
      const colourType = png[25];
      expect(`${width}x${height}`, icon.src).toBe(icon.sizes);
      // 2: RGB, no alpha; 0: grey, no alpha.
      expect([0, 2], icon.src).toContain(colourType);
    }
  });
});
