import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    allowOnly: false,
    testTimeout: 30000,
    projects: [
      {
        extends: true,
        test: {
          name: 'wrapper',
          include: ['test/harness/*.acceptance.ts'],
          exclude: ['test/harness/policy.acceptance.ts'],
        },
      },
      {
        extends: true,
        test: {
          name: 'policy',
          include: ['test/harness/policy.acceptance.ts'],
          globalSetup: ['test/setup/database.ts'],
        },
      },
    ],
  },
})
