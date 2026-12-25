import { defineConfig } from 'vitest/config'
import { journeyTags } from './limits.ts'

export default defineConfig({
  test: {
    allowOnly: false,
    tags: journeyTags,
    include: ['test/e2e/*.acceptance.ts'],
  },
})
