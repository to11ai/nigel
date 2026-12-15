import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    allowOnly: false,
    include: ['test/harness/*.acceptance.ts'],
    testTimeout: 30000,
  },
})
