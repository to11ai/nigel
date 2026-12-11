import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { RunnerInputError } from '../../src/runs/errors.ts'
import { runnerInput } from '../../src/runs/input.ts'
import { Name, StoredJson, Text, TextMap } from '../../src/store/input.ts'

// A text that the database refuses: it holds a zero character.
const zero = 'a\u0000b'

describe('a call of a runner that declares its input', () => {
  const Call = Schema.Struct({
    run: Name.run,
    attempt: Schema.Number,
    runner: Text,
    providers: Schema.Array(Text),
    harnesses: TextMap(Schema.Array(Text)),
    key: Text,
    id: Text,
    events: Schema.Array(Schema.Struct({ type: Text, payload: StoredJson })),
    attempts: Schema.Array(Schema.Struct({ run: Name.run })),
  })
  const message = (text: string) => ({
    type: 'agent.message',
    payload: { text },
  })
  const input = {
    run: 'run_x',
    attempt: 1,
    runner: 'runner-1',
    providers: ['local'],
    harnesses: { claude: ['2.1'] },
    key: 'batch-1',
    id: 'call-1',
    events: [message('one')],
    attempts: [],
  }
  // Counts the runs of a body, so that a test sees that a refusal ran none.
  const counted = () => {
    const seen = { runs: 0 }
    const call = runnerInput(Call, (decoded) =>
      Effect.sync(() => {
        seen.runs += 1
        return decoded
      }),
    )
    return { seen, call }
  }

  it.effect('hands its body the decoded input', () =>
    Effect.gen(function* () {
      const { call } = counted()
      assert.deepStrictEqual(yield* call(input), input)
    }),
  )

  it.effect('refuses a text by the name of its input, before the body', () =>
    Effect.gen(function* () {
      const { seen, call } = counted()
      const ways = [
        ['runner', { runner: zero }],
        ['providers', { providers: ['local', zero] }],
        ['harnesses', { harnesses: { [zero]: ['2.1'] } }],
        ['harnesses', { harnesses: { claude: ['2.1', zero] } }],
        ['key', { key: zero }],
        ['id', { id: zero }],
      ] as const
      for (const [member, more] of ways) {
        const refused = yield* Effect.flip(call({ ...input, ...more }))
        assert.deepInclude(
          refused,
          { _tag: 'RunnerInputError', input: member },
          member,
        )
        assert.notProperty(refused, 'event')
      }
      assert.strictEqual(seen.runs, 0)
    }),
  )

  it.effect(
    'refuses an event of a batch by its place, with the path of the text',
    () =>
      Effect.gen(function* () {
        const { seen, call } = counted()
        const inText = yield* Effect.flip(
          call({ ...input, events: [message('one'), message(zero)] }),
        )
        assert.deepInclude(inText, {
          _tag: 'RunnerInputError',
          input: 'events',
          event: 1,
        })
        assert.include(inText.message, ' at /text ')
        const inName = yield* Effect.flip(
          call({
            ...input,
            events: [{ type: 'usage', payload: { by: { [zero]: 1 } } }],
          }),
        )
        assert.deepInclude(inName, {
          _tag: 'RunnerInputError',
          input: 'events',
          event: 0,
        })
        assert.include(inName.message, ' at /by ')
        assert.deepInclude(
          yield* Effect.flip(
            call({ ...input, events: [{ type: zero, payload: {} }] }),
          ),
          { _tag: 'RunnerInputError', input: 'events', event: 0 },
        )
        assert.strictEqual(seen.runs, 0)
      }),
  )

  it.effect(
    'answers that a run which a text with a zero character names is not there',
    () =>
      Effect.gen(function* () {
        const { seen, call } = counted()
        assert.deepInclude(yield* Effect.flip(call({ ...input, run: zero })), {
          _tag: 'NotFoundError',
          what: 'run',
          id: zero,
        })
        // A name inside a list: the run of one attempt of a heartbeat.
        assert.deepInclude(
          yield* Effect.flip(
            call({ ...input, attempts: [{ run: 'run_x' }, { run: zero }] }),
          ),
          { _tag: 'NotFoundError', what: 'run', id: zero },
        )
        assert.strictEqual(seen.runs, 0)
      }),
  )

  it.effect('checks a bound of its work before the decode', () =>
    Effect.gen(function* () {
      const seen = { runs: 0, bounds: 0 }
      const Batch = Schema.Struct({
        key: Text,
        events: Schema.Array(
          Schema.Struct({ type: Text, payload: StoredJson }),
        ),
      })
      const append = runnerInput(
        Batch,
        () =>
          Effect.sync(() => {
            seen.runs += 1
          }),
        {
          // It gets the input as the caller wrote it.
          bound: ({ events }) =>
            Effect.suspend(() => {
              seen.bounds += 1
              return events.length > 1
                ? Effect.fail(
                    new RunnerInputError({
                      input: 'events',
                      message: 'a batch holds at most 1 event',
                    }),
                  )
                : Effect.void
            }),
        },
      )
      // The bound refuses before the decode looks at a payload.
      const tooMany = yield* Effect.flip(
        append({ key: zero, events: [message(zero), message('two')] }),
      )
      assert.deepInclude(tooMany, {
        _tag: 'RunnerInputError',
        input: 'events',
      })
      assert.notProperty(tooMany, 'event')
      // Within the bound, the decode refuses.
      assert.deepInclude(
        yield* Effect.flip(append({ key: 'k', events: [message(zero)] })),
        { _tag: 'RunnerInputError', input: 'events', event: 0 },
      )
      assert.deepStrictEqual(seen, { runs: 0, bounds: 2 })
      yield* append({ key: 'k', events: [message('one')] })
      assert.deepStrictEqual(seen, { runs: 1, bounds: 3 })
    }),
  )

  it.effect('lets a call give its own answer for a fault', () =>
    Effect.gen(function* () {
      // A runner that a text with a zero character names holds no run.
      const gone = runnerInput(
        Schema.Struct({ runner: Text }),
        (runner: string) => ({ runner }),
        () => Effect.succeed('ended'),
        () => Effect.succeed('nothing to end'),
      )
      assert.strictEqual(yield* gone('runner-1'), 'ended')
      assert.strictEqual(yield* gone(zero), 'nothing to end')
    }),
  )

  it.effect(
    'hands its body the name and the arguments of a tool as they are given',
    () =>
      Effect.gen(function* () {
        const call = runnerInput(
          Schema.Struct({
            id: Text,
            tool: Schema.String,
            arguments: Schema.Unknown,
          }),
          (decoded) => Effect.succeed(decoded),
        )
        const given = { id: 'call-1', tool: zero, arguments: { text: zero } }
        assert.deepStrictEqual(yield* call(given), given)
      }),
  )

  it('takes no member whose name is no input of a refusal', () => {
    const WithLabel = Schema.Struct({ run: Name.run, label: Text })
    // The type check refuses it, and so does the declaration.
    assert.throws(
      // @ts-expect-error `label` is no input of RunnerInputError
      () => runnerInput(WithLabel, () => Effect.void),
      'the input holds a text at /label, ',
    )
  })

  it('refuses to declare a text that the type check cannot see', () => {
    const body = () => Effect.void
    // A text below a member that is refused nowhere.
    assert.throws(
      () =>
        runnerInput(
          Schema.Struct({
            attempts: Schema.Array(Schema.Struct({ note: Text })),
          }),
          body,
        ),
      'the input holds a text at /attempts/*/note, ',
    )
    // A text under the name of a `Name`.
    assert.throws(
      () => runnerInput(Schema.Struct({ run: Text }), body),
      'the input holds a text at /run, ',
    )
  })
})
