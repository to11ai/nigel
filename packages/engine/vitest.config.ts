import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['test/setup/database.ts'],
    // A file runs its tests one after the other, also those marked as
    // concurrent. Why: tests that share a test database would otherwise see
    // each other's changes half done. Files still run side by side.
    sequence: { concurrent: false },
    maxConcurrency: 1,
  },
})
