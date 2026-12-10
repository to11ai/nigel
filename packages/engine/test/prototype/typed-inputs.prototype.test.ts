// PROTOTYPE, throwaway, and never merged. It answers two questions for the
// issue of typed inputs: does a decode error of `Schema` map onto the answer
// that each way in gives today, and what does decoding a batch cost. Run it
// with `pnpm vitest run test/prototype` in packages/engine. It writes what it
// saw to /tmp/proto-typed-inputs.json.

import { writeFileSync } from 'node:fs'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Result, Schema, SchemaIssue } from 'effect'
import { TaskRefusedError } from '../../src/engine/errors.ts'
import { RunnerInputError } from '../../src/runs/errors.ts'
import {
  canonical,
  canonicalExceeds,
  zeroCharacterAt,
} from '../../src/store/canonical.ts'
import { defaults } from '../../src/store/defaults.ts'
import { eventTypeOf } from '../../src/store/event-types.ts'
import { NotFoundError } from '../../src/store/not-found.ts'

const zero = 'a\u0000b'
const refusedWords = 'holds a zero character, which nigel cannot store'

// ---------------------------------------------------------------------------
// The two types that every input is built from.

// A text that the database can hold. The brand makes a plain string no Text,
// so code inside the engine cannot hand on a text that was not decoded.
const Text = Schema.String.check(
  Schema.makeFilter((text) =>
    text.includes('\u0000') ? refusedWords : undefined,
  ),
).pipe(Schema.brand('Text'))
type Text = typeof Text.Type

// A text that names a task, a project or a run. With a zero character it
// names nothing, and the decode of its way in answers that it is not there.
const namesNothing = 'names nothing'
const Name = Schema.String.check(
  Schema.makeFilter((text) =>
    text.includes('\u0000') ? namesNothing : undefined,
  ),
)
// What each member that is a name names.
const named = { task: 'task', project: 'project', run: 'run' } as const
const notThere = (path: ReadonlyArray<PropertyKey>, raw: unknown) => {
  const member = path.findLast((key) => typeof key === 'string' && key in named)
  if (member === undefined) return undefined
  const what = named[member as keyof typeof named]
  const id = String(
    path.reduce<unknown>(
      (value, key) => (value as Record<PropertyKey, unknown>)?.[key],
      raw,
    ),
  )
  return new NotFoundError({ what, id, message: `no ${what} has the id ${id}` })
}

// A JSON value without a zero character in a text or in a name. The issue
// carries the path of the text, or of the map whose name holds it.
const pathOf = (pointer: string): ReadonlyArray<string> =>
  pointer === ''
    ? []
    : pointer
        .slice(1)
        .split('/')
        .map((token) => token.replaceAll('~1', '/').replaceAll('~0', '~'))
const StoredJson = Schema.Unknown.check(
  Schema.makeFilter((value) => {
    const found = zeroCharacterAt(value)
    return found === undefined
      ? undefined
      : {
          path: pathOf(found.at),
          issue: `${found.name ? 'a name of the map' : 'the text'} ${refusedWords}`,
        }
  }),
)

const Actor = Schema.Struct({
  kind: Schema.Literals([
    'user',
    'service',
    'agent',
    'engine',
    'runner',
    'outside',
  ]),
  id: Text,
  name: Schema.optionalKey(Text),
})
const Writer = Schema.Literals(['person', 'agent', 'unknown'])

// ---------------------------------------------------------------------------
// One decode for every way in. It gives the first fault as the path of the
// member and a message.

interface Fault {
  readonly path: ReadonlyArray<PropertyKey>
  readonly message: string
}

const format = SchemaIssue.makeFormatterStandardSchemaV1()

const decoded = <S extends Schema.Top & { readonly DecodingServices: never }>(
  schema: S,
  raw: unknown,
): Result.Result<S['Type'], Fault> => {
  const result = Schema.decodeUnknownResult(schema as never, {
    onExcessProperty: 'error',
  })(raw) as Result.Result<S['Type'], Schema.SchemaError>
  if (Result.isSuccess(result)) return Result.succeed(result.success)
  const [first] = format(result.failure.issue).issues
  return Result.fail({
    path: (first?.path ?? []) as ReadonlyArray<PropertyKey>,
    message: first?.message ?? 'the input does not fit',
  })
}

const pointer = (path: ReadonlyArray<PropertyKey>) =>
  path.length === 0
    ? '/'
    : path
        .map(
          (key) =>
            `/${String(key).replaceAll('\u0000', '\ufffd').replaceAll('~', '~0').replaceAll('/', '~1')}`,
        )
        .join('')

// ---------------------------------------------------------------------------
// A change by an owner: the first key of the path is the `input` of
// `TaskRefusedError`.

const TaskMove = Schema.Struct({
  task: Name,
  stage: Name,
  comment: Schema.optionalKey(Text),
  writer: Writer,
  actor: Actor,
})
const NewTask = Schema.Struct({
  project: Name,
  title: Text,
  body: Text,
  labels: Schema.Array(Text),
  start: Schema.optionalKey(Name),
  needs: Schema.optionalKey(Schema.Array(Name)),
  writer: Writer,
  actor: Actor,
})
const GateSignal = Schema.Struct({
  task: Name,
  gate: Name,
  digest: Schema.optionalKey(Text),
  writer: Writer,
  actor: Actor,
  board: Schema.Literals(['cli', 'api']),
  shown: Schema.Literals(['client', 'none']),
  payload: StoredJson,
})

type OwnerInput = TaskRefusedError['input']

// Why the constraint on the fields: a member of an input whose name is no
// `input` of `TaskRefusedError` fails the type check, so a new member cannot
// be added without a name for its refusal.
const isOwnerInput = Schema.is(TaskRefusedError.fields.input)
type OwnerMember = OwnerInput | 'task' | 'writer' | 'board' | 'shown'
const ownerInput = <F extends Schema.Struct.Fields>(
  schema: Schema.Struct<F> &
    (Exclude<keyof F, OwnerMember> extends never
      ? unknown
      : { readonly 'a member without an input of TaskRefusedError': never }),
  raw: unknown,
) =>
  Result.mapError(
    decoded(schema as never, raw) as Result.Result<
      Schema.Struct<F>['Type'],
      Fault
    >,
    ({ path, message }) =>
      (message === namesNothing ? notThere(path, raw) : undefined) ??
      // FINDING: a decode from `unknown` can also fail for the shape of the
      // input: a member that is missing, of another type or not known. Its
      // name need not be an `input` of the error. A caller in TypeScript
      // cannot make such a fault, so it is kept apart here.
      (isOwnerInput(path[0])
        ? new TaskRefusedError({
            input: path[0],
            message:
              path.length > 1
                ? `${String(path[0])}: ${message} at ${pointer(path.slice(1))}`
                : `${String(path[0])}: ${message}`,
          })
        : ({ _tag: 'ShapeFault', member: String(path[0]), message } as const)),
  )

// ---------------------------------------------------------------------------
// A call of a runner: an event of a batch is named by its place.

const Heartbeat = Schema.Struct({
  attempts: Schema.Array(
    Schema.Struct({ run: Name, attempt: Schema.Int, activeMs: Schema.Int }),
  ),
})
const Batch = Schema.Struct({
  run: Name,
  attempt: Schema.Int,
  key: Text,
  events: Schema.Array(
    Schema.Struct({ type: Schema.String, payload: StoredJson }),
  ),
})

const runnerInput = (raw: unknown, schema: Schema.Top = Batch) =>
  Result.mapError(decoded(schema as typeof Batch, raw), ({ path, message }) => {
    const gone = message === namesNothing ? notThere(path, raw) : undefined
    if (gone !== undefined) return gone
    const [input, place, , ...inner] = path
    return new RunnerInputError({
      input: input === 'key' ? 'key' : 'events',
      ...(input === 'events' && typeof place === 'number'
        ? { event: place }
        : {}),
      message:
        input === 'events'
          ? `in the payload of the event ${String(place)}, ${message} at ${pointer(inner)}`
          : `the key of a batch ${message}`,
    })
  })

// ---------------------------------------------------------------------------
// An engine tool: the reply names the argument.

const PostUpdate = Schema.Struct({ text: Text })
const AddFollowUp = Schema.Struct({ key: Text, title: Text, reason: Text })

const toolArguments = <
  S extends Schema.Top & { readonly DecodingServices: never },
>(
  tool: string,
  schema: S,
  raw: unknown,
) =>
  Result.mapError(decoded(schema, raw), ({ path, message }) => ({
    ok: false as const,
    fault: 'arguments' as const,
    message:
      path.length === 0
        ? `${tool}: ${message}`
        : `The argument ${String(path[0])} of ${tool}: ${message}`,
  }))

// A result: the path of the fault, as `result.rejected` keeps it.
const resultErrors = (result: unknown) =>
  Result.match(decoded(StoredJson, result), {
    onSuccess: () => [],
    onFailure: ({ path, message }) => [{ path: pointer(path), message }],
  })

const failureOf = <E>(result: Result.Result<unknown, E>): E | undefined =>
  Result.isFailure(result) ? result.failure : undefined

const alice = { kind: 'user', id: 'alice', name: 'alice' } as const
const who = { writer: 'person', actor: alice } as const
const seen: Record<string, unknown> = {}

describe('PROTOTYPE: a decode error becomes the answer of its way in', () => {
  it('an owner: the member is the input of TaskRefusedError', () => {
    const move = { task: 'tsk_x', stage: 'plan', ...who }
    const task = {
      project: 'acme/api',
      title: 'Add a health check',
      body: 'GET /health answers 200.',
      labels: ['bug'],
      ...who,
    }
    const signal = {
      task: 'tsk_x',
      gate: 'merged',
      ...who,
      board: 'api',
      shown: 'client',
      payload: { merged: true },
    }
    const ways = [
      ['comment', ownerInput(TaskMove, { ...move, comment: zero })],
      [
        'actor',
        ownerInput(TaskMove, { ...move, actor: { ...alice, name: zero } }),
      ],
      ['title', ownerInput(NewTask, { ...task, title: zero })],
      ['body', ownerInput(NewTask, { ...task, body: zero })],
      ['labels', ownerInput(NewTask, { ...task, labels: ['bug', zero] })],
      ['digest', ownerInput(GateSignal, { ...signal, digest: zero })],
      [
        'payload',
        ownerInput(GateSignal, { ...signal, payload: { by: [zero] } }),
      ],
      [
        'payload',
        ownerInput(GateSignal, { ...signal, payload: { [zero]: 1 } }),
      ],
    ] as const
    for (const [input, result] of ways) {
      const error = failureOf(result)
      assert.deepInclude(error, { _tag: 'TaskRefusedError', input }, input)
      seen[`owner ${input} ${Object.keys(seen).length}`] = error?.message
    }
    // A text that names something names nothing, by the same decode.
    assert.deepInclude(
      failureOf(ownerInput(TaskMove, { ...move, task: zero })),
      {
        _tag: 'NotFoundError',
        what: 'task',
        id: zero,
      },
    )
    assert.deepInclude(
      failureOf(ownerInput(NewTask, { ...task, project: zero })),
      {
        _tag: 'NotFoundError',
        what: 'project',
      },
    )
    // A need that names nothing stays a refusal of the input, as today.
    assert.deepInclude(
      failureOf(ownerInput(NewTask, { ...task, needs: [zero] })),
      {
        _tag: 'TaskRefusedError',
        input: 'needs',
      },
    )
    // A text that can be stored goes through, and what comes out is a Text.
    const fine = ownerInput(TaskMove, { ...move, comment: 'Start again.' })
    assert.isTrue(Result.isSuccess(fine))
    // A member that the input does not have is refused as well.
    const excess = failureOf(ownerInput(TaskMove, { ...move, summary: 'x' }))
    seen['owner unknown member'] = excess
    seen['owner missing member'] = failureOf(
      ownerInput(TaskMove, { stage: 'plan', ...who }),
    )
    seen['owner wrong type'] = failureOf(
      ownerInput(TaskMove, { ...move, comment: 7 }),
    )
  })

  it('a runner: the event is named by its place, and the key by its name', () => {
    const message = (text: string) => ({
      type: 'agent.message',
      payload: { text },
    })
    const batch = {
      run: 'run_x',
      attempt: 1,
      key: 'batch-1',
      events: [message('one')],
    }
    const inBatch = failureOf(
      runnerInput({ ...batch, events: [message('one'), message(zero)] }),
    )
    assert.deepInclude(inBatch, {
      _tag: 'RunnerInputError',
      input: 'events',
      event: 1,
    })
    assert.match(
      String(inBatch?.message),
      /the text holds a zero character.* at \/text/u,
    )
    assert.deepInclude(failureOf(runnerInput({ ...batch, key: zero })), {
      _tag: 'RunnerInputError',
      input: 'key',
    })
    assert.isTrue(Result.isSuccess(runnerInput(batch)))
    assert.deepInclude(failureOf(runnerInput({ ...batch, run: zero })), {
      _tag: 'NotFoundError',
      what: 'run',
    })
    // A name inside a list: the run of one attempt of a heartbeat.
    const beat = {
      attempts: [
        { run: 'run_x', attempt: 1, activeMs: 1 },
        { run: zero, attempt: 1, activeMs: 1 },
      ],
    }
    assert.deepInclude(failureOf(runnerInput(beat, Heartbeat)), {
      _tag: 'NotFoundError',
      what: 'run',
      id: zero,
    })
    seen['runner event'] = inBatch?.message
  })

  it('a tool: the reply has the fault arguments and names the argument', () => {
    const followUp = {
      key: 'flaky',
      title: 'The login test is flaky',
      reason: 'r',
    }
    const replies = [
      ['text', toolArguments('post_update', PostUpdate, { text: zero })],
      [
        'key',
        toolArguments('add_follow_up', AddFollowUp, { ...followUp, key: zero }),
      ],
      [
        'reason',
        toolArguments('add_follow_up', AddFollowUp, {
          ...followUp,
          reason: zero,
        }),
      ],
    ] as const
    for (const [argument, result] of replies) {
      const reply = failureOf(result)
      assert.deepInclude(reply, { ok: false, fault: 'arguments' })
      assert.match(
        String(reply?.message),
        new RegExp(`${argument}\\b.* zero character`, 'u'),
      )
      seen[`tool ${argument}`] = reply?.message
    }
    // The faults of the form that a tool answers today come from the same decode.
    seen['tool no text'] = failureOf(
      toolArguments('post_update', PostUpdate, { text: 1 }),
    )?.message
    seen['tool missing'] = failureOf(
      toolArguments('post_update', PostUpdate, {}),
    )?.message
    seen['tool excess'] = failureOf(
      toolArguments('post_update', PostUpdate, { text: 't', more: 1 }),
    )?.message
  })

  it('a result: the path can be stored', () => {
    assert.deepStrictEqual(
      resultErrors({ plan: zero }).map(({ path }) => path),
      ['/plan'],
    )
    assert.deepStrictEqual(
      resultErrors({ plan: 'p', [zero]: 1 }).map(({ path }) => path),
      ['/'],
    )
    assert.deepStrictEqual(
      resultErrors({ [`x${zero}`]: { deep: [zero] } }).map(({ path }) => path),
      ['/'],
    )
    assert.deepStrictEqual(resultErrors({ plan: 'p' }), [])
    seen.result = resultErrors({ plan: zero })
  })

  it('the types: a plain string is no Text', () => {
    const keep = (_text: Text) => undefined
    // @ts-expect-error a string that was not decoded is refused by the type check
    keep('not decoded')
    const fine = ownerInput(TaskMove, {
      task: 't',
      stage: 's',
      comment: 'c',
      ...who,
    })
    if (Result.isSuccess(fine) && fine.success.comment !== undefined) {
      keep(fine.success.comment)
      // A Text is a string wherever a string is wanted, such as a payload.
      const payload: { text: string } = { text: fine.success.comment }
      assert.strictEqual(payload.text, 'c')
    }
    const WithNewMember = Schema.Struct({ ...TaskMove.fields, summary: Text })
    // @ts-expect-error a member whose name is no input of TaskRefusedError
    ownerInput(WithNewMember, {})
  })
})

// ---------------------------------------------------------------------------
// The cost of a batch.

const median = (times: ReadonlyArray<number>) =>
  [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)] ?? 0

const timed = (rounds: number, work: () => void) => {
  for (let warm = 0; warm < 3; warm += 1) work()
  const times: number[] = []
  for (let round = 0; round < rounds; round += 1) {
    const start = performance.now()
    work()
    times.push(performance.now() - start)
  }
  return Number(median(times).toFixed(2))
}

describe('PROTOTYPE: what decoding a batch costs', () => {
  it.effect('against the checks that a batch passes today', () =>
    Effect.gen(function* () {
      const { batchEvents, textBytes, eventBytes } = defaults.runs
      const text = 'The quick brown fox jumps over the lazy dog. '
      const long = text
        .repeat(Math.ceil(textBytes / text.length))
        .slice(0, textBytes)
      const call = (n: number) => ({
        type: 'tool.call',
        payload: {
          id: `call-${n}`,
          kind: 'execute',
          title: long.slice(0, eventBytes - 200),
          status: 'completed',
        },
      })
      const message = (n: number) => ({
        type: 'agent.message',
        payload: { text: n % 2 === 0 ? long : 'Done.' },
      })
      const shapes = {
        [`${batchEvents} agent messages, half of them ${textBytes / 1024} KB`]:
          Array.from({ length: batchEvents }, (_, n) => message(n)),
        [`${batchEvents} tool calls of about ${eventBytes / 1024} KB`]:
          Array.from({ length: batchEvents }, (_, n) => call(n)),
        '100 short agent messages': Array.from({ length: 100 }, () => ({
          type: 'agent.message',
          payload: { text: 'Done.' },
        })),
      }
      const rows: Record<string, unknown> = {}
      for (const [name, events] of Object.entries(shapes)) {
        const batch = { run: 'run_x', attempt: 1, key: 'batch-1', events }
        const megabytes = Number(
          (
            Buffer.byteLength(JSON.stringify(events), 'utf8') /
            1024 /
            1024
          ).toFixed(2),
        )
        // What `appendEvents` does for each event today, without the database:
        // the size from the count, the schema of the type, the canonical form
        // and the walk for a zero character.
        const today = () => {
          for (const event of events) {
            canonicalExceeds(event.payload, defaults.thread.payload)
            const type = eventTypeOf(event.type)
            Schema.decodeUnknownExit(type?.payload as Schema.Codec<unknown>, {
              onExcessProperty: 'error',
            })(event.payload)
            Effect.runSync(canonical(event.payload))
            zeroCharacterAt(event.payload)
          }
        }
        const walkOnly = () => {
          for (const event of events) zeroCharacterAt(event.payload)
        }
        const typed = () => {
          const result = runnerInput(batch)
          if (Result.isFailure(result)) throw new Error('the batch was refused')
        }
        rows[name] = {
          megabytes,
          'checks of today, ms': timed(15, today),
          'of them the walk for a zero character, ms': timed(15, walkOnly),
          'decode of the typed batch, ms': timed(15, typed),
        }
      }
      // The same decode refuses at the first fault.
      const refused = yield* Effect.exit(
        Effect.sync(() =>
          runnerInput({
            run: 'r',
            attempt: 1,
            key: 'k',
            events: [{ type: 'agent.message', payload: { text: zero } }],
          }),
        ),
      )
      assert.isTrue(Exit.isSuccess(refused))
      writeFileSync(
        '/tmp/proto-typed-inputs.json',
        JSON.stringify({ messages: seen, cost: rows }, null, 1).replaceAll(
          '\\u0000',
          '<0>',
        ),
      )
    }),
  )
})

// ---------------------------------------------------------------------------
// A Text in the schema of a payload: what the published JSON Schema shows.

describe('PROTOTYPE: a Text in a payload schema', () => {
  it('keeps its description only when the description comes first', () => {
    const description = 'A whole message of the agent.'
    const document = (text: Schema.Top) =>
      JSON.stringify(
        Schema.toJsonSchemaDocument(Schema.Struct({ text }), {
          onExcessProperty: 'error',
        }).schema,
      )
    const zeroFree = Schema.makeFilter((text: string) =>
      text.includes('\u0000') ? refusedWords : undefined,
    )
    const plain = document(Schema.String.annotate({ description }))
    const after = document(Text.annotate({ description }))
    const before = document(
      Schema.String.annotate({ description }).check(zeroFree),
    )
    assert.notStrictEqual(after, plain)
    assert.strictEqual(before, plain)
  })
})
