import { expect, test } from 'vitest'
import { filesUnder, linesOf } from './source.ts'

const rule = 'code in src builds a request to a model'

const forbidden =
  /api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|\/v1\/messages|\/v1\/responses|\/chat\/completions/i

function buildsModelRequest(line: string): boolean {
  return forbidden.test(line)
}

test('no code in src builds a request to a model', async () => {
  const found: string[] = []
  for (const file of await filesUnder(['src'])) {
    for (const { line, text } of linesOf(file)) {
      if (buildsModelRequest(text)) {
        found.push(`${file.path}:${line}: ${rule}: ${text}`)
      }
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its pattern, so the pattern has tests too.
// Why the cases are written with Effect: that is how code in src sends a
// request, and the address of the model is what gives such a request away.
test('the guard refuses a line that addresses a model', () => {
  const lines = [
    "const url = 'https://api.anthropic.com/v1/messages'",
    "HttpClientRequest.post('https://api.openai.com/v1/responses')",
    "HttpClientRequest.post(base + '/v1/messages')",
    "HttpClientRequest.post(base + '/chat/completions')",
    "const path = '/v1/chat/completions'",
    "fetch('https://generativelanguage.googleapis.com/v1beta/models/' + model)",
    "Effect.tryPromise(() => fetch('https://API.ANTHROPIC.COM/v1/messages'))",
  ]
  const missed = lines.filter((line) => !buildsModelRequest(line))
  expect(missed).toEqual([])
})

test('the guard allows a line that addresses no model', () => {
  const lines = [
    "HttpClientRequest.post('/v1/runs')",
    "const route = '/v1/tasks/:id/messages/latest'",
    'const messages = yield* thread.messages',
    'Schema.Struct({ completions: Schema.Number, responses: Schema.Number })',
    "const url = 'https://api.example.com/v1/tasks'",
    '// the relay forwards what a harness wrote',
  ]
  const refused = lines.filter((line) => buildsModelRequest(line))
  expect(refused).toEqual([])
})
