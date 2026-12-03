import { expect, test } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }

const modelSdks = ['@anthropic-ai/sdk', 'openai', 'ai']

test('package.json depends on no model SDK', () => {
  const names = Object.keys({
    ...pkg.dependencies,
    ...pkg.optionalDependencies,
    ...pkg.devDependencies,
  })
  for (const sdk of modelSdks) {
    expect(names).not.toContain(sdk)
  }
})
