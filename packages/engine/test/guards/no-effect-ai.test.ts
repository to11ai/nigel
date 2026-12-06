import { expect, test } from 'vitest'
import { filesUnder, importsOf, isCode } from './source.ts'

// Why: the engine never talks to a model. The model abstraction of Effect,
// `effect/ai`, and the provider packages `@effect/ai-*` exist to do so. The
// rule holds whatever stability Effect gives these modules.

const rule = 'code in src imports the model abstraction of Effect'

const forbidden = /^(?:effect\/ai(?:\/|$)|@effect\/ai-)/

function modelAbstractionImports(
  text: string,
): Array<{ line: number; specifier: string }> {
  return importsOf(text)
    .filter(({ specifier }) => forbidden.test(specifier))
    .map(({ line, specifier }) => ({ line, specifier }))
}

test('no code in src imports the model abstraction of Effect', async () => {
  const found: string[] = []
  for (const file of await filesUnder(['src'])) {
    if (!isCode(file.path)) continue
    for (const { line, specifier } of modelAbstractionImports(file.text)) {
      found.push(`${file.path}:${line}: ${rule}: ${specifier}`)
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its matcher, so the matcher has tests too.
test('the guard refuses each way into the model abstraction', () => {
  const text = [
    "import { LanguageModel } from 'effect/ai'",
    "import * as Chat from 'effect/ai/Chat'",
    "import type { McpServer } from 'effect/ai/McpServer'",
    "export * from 'effect/ai/Tool'",
    "const model = await import('effect/ai/LanguageModel')",
    "import { AnthropicClient } from '@effect/ai-anthropic'",
    "import * as OpenAi from '@effect/ai-openai/OpenAiLanguageModel'",
  ].join('\n')
  expect(modelAbstractionImports(text).map(({ line }) => line)).toEqual([
    1, 2, 3, 4, 5, 6, 7,
  ])
})

test('the guard allows what is not the model abstraction', () => {
  const text = [
    "import { Effect, Schema } from 'effect'",
    "import * as SqlClient from 'effect/sql/SqlClient'",
    "import * as Chat from 'effect/chat/Chat'",
    "import { it } from '@effect/vitest'",
    "import { Database } from '../ai/database.ts'",
    "const text = 'effect/ai is not for src'",
  ].join('\n')
  expect(modelAbstractionImports(text)).toEqual([])
})
