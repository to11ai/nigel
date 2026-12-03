import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globalSetup: ['test/setup/postgres.ts'],
    testTimeout: 20000,
    include: ['test/**/*.test.ts'],
    // The tests under test/live start a real harness. A normal run leaves
    // them out; a run with NIGEL_LIVE=1 that names the folder includes them.
    exclude: process.env.NIGEL_LIVE === '1' ? [] : ['test/live/**'],
  },
})
