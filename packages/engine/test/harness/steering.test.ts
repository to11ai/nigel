import { Deferred, Effect, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { steeringContract } from './steering.ts'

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
    const reply = yield* Deferred.make<void>()
    const insert = yield* Deferred.make<'insert' | 'reject' | 'cancel'>()
    if (scenario === 'rejection') yield* Deferred.succeed(insert, 'reject')
    const fake = yield* fakeHarnessAdapter({
      injectMidTurn: true,
      delivery: (key) => {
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
      idleSnapshots: Effect.sync(() => snapshots),
      finish: TestClock.adjust(wait.duration),
      settle: TestClock.adjust(0),
      release: TestClock.adjust(wait.duration),
      acknowledge: Effect.asVoid(Deferred.succeed(reply, undefined)),
      insert: Effect.asVoid(Deferred.succeed(insert, 'insert')),
    }
  }),
)
