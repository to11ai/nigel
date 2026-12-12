import { assert, it } from '@effect/vitest'
import { Ajv2020 } from 'ajv/dist/2020.js'
import { Effect } from 'effect'
import { engineTools } from '../../src/engine/tools.ts'
import { ToolServer } from '../../src/runner/tools.ts'

const link = { url: 'https://example.org' }
const file = { path: 'notes.txt' }
const question = { text: 'Which port?' }
const finding = { key: 'docs', title: 'Document the port', reason: 'Missing' }

const examples = {
  get_task: {
    valid: [{}, { files: { after: 'cursor' } }],
    invalid: [
      { files: {} },
      { files: 1 },
      { files: { after: 1 } },
      { files: { after: '' } },
      { files: { after: 'cursor', extra: true } },
    ],
  },
  post_update: { valid: [{ text: 'Started' }], invalid: [{ text: 1 }] },
  ask: {
    valid: [
      { questions: [question, { ...question, to: ['alice', 'bob'] }] },
      { questions: Array(31).fill(question) },
    ],
    invalid: [
      { questions: [] },
      { questions: 'why' },
      ...[
        {},
        { text: '' },
        { text: 1 },
        { ...question, extra: true },
        ...[[], 'alice', [1], [''], ['alice', 'alice']].map((to) => ({
          ...question,
          to,
        })),
      ].map((item) => ({ questions: [item] })),
    ],
  },
  submit_result: {
    valid: [null, 0, false, '', [1], { extra: true }].map((result) => ({
      result,
    })),
    invalid: [null, [], 'result'],
  },
  add_artifact: {
    valid: [
      link,
      file,
      { ...link, title: 'Site' },
      { ...file, title: 'Notes' },
    ],
    invalid: [
      { title: 'Missing' },
      { ...link, ...file },
      { url: 'not a link' },
      { path: '' },
      { url: 1 },
      { path: false },
      { ...file, title: 1 },
    ],
  },
  add_follow_up: {
    valid: [finding],
    invalid: [
      { title: 'Docs', reason: 'Missing' },
      { key: 'docs', title: 'Docs' },
      { key: 'docs', reason: 'Missing' },
      { ...finding, key: '' },
      { ...finding, title: 1 },
      { ...finding, reason: false },
    ],
  },
  remember: {
    valid: [{ key: 'port', text: '8080' }],
    invalid: [
      { key: 'port' },
      { text: '8080' },
      { key: '', text: '8080' },
      { key: 'port', text: '' },
      { key: 1, text: '8080' },
      { key: 'port', text: 1 },
    ],
  },
}

it.effect('discovery lists every engine tool once in public order', () =>
  Effect.gen(function* () {
    const handle = yield* ToolServer.inProcess.open(() =>
      Effect.die('unexpected call'),
    )
    assert.strictEqual(handle.address, '')
    assert.strictEqual(handle.token, '')
    const names = handle.tools.map((tool) => tool.name)
    assert.deepStrictEqual(names, Object.keys(examples))
    assert.deepStrictEqual(
      names.toSorted(),
      [...Object.keys(engineTools), 'submit_result'].sort(),
    )
    const ajv = new Ajv2020()
    for (const { name, description, inputSchema } of handle.tools) {
      assert.isNotEmpty(description.trim())
      if (name === 'ask') {
        assert.match(description, /names.*to/i)
        assert.match(description, /end your turn/i)
        assert.notInclude(JSON.stringify(inputSchema), '"maxItems"')
      }
      if (name === 'add_artifact')
        assert.match(description, /link.*file.*path/i)
      if (name === 'add_follow_up')
        assert.match(description, /finding.*outside/i)
      if (name === 'remember')
        assert.match(description, /later stages.*replaces/i)
      const validate = ajv.compile(inputSchema)
      const { valid, invalid } = examples[name as keyof typeof examples]
      for (const args of valid) {
        assert.isTrue(
          validate(args),
          `${name}: ${ajv.errorsText(validate.errors)}`,
        )
        assert.isFalse(validate({ ...args, extra: true }), name)
      }
      if (name !== 'get_task') assert.isFalse(validate({}), name)
      for (const args of invalid)
        assert.isFalse(validate(args), `${name}: ${JSON.stringify(args)}`)
    }
  }),
)
