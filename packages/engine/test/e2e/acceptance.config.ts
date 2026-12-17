import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: { allowOnly: false, include: ['test/e2e/*.acceptance.ts'] },
})
