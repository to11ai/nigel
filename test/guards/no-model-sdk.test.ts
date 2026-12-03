import { expect, test } from 'vitest'
import pkg from '../../package.json' with { type: 'json' }

// @agentclientprotocol/claude-agent-acp is not in this list: it is a harness.
const modelSdk =
  /^(@anthropic-ai\/sdk|@anthropic-ai\/claude-agent-sdk|openai|ai|@ai-sdk\/.+|@google\/genai)$/

const manifest: Partial<
  Record<
    | 'dependencies'
    | 'optionalDependencies'
    | 'devDependencies'
    | 'peerDependencies',
    Record<string, string>
  >
> = pkg

test('package.json depends on no model SDK', () => {
  const names = Object.keys({
    ...manifest.dependencies,
    ...manifest.optionalDependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
  })
  expect(names.filter((name) => modelSdk.test(name))).toEqual([])
})
