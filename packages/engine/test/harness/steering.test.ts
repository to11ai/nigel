import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Sink, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { releaseAfterNote } from './loopback.ts'
import { isPendingKey, steeringContract } from './steering.ts'

it.effect('holds the tool until the steering prompt write finishes', () =>
  Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    const writing = yield* Deferred.make<void>()
    const written = yield* Deferred.make<void>()
    const prompt = (idempotencyKey: string) =>
      Buffer.from(
        JSON.stringify({
          method: 'session/prompt',
          params: { idempotencyKey },
        }),
      )
    const note = prompt('note')
    const write = Effect.fnUntraced(function* (bytes: Uint8Array) {
      if (bytes !== note) return
      yield* Deferred.succeed(writing, undefined)
      yield* Deferred.await(written)
    })
    yield* Effect.forkScoped(
      Stream.make(prompt('first'), note).pipe(
        Stream.rechunk(1),
        Stream.concat(Stream.never),
        Stream.run(releaseAfterNote(Sink.forEach(write), release)),
      ),
    )
    yield* Deferred.await(writing)
    assert.isFalse(Deferred.isDoneUnsafe(release))
    yield* Deferred.succeed(written, undefined)
    yield* Deferred.await(release)
  }),
)

const wait = { type: 'wait', duration: '1 minute' } as const
const checkpoint = { type: 'call', name: 'checkpoint', args: {} } as const
const read = {
  type: 'tool_call',
  id: 'read',
  kind: 'read',
  title: 'draft',
} as const

steeringContract(
  Effect.fnUntraced(function* (scenario) {
    const provider = yield* fakeSandboxProvider({ name: 'fake' })
    const sandbox = yield* provider.create({ id: 'session' })
    const requests: string[][] = []
    const submitted = yield* Deferred.make<string>()
    const reply = yield* Deferred.make<void>()
    const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
    if (scenario === 'rejection') yield* Deferred.succeed(insert, 'reject')
    const fake = yield* fakeHarnessAdapter({
      injectMidTurn: true,
      delivery: (key) => {
        if (isPendingKey(key))
          Deferred.doneUnsafe(submitted, Effect.succeed(key))
        if (key === 'rejected' || key === 'boundary') return { insert }
        return key === 'note' && scenario !== 'tool' ? { reply } : {}
      },
      script: (turn, _, record) => {
        requests.push([...record.messages])
        if (scenario === 'duplicate idle' && turn === 1)
          return [wait, { type: 'idle', background: [], repeat: true }]
        if (scenario === 'exit')
          return [wait, { type: 'break', reason: 'harness_gone' }]
        if (scenario === 'ignored interrupt')
          return [{ ...read, startOnly: true }, { type: 'stuck' }]
        if (scenario === 'permission')
          return [
            {
              type: 'permission',
              id: 'write',
              kind: 'edit',
              title: 'write',
              subject: 'draft',
              allow: [{ type: 'fail', text: 'allowed' }],
              deny: [],
            },
          ]
        if (scenario === 'generation')
          return [{ type: 'say', text: 'Checking' }, wait, checkpoint]
        const tool = { ...read, duration: wait.duration }
        return scenario === 'tool'
          ? [tool, checkpoint, checkpoint, wait]
          : [tool, checkpoint]
      },
    })
    const session = yield* fake.start({
      sandbox,
      instructions: 'Check',
      delegation: false,
      env: {},
      tools: {
        address: 'http://localhost',
        token: 'test',
        tools: [],
        connected: Effect.never,
        call: () =>
          Effect.sync(() => {
            requests.push([...(fake.record[0]?.messages ?? [])])
            return { ok: true, message: 'observed' } as const
          }),
      },
    })
    let snapshots = 0
    yield* Effect.forkScoped(
      Stream.runForEach(session.raw, (line) =>
        Effect.sync(() => {
          if (JSON.parse(new TextDecoder().decode(line)).type === 'turn_end')
            snapshots++
        }),
      ),
    )
    return {
      session,
      requests,
      submitted: Deferred.await(submitted),
      idleSnapshots: Effect.sync(() => snapshots),
      finish: TestClock.adjust(wait.duration),
      settle: TestClock.adjust(0),
      release: TestClock.adjust(wait.duration),
      acknowledge: Effect.asVoid(Deferred.succeed(reply, undefined)),
      insert: Effect.asVoid(Deferred.succeed(insert, 'insert')),
    }
  }),
)
