import { writeFileSync } from 'node:fs'
import { assert, it } from '@effect/vitest'
import { Effect, Predicate } from 'effect'
import { createTask } from '../../src/engine/create.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { heartbeat } from '../../src/runs/heartbeat.ts'
import { Database } from '../../src/store/database.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { claimed, report, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

it.effect('reports success after delivery without another submission', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { project } = yield* applyProcess(chain)
      const { id: task } = yield* createTask(newTask(project))
      const { run, attempt } = yield* claimed
      const beat = { run, attempt, activeMs: 0 }
      const original = { plan: 'Use port 8000.' }
      assert.deepInclude(yield* submit(beat, original), { ok: true })
      yield* redirectTask({
        run,
        task,
        actor: alice,
        writer: 'person',
        text: 'Use port 9000.',
      })
      const [reply] = yield* heartbeat({ attempts: [beat] })
      const message = reply?.alive ? reply.steering[0] : undefined
      assert.isDefined(message)
      assert.deepInclude(message, {
        kind: 'redirect',
        text: 'Redirect from alice:\n\nUse port 9000.',
      })
      const confirmation = { id: message.id, way: 'next_turn' }
      assert.deepStrictEqual(
        yield* heartbeat({
          attempts: [{ ...beat, confirmed: [confirmation] }],
        }),
        [{ run, attempt, alive: true, steering: [] }],
      )
      yield* report(beat, { state: 'succeeded' })
      const events = yield* readThread(yield* Database, task)
      assert.deepInclude(
        events.find((event) => event.type === 'steering.delivered'),
        {
          run,
          attempt,
          payload: {
            messages: [{ ...confirmation, kind: 'redirect' }],
          },
        },
      )
      const ends = events.filter((event) => event.type === 'run.ended')
      assert.lengthOf(ends, 1)
      assert.deepInclude(ends[0], { run, attempt })
      const payload = ends[0]?.payload
      if (Predicate.isObject(payload) && 'result' in payload) {
        assert.deepInclude(payload, { state: 'succeeded', result: original })
        writeFileSync('observation', 'stale_result')
        return
      }
      assert.deepInclude(payload, { state: 'failed', reason: 'no_result' })
      writeFileSync('observation', 'no_result')
    }),
  ),
)
