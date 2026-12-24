import { defineConfig } from 'vitest/config'
import { journeyTags } from '../e2e/limits.ts'

export default defineConfig({
  test: {
    allowOnly: false,
    disableConsoleIntercept: true,
    tags: journeyTags,
    include: ['test/crash/*.crash.ts', 'test/e2e/publication.test.ts'],
    globalSetup: ['test/setup/database.ts'],
  },
})
