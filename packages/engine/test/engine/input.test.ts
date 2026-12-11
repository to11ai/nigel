import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { ownerInput } from '../../src/engine/input.ts'
import { toolArguments } from '../../src/engine/tool-arguments.ts'
import type { ToolRun } from '../../src/engine/tools.ts'
import {
  InputActor,
  Name,
  StoredJson,
  Text,
  TextMap,
} from '../../src/store/input.ts'
import type { TaskContext } from '../../src/store/with-task.ts'

// A text that the database refuses: it holds a zero character.
const zero = 'a\u0000b'

const alice = { kind: 'user', id: 'alice', name: 'alice' } as const

describe('a change by an owner that declares its input', () => {
  const Change = Schema.Struct({
    task: Name.task,
    project: Name.project,
    title: Text,
    body: Text,
    labels: Schema.Array(Text),
    needs: Schema.Array(Text),
    stage: Text,
    comment: Schema.optionalKey(Text),
    note: Schema.optionalKey(Text),
    digest: Schema.optionalKey(Text),
    text: Schema.optionalKey(Text),
    payload: StoredJson,
    result: StoredJson,
    writer: Schema.Literals(['person', 'agent', 'unknown']),
    actor: InputActor,
  })
  const input = {
    task: 'tsk_x',
    project: 'acme/api',
    title: 'Add a health check',
    body: 'GET /health answers 200.',
    labels: ['bug'],
    needs: [],
    stage: 'plan',
    payload: { merged: true },
    result: { plan: 'p' },
    writer: 'person',
    actor: alice,
  } as const
  // Counts the runs of a body, so that a test sees that a refusal ran none.
  const counted = () => {
    const seen = { runs: 0 }
    const change = ownerInput(Change, (decoded) =>
      Effect.sync(() => {
        seen.runs += 1
        return decoded
      }),
    )
    return { seen, change }
  }

  it.effect('hands its body the decoded input', () =>
    Effect.gen(function* () {
      const { change } = counted()
      assert.deepStrictEqual(yield* change(input), input)
    }),
  )

  it.effect('refuses a text by the name of its member, before the body', () =>
    Effect.gen(function* () {
      const { seen, change } = counted()
      const ways = [
        ['title', { title: zero }],
        ['body', { body: zero }],
        ['labels', { labels: ['bug', zero] }],
        ['needs', { needs: [`${zero}#1`] }],
        ['stage', { stage: zero }],
        ['comment', { comment: zero }],
        ['note', { note: zero }],
        ['digest', { digest: zero }],
        ['text', { text: zero }],
        ['actor', { actor: { ...alice, id: zero } }],
        ['actor', { actor: { ...alice, name: zero } }],
      ] as const
      for (const [member, more] of ways) {
        assert.deepInclude(
          yield* Effect.flip(change({ ...input, ...more })),
          { _tag: 'TaskRefusedError', input: member },
          member,
        )
      }
      assert.strictEqual(seen.runs, 0)
    }),
  )

  it.effect('refuses a payload with the path of the text', () =>
    Effect.gen(function* () {
      const { change } = counted()
      const inText = yield* Effect.flip(
        change({ ...input, payload: { by: ['alice', zero] } }),
      )
      assert.deepInclude(inText, { _tag: 'TaskRefusedError', input: 'payload' })
      assert.include(inText.message, ' at /by/1 ')
      const inName = yield* Effect.flip(
        change({ ...input, payload: { by: { [zero]: 1 } } }),
      )
      assert.deepInclude(inName, { _tag: 'TaskRefusedError', input: 'payload' })
      assert.include(inName.message, ' at /by ')
    }),
  )

  it.effect('refuses a result like one that does not fit, with the path', () =>
    Effect.gen(function* () {
      const { change } = counted()
      const paths = [
        [{ plan: zero }, '/plan'],
        [{ plan: 'p', [zero]: 1 }, '/'],
        [{ 'a/b': [zero] }, '/a~1b/0'],
      ] as const
      for (const [result, path] of paths) {
        const refused = yield* Effect.flip(change({ ...input, result }))
        assert.deepInclude(refused, {
          _tag: 'TaskRefusedError',
          input: 'result',
        })
        assert.deepStrictEqual(
          'errors' in refused ? refused.errors?.map((error) => error.path) : [],
          [path],
        )
      }
    }),
  )

  it.effect(
    'answers that what a name with a zero character names is not there',
    () =>
      Effect.gen(function* () {
        const { seen, change } = counted()
        assert.deepInclude(
          yield* Effect.flip(change({ ...input, task: zero })),
          {
            _tag: 'NotFoundError',
            what: 'task',
            id: zero,
          },
        )
        assert.deepInclude(
          yield* Effect.flip(change({ ...input, project: zero })),
          { _tag: 'NotFoundError', what: 'project', id: zero },
        )
        assert.strictEqual(seen.runs, 0)
      }),
  )

  it('takes no member whose name is no input of a refusal', () => {
    const WithSummary = Schema.Struct({ task: Name.task, summary: Text })
    const TextAsWriter = Schema.Struct({ task: Name.task, writer: Text })
    // The type check refuses both, and so does the declaration.
    assert.throws(
      // @ts-expect-error `summary` is no input of TaskRefusedError
      () => ownerInput(WithSummary, () => Effect.void),
      'the input holds a text at /summary, ',
    )
    assert.throws(
      // @ts-expect-error `writer` is refused nowhere, so it holds no text
      () => ownerInput(TextAsWriter, () => Effect.void),
      'the input holds a text at /writer, ',
    )
  })

  it('refuses to declare a text that the type check cannot see', () => {
    const body = () => Effect.void
    // A text under the name of a `Name` that is no input of a refusal.
    assert.throws(
      () => ownerInput(Schema.Struct({ task: Text }), body),
      'the input holds a text at /task, ',
    )
    // A text below a member that is refused nowhere.
    assert.throws(
      () =>
        ownerInput(
          Schema.Struct({
            task: Name.task,
            shown: Schema.Struct({ note: Text }),
          }),
          body,
        ),
      'the input holds a text at /shown/note, ',
    )
    // `project` is an input of a refusal, so a text there has its answer.
    assert.isFunction(ownerInput(Schema.Struct({ project: Text }), body))
  })
})

describe('an engine tool that declares its arguments', () => {
  const sentence =
    'add_follow_up takes the arguments key, title and reason, each a text'
  const FollowUp = Schema.Struct({
    key: Text,
    title: Text,
    reason: Schema.optionalKey(Text),
    questions: Schema.optionalKey(Schema.Array(Schema.Struct({ text: Text }))),
    versions: Schema.optionalKey(TextMap(Schema.Array(Text))),
    details: Schema.optionalKey(StoredJson),
  })
  // Why no context and no run: the body of this tool reads neither.
  const context = undefined as unknown as TaskContext
  const run = undefined as unknown as ToolRun
  const counted = () => {
    const seen = { runs: 0 }
    const tool = toolArguments(FollowUp, sentence, (_context, _run, args) =>
      Effect.sync(() => {
        seen.runs += 1
        return {
          reply: { ok: true, message: `Recorded ${args.key}.` },
          appended: true,
        } as const
      }),
    )
    return { seen, tool }
  }
  const args = { key: 'flaky', title: 'The login test is flaky' }

  it.effect('hands its body the decoded arguments', () =>
    Effect.gen(function* () {
      const { tool } = counted()
      assert.deepStrictEqual(yield* tool(context, run, args), {
        reply: { ok: true, message: 'Recorded flaky.' },
        appended: true,
      })
    }),
  )

  it.effect(
    'replies to a zero character with the fault arguments and the name of the argument',
    () =>
      Effect.gen(function* () {
        const { seen, tool } = counted()
        const ways = [
          ['key', { key: zero }],
          ['reason', { reason: zero }],
          [
            'questions[1].text',
            { questions: [{ text: 'one' }, { text: zero }] },
          ],
          // Inside a JSON value, an item of a list and a name that is a
          // number are told apart.
          ['details.by[1]', { details: { by: ['alice', zero] } }],
          ['details.by.1', { details: { by: { 1: zero } } }],
        ] as const
        for (const [argument, more] of ways) {
          const outcome = yield* tool(context, run, { ...args, ...more })
          assert.deepInclude(outcome, { appended: false })
          assert.deepInclude(outcome.reply, { ok: false, fault: 'arguments' })
          assert.include(
            'message' in outcome.reply ? outcome.reply.message : '',
            `The argument ${argument} `,
          )
        }
        assert.strictEqual(seen.runs, 0)
      }),
  )

  it.effect(
    'writes a name of an argument that holds a zero character so that the reply can be stored',
    () =>
      Effect.gen(function* () {
        const { tool } = counted()
        // The name of the map and a text of its value both hold it.
        const outcome = yield* tool(context, run, {
          ...args,
          versions: { [zero]: ['2.1', zero] },
        })
        assert.deepInclude(outcome.reply, { ok: false, fault: 'arguments' })
        const message = 'message' in outcome.reply ? outcome.reply.message : ''
        assert.include(message, 'The argument versions.a\ufffdb[1] ')
        assert.notInclude(message, '\u0000')
      }),
  )

  it.effect(
    'replies to a fault of the shape with the sentence of the tool',
    () =>
      Effect.gen(function* () {
        const { seen, tool } = counted()
        const shapes = [
          { key: 'flaky' },
          { ...args, title: 7 },
          { ...args, more: 'x' },
          'flaky',
          null,
          // A fault of the shape wins over a zero character in another
          // argument, before it and after it.
          { key: zero },
          { ...args, key: zero, more: 'x' },
          { ...args, questions: [{ text: zero }, 'one'] },
        ]
        for (const shape of shapes) {
          assert.deepStrictEqual(yield* tool(context, run, shape), {
            reply: { ok: false, fault: 'arguments', message: sentence },
            appended: false,
          })
        }
        assert.strictEqual(seen.runs, 0)
      }),
  )
})
