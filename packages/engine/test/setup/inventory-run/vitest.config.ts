import { defineConfig } from 'vitest/config'
import type { Reporter } from 'vitest/node'
import engine from '../../../vitest.config.ts'

export default defineConfig((env) => {
  const reporters = engine(env).test?.reporters
  if (!Array.isArray(reporters)) throw new Error('Expected engine reporters')
  // Change only the selection reported to the guard. Vitest still runs one file.
  const selection: Reporter = {
    onTestRunStart(files) {
      if (!Array.isArray(files) || files.length !== 1)
        throw new Error('Expected one file')
      switch (process.env.INVENTORY) {
        case 'repeated':
          files.push(files[0])
          break
        case 'missing':
          files.push({ moduleId: 'missing.test.ts' })
          break
        case 'unexpected':
          files.pop()
      }
    },
  }
  return {
    test: {
      cache: false,
      include: ['test/effect.test.ts'],
      reporters: [selection, ...reporters],
    },
  }
})
