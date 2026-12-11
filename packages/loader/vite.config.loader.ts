import { defineConfig, type Plugin } from 'vite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { LOADER_VERSION } from './src/version.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The loader's build: `loader.js` and the page's static files, in `dist/` —
 * the directory the relay's `npm run build:loader` installs into the relay's
 * `loader/` (with `scripts/copy-loader.ts` at the repository's root).
 *
 * Two builds write the directory, because a library build has one entry:
 * this one (the loader, the static files, `version.txt`) and
 * `vite.config.sw.ts` (the service worker), which runs after it.
 */
export default defineConfig({
  publicDir: path.resolve(__dirname, 'src/static'),
  plugins: [versionFile()],
  build: {
    outDir: path.resolve(__dirname, 'dist'),
    emptyOutDir: true,
    // Safari 16.4 is the oldest the page supports (DecompressionStream,
    // Web Push on the Home Screen).
    target: ['es2020', 'safari16'],
    lib: {
      entry: path.resolve(__dirname, 'src/main.ts'),
      formats: ['iife'],
      name: 'wingmanLoaderBoot',
      fileName: () => 'loader.js',
    },
  },
});

/**
 * `version.txt` — the loader's version, read by the relay's install command
 * and written into its `VERSION` record. The number is the one the loader
 * sends in `hello`, from the same constant.
 */
function versionFile(): Plugin {
  return {
    name: 'wingman-loader-version',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'version.txt', source: `${LOADER_VERSION}\n` });
    },
  };
}
