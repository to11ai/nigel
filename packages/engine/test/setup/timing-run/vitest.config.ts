import { defineConfig } from 'vitest/config'
import TimingReporter from '../../helpers/timing-reporter.ts'

export default defineConfig({
  test: {
    name: 'database',
    cache: false,
    root: import.meta.dirname,
    include: ['cases.ts'],
    setupFiles: ['../timing.ts'],
    reporters: [new TimingReporter(false)],
  },
})
