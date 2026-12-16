import { defineConfig } from 'vitest/config'

// Why one list: every new test file runs in exactly one project, even when
// it belongs to a new folder.
const pure = [
  'test/api/body.test.ts',
  'test/api/health.test.ts',
  'test/{definition,guards,harness,sandbox}/**/*.test.ts',
  'test/effect.test.ts',
  'test/engine/{digest,input}.test.ts',
  'test/local/{consent,folder}.test.ts',
  'test/runner/{blobs,plugins,tools}.test.ts',
  'test/runs/input.test.ts',
  'test/store/{canonical,cursor,defaults,event,event-types,hash,ids,input,recent,vectors}.test.ts',
]

export default defineConfig({
  test: {
    allowOnly: false,
    tags: [{ name: 'tied-time' }],
    projects: [
      { extends: true, test: { name: 'pure', include: pure } },
      {
        extends: true,
        test: {
          name: 'database',
          include: ['test/**/*.test.ts'],
          exclude: pure,
          globalSetup: ['test/setup/database.ts'],
        },
      },
    ],
    // A file runs its tests one after the other, also those marked as
    // concurrent. Why: tests that share a test database would otherwise see
    // each other's changes half done. Files still run side by side.
    sequence: { concurrent: false },
    maxConcurrency: 1,
  },
})
