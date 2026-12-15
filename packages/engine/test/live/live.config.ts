import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    allowOnly: false,
    include: ['test/live/*.live.ts'],
    testTimeout: 120000,
  },
})
