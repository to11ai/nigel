import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

// The engine never writes a request to a model, so no package.json of the
// workspace depends on a model SDK (see "Code" in AGENTS.md).

const root = join(import.meta.dirname, '../../../..')

// @agentclientprotocol/claude-agent-acp is not in this list: it is a harness.
const modelSdks: ReadonlyArray<string> = [
  '@anthropic-ai/sdk',
  '@anthropic-ai/claude-agent-sdk',
  '@anthropic-ai/bedrock-sdk',
  '@anthropic-ai/vertex-sdk',
  'openai',
  '@openai/agents',
  'ai',
  '@google/genai',
  '@google/generative-ai',
  '@google-cloud/vertexai',
  '@mistralai/mistralai',
  'cohere-ai',
  'groq-sdk',
  'ollama',
  '@aws-sdk/client-bedrock-runtime',
  'langchain',
]

// Every package under these: the AI SDK providers, LangChain, and the
// provider packages of Effect.
const modelSdkPrefixes: ReadonlyArray<string> = [
  '@ai-sdk/',
  '@langchain/',
  '@effect/ai-',
]

const isModelSdk = (name: string): boolean =>
  modelSdks.includes(name) ||
  modelSdkPrefixes.some((prefix) => name.startsWith(prefix))

const sections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

const modelSdkViolations = (text: string): ReadonlyArray<string> => {
  const manifest: Record<string, unknown> = JSON.parse(text)
  return sections.flatMap((section) =>
    Object.keys(Object(manifest[section]))
      .filter(isModelSdk)
      .map(
        (name) =>
          `${section}: ${name} is a model SDK; the engine never writes a request to a model`,
      ),
  )
}

describe('the matcher for model SDKs', () => {
  test.each([
    '@anthropic-ai/sdk',
    '@anthropic-ai/claude-agent-sdk',
    '@anthropic-ai/bedrock-sdk',
    '@anthropic-ai/vertex-sdk',
    'openai',
    '@openai/agents',
    'ai',
    '@ai-sdk/openai',
    '@ai-sdk/anthropic',
    '@google/genai',
    '@google/generative-ai',
    '@google-cloud/vertexai',
    '@mistralai/mistralai',
    'cohere-ai',
    'groq-sdk',
    'ollama',
    '@aws-sdk/client-bedrock-runtime',
    'langchain',
    '@langchain/core',
    '@langchain/openai',
    '@effect/ai-openai',
    '@effect/ai-anthropic',
  ])('refuses %s', (name) => {
    expect(isModelSdk(name)).toBe(true)
  })

  test.each([
    'effect',
    '@effect/vitest',
    '@effect/tsgo',
    '@effect/platform',
    '@agentclientprotocol/claude-agent-acp',
    'openai-schema-tools',
    'aid',
    'ai-utils',
    '@ai-sdk-tools/x',
    'langchain-lite',
    '@aws-sdk/client-s3',
    '@google/maps',
    'pg',
  ])('lets %s pass', (name) => {
    expect(isModelSdk(name)).toBe(false)
  })

  test('looks at every section of a manifest', () => {
    const manifest = {
      dependencies: { effect: '^4.1.7', openai: '^6.0.0' },
      devDependencies: { '@langchain/core': '^1.0.0' },
      optionalDependencies: { ollama: '^1.0.0' },
      peerDependencies: { ai: '^6.0.0' },
    }
    expect(modelSdkViolations(JSON.stringify(manifest))).toEqual([
      'dependencies: openai is a model SDK; the engine never writes a request to a model',
      'devDependencies: @langchain/core is a model SDK; the engine never writes a request to a model',
      'optionalDependencies: ollama is a model SDK; the engine never writes a request to a model',
      'peerDependencies: ai is a model SDK; the engine never writes a request to a model',
    ])
  })
})

// Every manifest of the workspace: the root one and each under packages/*.
// install-rules.test.ts keeps `packages` in pnpm-workspace.yaml at packages/*.
const manifests = (): ReadonlyArray<string> => [
  'package.json',
  ...readdirSync(join(root, 'packages'))
    .map((name) => `packages/${name}/package.json`)
    .filter((file) => existsSync(join(root, file))),
]

test('no package.json of the workspace depends on a model SDK', () => {
  const files = manifests()
  expect(files, 'the guard reads the root manifest and the engine').toEqual(
    expect.arrayContaining(['package.json', 'packages/engine/package.json']),
  )
  const violations = files.flatMap((file) =>
    modelSdkViolations(readFileSync(join(root, file), 'utf8')).map(
      (rule) => `${file}: ${rule}`,
    ),
  )
  expect(violations).toEqual([])
})
