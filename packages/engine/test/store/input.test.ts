import { assert, describe, it } from '@effect/vitest'
import { Cause, Effect, Exit, Result, Schema } from 'effect'
import { canonicalLimits } from '../../src/store/canonical.ts'
import {
  decodeInput,
  InputActor,
  Name,
  pointerOf,
  StoredJson,
  storeInput,
  Text,
  TextMap,
} from '../../src/store/input.ts'

// A text that the database refuses: it holds a zero character.
const zero = 'a\u0000b'

// What a decode fails with. A test that expects a fault fails here when the
// decode went through.
const faultOf = (
  schema: Schema.Codec<unknown, unknown>,
  raw: unknown,
  members?: 'exact',
) =>
  Result.match(decodeInput(schema, raw, members), {
    onSuccess: () => assert.fail('the decode went through'),
    onFailure: (fault) => fault,
  })

const passes = (schema: Schema.Codec<unknown, unknown>, raw: unknown) =>
  Result.isSuccess(decodeInput(schema, raw))

// A text inside `depth` lists.
const nested = (depth: number, text: string): unknown =>
  depth === 0 ? text : [nested(depth - 1, text)]

describe('the three types of an input', () => {
  it('a Text takes a text and refuses one with a zero character', () => {
    assert.deepStrictEqual(
      decodeInput(Text, 'Add a health check'),
      Result.succeed('Add a health check'),
    )
    assert.deepStrictEqual(faultOf(Text, zero), {
      kind: 'zero',
      path: [],
      name: false,
    })
    assert.strictEqual(faultOf(Text, 7).kind, 'shape')
  })

  it('a Name with a zero character names nothing, and says what it would name', () => {
    assert.isTrue(passes(Name.task, 'tsk_x'))
    for (const what of ['task', 'project', 'run', 'content'] as const) {
      assert.deepStrictEqual(faultOf(Name[what], zero), {
        kind: 'names_nothing',
        what,
        id: zero,
        path: [],
      })
    }
  })

  it('a StoredJson refuses a zero character in a text, at the path of the text', () => {
    assert.isTrue(passes(StoredJson, { plan: 'p', steps: ['one', 2, null] }))
    assert.deepStrictEqual(faultOf(StoredJson, { plan: zero }), {
      kind: 'zero',
      path: ['plan'],
      name: false,
    })
    assert.deepStrictEqual(faultOf(StoredJson, { by: ['alice', zero] }), {
      kind: 'zero',
      path: ['by', 1],
      name: false,
    })
    // A name that is a number is no place in a list.
    assert.deepStrictEqual(faultOf(StoredJson, { by: { 1: zero } }), {
      kind: 'zero',
      path: ['by', '1'],
      name: false,
    })
    assert.deepStrictEqual(faultOf(StoredJson, zero), {
      kind: 'zero',
      path: [],
      name: false,
    })
  })

  it('a StoredJson refuses a zero character in a name, at the path of its map', () => {
    assert.deepStrictEqual(faultOf(StoredJson, { plan: 'p', [zero]: 1 }), {
      kind: 'zero',
      path: [],
      name: true,
    })
    assert.deepStrictEqual(
      faultOf(StoredJson, { plan: { [`x${zero}`]: { deep: [zero] } } }),
      { kind: 'zero', path: ['plan'], name: true },
    )
  })

  it('a type keeps refusing after an annotation and a further check', () => {
    const described = Text.annotate({ description: 'The title of a task.' })
    const short = Text.check(Schema.isMaxLength(200))
    for (const schema of [described, short]) {
      assert.isTrue(passes(schema, 'Add a health check'))
      assert.deepStrictEqual(faultOf(schema, zero), {
        kind: 'zero',
        path: [],
        name: false,
      })
    }
    assert.strictEqual(
      faultOf(Name.run.annotate({ description: 'A run.' }), zero).kind,
      'names_nothing',
    )
  })

  it('a StoredJson looks as deep as the canonical form does, and no deeper', () => {
    const { nesting } = canonicalLimits
    assert.strictEqual(faultOf(StoredJson, nested(nesting, zero)).kind, 'zero')
    // The canonical form refuses a value that nests deeper, so nothing
    // below that level is read.
    assert.isTrue(passes(StoredJson, nested(nesting + 1, zero)))
  })
})

describe('a map of an input', () => {
  const Harnesses = TextMap(Schema.Array(Text))

  it('takes a map whose names and texts can be stored', () => {
    assert.deepStrictEqual(
      decodeInput(Harnesses, { claude: ['2.1'], codex: [] }),
      Result.succeed({ claude: ['2.1'], codex: [] }),
    )
  })

  it('refuses a name with a zero character at the path of the map, and drops none', () => {
    assert.deepStrictEqual(faultOf(Harnesses, { claude: [], [zero]: [] }), {
      kind: 'zero',
      path: [],
      name: true,
    })
    assert.deepStrictEqual(
      faultOf(Schema.Struct({ harnesses: Harnesses }), {
        harnesses: { [zero]: ['2.1'] },
      }),
      { kind: 'zero', path: ['harnesses'], name: true },
    )
  })

  it('refuses a text of a value at its path', () => {
    assert.deepStrictEqual(faultOf(Harnesses, { claude: ['2.1', zero] }), {
      kind: 'zero',
      path: ['claude', 1],
      name: false,
    })
  })
})

describe('the decode of an input', () => {
  const Move = Schema.Struct({
    task: Name.task,
    comment: Schema.optionalKey(Text),
    labels: Schema.Array(Text),
    payload: StoredJson,
    attempts: Schema.Array(Schema.Struct({ run: Name.run })),
  })
  const move = { task: 'tsk_x', labels: ['bug'], payload: 1, attempts: [] }

  it('gives the input when every text can be stored', () => {
    assert.deepStrictEqual(
      decodeInput(Move, { ...move, comment: 'Start again.' }),
      Result.succeed({ ...move, comment: 'Start again.' }),
    )
  })

  it('gives the path of the member that holds the zero character', () => {
    assert.deepStrictEqual(faultOf(Move, { ...move, comment: zero }), {
      kind: 'zero',
      path: ['comment'],
      name: false,
    })
    assert.deepStrictEqual(faultOf(Move, { ...move, labels: ['bug', zero] }), {
      kind: 'zero',
      path: ['labels', 1],
      name: false,
    })
    assert.deepStrictEqual(
      faultOf(Move, { ...move, payload: { by: { [zero]: 1 } } }),
      { kind: 'zero', path: ['payload', 'by'], name: true },
    )
  })

  it('gives what a name inside a list would name', () => {
    assert.deepStrictEqual(
      faultOf(Move, { ...move, attempts: [{ run: 'run_x' }, { run: zero }] }),
      {
        kind: 'names_nothing',
        what: 'run',
        id: zero,
        path: ['attempts', 1, 'run'],
      },
    )
  })

  it('gives the fault of a text that may also be something else', () => {
    const Answer = Schema.Struct({
      note: Schema.NullOr(Text),
      comment: Schema.optional(Text),
      value: Schema.Union([Schema.Number, Text, Schema.Null]),
      run: Schema.NullOr(Name.run),
      of: Schema.Union([
        Schema.Struct({ kind: Schema.Literal('text'), text: Text }),
        Schema.Struct({ kind: Schema.Literal('none') }),
      ]),
    })
    const answer = { note: null, value: 1, run: null, of: { kind: 'none' } }
    assert.isTrue(passes(Answer, answer))
    const ways = [
      [{ note: zero }, ['note']],
      [{ comment: zero }, ['comment']],
      [{ value: zero }, ['value']],
      [{ of: { kind: 'text', text: zero } }, ['of', 'text']],
    ] as const
    for (const [more, path] of ways) {
      assert.deepStrictEqual(faultOf(Answer, { ...answer, ...more }), {
        kind: 'zero',
        path: [...path],
        name: false,
      })
    }
    assert.deepStrictEqual(faultOf(Answer, { ...answer, run: zero }), {
      kind: 'names_nothing',
      what: 'run',
      id: zero,
      path: ['run'],
    })
  })

  it('gives the first fault in the order of the members', () => {
    assert.deepInclude(faultOf(Move, { ...move, task: zero, comment: zero }), {
      kind: 'names_nothing',
      what: 'task',
    })
  })

  it('leaves out a member that the input does not have', () => {
    assert.deepStrictEqual(
      decodeInput(Move, { ...move, summary: zero }),
      Result.succeed(move),
    )
  })

  it('names the member of a fault of the shape', () => {
    const { task: _, ...without } = move
    assert.deepInclude(faultOf(Move, without), {
      kind: 'shape',
      path: ['task'],
    })
    assert.deepInclude(faultOf(Move, { ...move, comment: 7 }), {
      kind: 'shape',
      path: ['comment'],
    })
    // A caller whose input comes from a model refuses a member that the
    // input does not have.
    assert.deepInclude(faultOf(Move, { ...move, more: 1 }, 'exact'), {
      kind: 'shape',
      path: ['more'],
    })
  })
})

describe('the path of a fault as a JSON pointer', () => {
  it('writes each key as a token, and the root as a slash', () => {
    assert.strictEqual(pointerOf([]), '/')
    assert.strictEqual(pointerOf(['by', 1, 'a/b', '~']), '/by/1/a~1b/~0')
    // A path can be stored: a zero character in a name is replaced.
    assert.strictEqual(pointerOf(['by', zero]), '/by/a\ufffdb')
  })
})

describe('a read or a change of the store that declares its input', () => {
  const alice = { kind: 'user', id: 'alice', name: 'alice' } as const
  const Removal = Schema.Struct({
    task: Name.task,
    reason: Text,
    actor: InputActor,
  })
  const removal = { task: 'tsk_x', reason: 'A token.', actor: alice }
  // Counts the runs of a body, so that a test sees that a refusal ran none.
  const counted = () => {
    const seen = { runs: 0 }
    const remove = storeInput(Removal, (input) =>
      Effect.sync(() => {
        seen.runs += 1
        return input
      }),
    )
    return { seen, remove }
  }

  it.effect('hands its body the decoded input, and keeps its schema', () =>
    Effect.gen(function* () {
      const { remove } = counted()
      assert.deepStrictEqual(yield* remove(removal), removal)
      assert.strictEqual(remove.input, Removal)
      // An actor without a name may say so with undefined, as its type allows.
      const unnamed = { ...removal, actor: { ...alice, name: undefined } }
      assert.deepStrictEqual(yield* remove(unnamed), unnamed)
    }),
  )

  it.effect('refuses a text by the name of its input, before the body', () =>
    Effect.gen(function* () {
      const { seen, remove } = counted()
      const ways = [
        ['reason', { reason: zero }],
        ['actor', { actor: { ...alice, id: zero } }],
        ['actor', { actor: { ...alice, name: zero } }],
      ] as const
      for (const [input, more] of ways) {
        assert.deepInclude(
          yield* Effect.flip(remove({ ...removal, ...more })),
          { _tag: 'UnstorableTextError', input },
          input,
        )
      }
      assert.strictEqual(seen.runs, 0)
    }),
  )

  it.effect(
    'answers that what a name with a zero character names is not there',
    () =>
      Effect.gen(function* () {
        const { seen, remove } = counted()
        assert.deepInclude(
          yield* Effect.flip(remove({ ...removal, task: zero })),
          {
            _tag: 'NotFoundError',
            what: 'task',
            id: zero,
          },
        )
        assert.strictEqual(seen.runs, 0)
      }),
  )

  it.effect(
    'keeps the arguments of a function that takes its texts one by one',
    () =>
      Effect.gen(function* () {
        const read = storeInput(
          Schema.Struct({ run: Name.run }),
          (_on: { readonly name: string }, run: string, _attempt: number) => ({
            run,
          }),
          ({ run }, on, _, attempt) =>
            Effect.succeed(`${on.name} ${run} ${attempt}`),
        )
        const on = { name: 'database' }
        assert.strictEqual(yield* read(on, 'run_x', 2), 'database run_x 2')
        assert.deepInclude(yield* Effect.flip(read(on, zero, 2)), {
          _tag: 'NotFoundError',
          what: 'run',
          id: zero,
        })
      }),
  )

  it('hides an argument that is a text from the body', () => {
    const read = storeInput(
      Schema.Struct({ run: Name.run }),
      (run: string, _attempt: number) => ({ run }),
      // @ts-expect-error the body takes the text from the decoded input
      (_input, run, attempt) => Effect.succeed(`${run.length} ${attempt}`),
    )
    assert.isFunction(read)
  })

  it.effect('lets a function answer every fault itself', () =>
    Effect.gen(function* () {
      const count = storeInput(
        Schema.Struct({ task: Name.task }),
        (task: string) => ({ task }),
        () => Effect.succeed(1),
        // A task that is not there has nothing to count.
        () => Effect.succeed(0),
      )
      assert.strictEqual(yield* count('tsk_x'), 1)
      assert.strictEqual(yield* count(zero), 0)
    }),
  )

  it('refuses to declare a text at or below a member that it does not refuse', () => {
    const body = () => Effect.void
    const declarations = [
      // A text under the name of a `Name` is no `Name`.
      [() => storeInput(Schema.Struct({ task: Text }), body), '/task'],
      [
        () =>
          storeInput(
            Schema.Struct({
              task: Name.task,
              run: Schema.Array(Schema.Struct({ note: Text })),
            }),
            body,
          ),
        '/run/*/note',
      ],
      [
        () =>
          storeInput(
            Schema.Struct({ content: Schema.NullOr(StoredJson) }),
            body,
          ),
        '/content',
      ],
      [
        () =>
          storeInput(Schema.Struct({ project: TextMap(Schema.Number) }), body),
        '/project',
      ],
    ] as const
    for (const [declare, at] of declarations) {
      assert.throws(declare, `the input holds a text at ${at}, `)
    }
  })

  it('declares a name below any member, and a text below one that it refuses', () => {
    const declared = storeInput(
      Schema.Struct({
        task: Name.task,
        run: Schema.Array(Schema.Struct({ run: Name.run })),
        reason: Schema.NullOr(Text),
        actor: InputActor,
      }),
      () => Effect.void,
    )
    assert.isFunction(declared)
  })

  it('declares any text for a function that answers every fault itself', () => {
    // `key` is no input that the store refuses, and the type check takes it.
    const declared = storeInput(
      Schema.Struct({ task: Text, key: Text }),
      (task: string, key: string) => ({ task, key }),
      () => Effect.succeed(1),
      () => Effect.succeed(0),
    )
    assert.isFunction(declared)
  })

  it.effect('treats a fault of the shape as a fault of the engine', () =>
    Effect.gen(function* () {
      const { remove } = counted()
      const exit = yield* Effect.exit(remove({ task: 'tsk_x' } as never))
      assert.isTrue(Exit.isFailure(exit) && Cause.hasDies(exit.cause))
    }),
  )
})
