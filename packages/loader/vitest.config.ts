import { defineConfig } from 'vitest/config';

// Node by default; the two tests that need a page say so in their first line
// (`// @vitest-environment jsdom`).
export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
  },
});
