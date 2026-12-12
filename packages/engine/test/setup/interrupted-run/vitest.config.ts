// A test run that `test/setup/database.test.ts` starts in a child process and
// then interrupts. It starts the server as the database project does.

import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    root: import.meta.dirname,
    include: ['waits.ts'],
    globalSetup: ['../database.ts', './report.ts'],
    testTimeout: 10 * 60 * 1000,
  },
})
