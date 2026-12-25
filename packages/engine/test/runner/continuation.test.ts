import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { commentTask } from '../../src/engine/comment.ts'
import { createTask } from '../../src/engine/create.ts'
import { cancelTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { redirectTask } from '../../src/engine/redirect.ts'
import { BlobError } from '../../src/runner/blobs.ts'
import {
  checkContinuation,
  recoveryClaims,
} from '../../src/runner/continuation.ts'
import { Admission } from '../../src/runs/admission.ts'
import { giveBack } from '../../src/runs/give-back.ts'
import { callTool } from '../../src/runs/tool-call.ts'
import { Database, DatabaseError } from '../../src/store/database.ts'
import { removePayload } from '../../src/store/removal.ts'
import { readThread } from '../../src/store/thread.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import {
  applyProcess,
  chain,
  createProjectAndTask,
  newTask,
} from '../helpers/engine.ts'
import { awaitTask, runWithFakes } from '../helpers/execution.ts'
import { firstPrompt } from '../helpers/receipts.ts'
import { call, claimed, report, runner, submit } from '../helpers/runner.ts'
import { alice, withStore } from '../helpers/store.ts'

const takeAssignment = Effect.gen(function* () {
  const attempt = yield* claimed
  const { task } = attempt
  const blobs = memoryBlobs()
  const attach = Effect.fnUntraced(function* (path: string, text: string) {
    const bytes = Buffer.from(text)
    const digest = yield* blobs.put(task, Stream.succeed(bytes))
    yield* callTool({
      ...attempt,
      id: text,
      tool: 'add_artifact',
      arguments: { path },
      file: { digest, size: bytes.length },
    })
    const file = (yield* readThread(yield* Database, task)).findLast(
      (event) => event.type === 'artifact.added',
    )
    assert.isDefined(file)
    return { cursor: file.cursor, digest }
  })
  return { task, attempt, blobs, attach, producers: new Set(['plan']) }
})

const assignment = Effect.andThen(createProjectAndTask, takeAssignment)

it.effect(
  'recovery refuses a variable when access to its producer was lost',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(
          chain.replace(
            'agent: builder',
            `agent: builder
      reads: [plan]
      with: { TEXT: task.results.plan.plan }`,
          ),
        )
        const { id } = yield* createTask(newTask(project))
        const plan = yield* claimed
        yield* submit(plan, { plan: 'No longer shared' })
        yield* report(plan, { state: 'succeeded' })
        const first = yield* claimed
        yield* giveBack({ ...first, activeMs: 1000 })
        const { claim } = yield* recoveryClaims(memoryBlobs(), () => ({
          contract: { mode: 'automatic', required: [], submitted: new Map() },
          producers: new Set<string>(),
          authorized: true,
          versions: ['1.0.0'],
        }))
        assert.isUndefined(yield* claim(runner))
        assert.deepInclude((yield* readThread(app, id)).at(-1)?.payload, {
          reason: 'recovery_blocked',
        })
      }),
    ),
)

it.effect(
  'a fresh session gets the submitted draft and the decisions since submission',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt, blobs, attach, producers } = yield* assignment
        const draft = yield* attach('draft', 'first')
        const contract = {
          mode: 'automatic',
          required: ['draft'],
          submitted: new Map([['draft', draft.cursor]]),
        } as const
        assert.strictEqual(
          (yield* checkContinuation(task, contract, producers, blobs)).outcome,
          'automatic',
        )
        yield* attach('draft', 'later revision')
        const person = { task, writer: 'person', actor: alice } as const
        yield* call(attempt, 'ask', {
          questions: [{ text: 'Which language?' }],
        })
        yield* answerQuestion({ ...person, question: 1, text: 'French.' })
        yield* redirectTask({
          run: attempt.run,
          ...person,
          text: 'Keep the title.',
        })
        yield* giveBack({ ...attempt, activeMs: 1000 })
        const overrides = yield* recoveryClaims(blobs, () => ({
          contract,
          producers,
          authorized: true,
          versions: ['1.2.3'],
        }))
        const prompt = firstPrompt(attempt.run, attempt.attempt + 1)
        const { sessions, sandboxes } = yield* runWithFakes(
          [{ type: 'hang' }],
          { blobs, overrides, adapter: prompt.adapter },
        )
        yield* prompt.accepted
        const session = sessions[0]
        assert.isDefined(session)
        assert.strictEqual(
          new TextDecoder().decode(
            sandboxes[0]?.files.get(`${session.env.NIGEL_FILES}/draft`),
          ),
          'first',
        )
        for (const text of [
          'Which language?',
          'French.',
          'Keep the title.',
          '# Earlier attempts',
          'outside the workspace may still be in place',
        ])
          assert.include(session.messages[0], text)
      }),
    ),
)

it.effect(
  'the same entry keeps accepted work and only the remaining task time',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt, blobs, producers } = yield* assignment
        yield* submit(attempt, { plan: 'Keep the service stateless.' })
        yield* report(attempt, { state: 'succeeded' }, 5 * 60 * 60_000)
        const work = yield* claimed
        yield* giveBack({ ...work, activeMs: 40 * 60_000 })
        const { claim } = yield* recoveryClaims(blobs, (entry) => {
          assert.deepStrictEqual(entry, { task, stage: 'implement', entry: 1 })
          return {
            contract: { mode: 'automatic', required: [], submitted: new Map() },
            producers,
            authorized: true,
            versions: ['1.0.0'],
          }
        })
        const fresh = yield* claim(runner)
        assert.isDefined(fresh)
        assert.strictEqual(fresh.run, work.run)
        assert.strictEqual(fresh.attempt, 2)
        assert.strictEqual(fresh.spec.timeLimitMs, 20 * 60_000)
        if (fresh.spec.kind !== 'agent') return assert.fail('expected an agent')
        assert.include(fresh.spec.prompt, 'Keep the service stateless.')
      }),
    ),
)

for (const change of [
  'missing policy',
  'permissions',
  'producer',
  'version',
  'removal',
  'bytes',
  'binding',
] as const) {
  it.effect(
    `a change of ${change} after release stops recovery without losing observation`,
    () =>
      withStore(() =>
        Effect.gen(function* () {
          const { task, attempt, blobs, attach, producers } = yield* assignment
          const draft = yield* attach('draft', 'submitted')
          const later = yield* attach('draft', 'replacement')
          const submitted = new Map([['draft', draft.cursor]])
          const contract = {
            mode: 'automatic',
            required: ['draft'],
            submitted,
          } as const
          assert.strictEqual(
            (yield* checkContinuation(task, contract, producers, blobs))
              .outcome,
            'automatic',
          )
          yield* giveBack({ ...attempt, activeMs: 100 })
          if (change === 'removal')
            yield* removePayload(task, draft.cursor, 'Private.', alice)
          if (change === 'bytes') yield* blobs.delete(task, draft.digest)
          const { claim } = yield* recoveryClaims(
            {
              ...blobs,
              read: (id, digest) =>
                blobs.read(id, digest).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (change === 'producer') producers.clear()
                      if (change === 'binding')
                        submitted.set('draft', later.cursor)
                    }),
                  ),
                ),
            },
            () =>
              change === 'missing policy'
                ? undefined
                : {
                    contract,
                    producers,
                    authorized: change !== 'permissions',
                    versions: change === 'version' ? ['2.0.0'] : ['1.0.0'],
                  },
          )
          assert.isUndefined(yield* claim(runner))
          const events = yield* readThread(yield* Database, task)
          assert.lengthOf(
            events.filter((e) => e.type === 'run.started'),
            1,
          )
          assert.deepInclude(events.at(-1)?.payload, {
            reason: 'recovery_blocked',
          })
          assert.strictEqual(
            (yield* checkContinuation(
              task,
              { mode: 'observation_only' },
              producers,
              blobs,
            )).outcome,
            'observation_only',
          )
        }),
      ),
  )
}

it.effect(
  'removal while the new sandbox reads the file stops the session',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt, blobs, attach, producers } = yield* assignment
        const draft = yield* attach('draft', 'submitted')
        yield* giveBack({ ...attempt, activeMs: 100 })
        const overrides = yield* recoveryClaims(blobs, () => ({
          contract: {
            mode: 'automatic',
            required: ['draft'],
            submitted: new Map([['draft', draft.cursor]]),
          },
          producers,
          authorized: true,
          versions: ['1.2.3'],
        }))
        const context =
          yield* Effect.context<
            Effect.Services<ReturnType<typeof removePayload>>
          >()
        const { sessions } = yield* runWithFakes([{ type: 'hang' }], {
          overrides,
          blobs: {
            ...blobs,
            read: (id, digest) =>
              blobs
                .read(id, digest)
                .pipe(
                  Effect.tap(() =>
                    Effect.provideContext(
                      removePayload(task, draft.cursor, 'Private.', alice),
                      context,
                    ).pipe(Effect.orDie),
                  ),
                ),
          },
        })
        yield* awaitTask(task, (t) => t.state === 'needs_decision')
        assert.isEmpty(sessions)
      }),
    ),
)

it.effect.each([false, true])(
  'revocation after startup stops the first handover (with steering: %s)',
  (steering) =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt, blobs, producers } = yield* assignment
        yield* giveBack({ ...attempt, activeMs: 100 })
        let authorized = true
        let started = false
        const overrides = yield* recoveryClaims(blobs, () => ({
          contract: { mode: 'automatic', required: [], submitted: new Map() },
          producers,
          authorized,
          versions: ['1.2.3'],
        }))
        const opening = yield* Deferred.make<void>()
        const offered = yield* Deferred.make<void>()
        const { sessions, beats } = yield* runWithFakes([{ type: 'hang' }], {
          overrides: {
            ...overrides,
            heartbeat: (beat) =>
              Effect.tap(overrides.heartbeat(beat), (replies) => {
                if (
                  replies.some(
                    (r) =>
                      r.alive &&
                      r.run === attempt.run &&
                      r.attempt === attempt.attempt + 1 &&
                      r.steering.some((m) => m.kind === 'comment'),
                  )
                )
                  return Deferred.succeed(offered, undefined)
                return Effect.void
              }),
          },
          blobs,
          adapter: (base) => ({
            ...base,
            capabilities: {
              ...base.capabilities,
              // The runner prepares interrupt handling after opening the session.
              get interrupt() {
                if (started) authorized = false
                return base.capabilities.interrupt
              },
            },
            start: (spec) =>
              Effect.gen(function* () {
                yield* Deferred.succeed(opening, undefined)
                if (steering) yield* Deferred.await(offered)
                const session = yield* base.start(spec)
                started = true
                return session
              }),
          }),
        })
        if (steering) {
          yield* Deferred.await(opening)
          yield* commentTask({
            task,
            actor: alice,
            writer: 'person',
            text: 'Check spacing.',
          })
          yield* TestClock.adjust('1 second')
        }
        yield* awaitTask(task, (t) => t.state === 'needs_decision')
        assert.isFalse(authorized)
        if (steering)
          assert.isTrue(beats.some((beat) => beat.steering.length > 0))
        assert.isEmpty(sessions[0]?.attempts)
        assert.isEmpty(sessions[0]?.messages)
      }),
    ),
)

it.effect(
  'ending another task holds launches without revoking this handover',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, attempt, blobs, producers } = yield* assignment
        const other = yield* createTask(newTask(attempt.project))
        assert.strictEqual((yield* claimed).task, other.id)
        yield* giveBack({ ...attempt, activeMs: 100 })
        const { claim } = yield* recoveryClaims(blobs, () => ({
          contract: { mode: 'automatic', required: [], submitted: new Map() },
          producers,
          authorized: true,
          versions: ['1.0.0'],
        }))
        const fresh = yield* claim(runner)
        assert.isDefined(fresh)
        assert.isTrue(fresh.recheck?.())
        yield* cancelTask({ task: other.id, writer: 'person', actor: alice })
        assert.isTrue(fresh.recheck?.())
        const launch = (yield* Admission).forAttempt(
          fresh.run,
          fresh.attempt,
          () => {},
        )
        assert.strictEqual(
          (yield* Effect.flip(launch('session', () => Effect.void))).why,
          'ended',
        )
        yield* cancelTask({ task, writer: 'person', actor: alice })
        assert.isFalse(fresh.recheck?.())
      }),
    ),
)

it.effect(
  'an attachment lookup timeout leaves the assignment queued and claims the next task',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const first = yield* createProjectAndTask
        const second = yield* createTask(newTask(first.project))
        const { task, attempt, blobs, attach, producers } =
          yield* takeAssignment
        const other = task === first.task ? second.id : first.task
        const draft = yield* attach('draft', 'submitted')
        yield* giveBack({ ...attempt, activeMs: 100 })
        let timeout = true
        const { claim } = yield* recoveryClaims(blobs, (entry) =>
          entry.task !== task
            ? 'ordinary'
            : {
                contract: {
                  mode: 'automatic',
                  required: ['draft'],
                  submitted: new Map([['draft', draft.cursor]]),
                },
                producers,
                authorized: true,
                versions: ['1.0.0'],
              },
        ).pipe(
          Effect.provideService(Database, {
            ...app,
            query: (sql, args) => {
              if (
                timeout &&
                args?.[0] === task &&
                sql.includes('artifact.added')
              ) {
                timeout = false
                return Effect.fail(
                  new DatabaseError({
                    code: '57014',
                    message: 'statement timeout',
                    cause: undefined,
                  }),
                )
              }
              return app.query(sql, args)
            },
          }),
        )
        assert.strictEqual((yield* claim(runner))?.task, other)
        assert.isFalse(timeout)
        assert.strictEqual((yield* claim(runner))?.run, attempt.run)
      }),
    ),
)

it.effect('a link never counts as a file, even after removal', () =>
  withStore(() =>
    Effect.gen(function* () {
      const { task, attempt, blobs, producers } = yield* assignment
      yield* call(attempt, 'add_artifact', { url: 'https://example.org/draft' })
      const link = (yield* readThread(yield* Database, task)).findLast(
        (event) => event.type === 'artifact.added',
      )
      assert.isDefined(link)
      const check = checkContinuation(
        task,
        {
          mode: 'assisted',
          required: ['draft'],
          submitted: new Map([['draft', link.cursor]]),
        },
        producers,
        blobs,
      )
      const missing = [{ input: 'draft', reason: 'missing' }]
      assert.deepStrictEqual((yield* check).problems, missing)
      yield* removePayload(task, link.cursor, 'Private.', alice)
      assert.deepStrictEqual((yield* check).problems, missing)
    }),
  ),
)

it.effect(
  'a build needs the submitted revision even after another occupies its path',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, blobs, attach, producers } = yield* assignment
        const revision = yield* attach('source', 'revision-a')
        const build = {
          mode: 'automatic',
          required: ['revision'],
          submitted: new Map([['revision', revision.cursor]]),
        } as const
        yield* attach('source', 'revision-b')
        const check = checkContinuation(task, build, producers, blobs)
        assert.deepStrictEqual(yield* check, {
          outcome: 'automatic',
          problems: [],
        })
        yield* blobs.delete(task, revision.digest)
        assert.deepStrictEqual(yield* check, {
          outcome: 'refused',
          problems: [{ input: 'revision', reason: 'missing' }],
        })
      }),
    ),
)

it.effect(
  'a translation needs the readable, unchanged draft and loses it on removal',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, blobs, attach, producers } = yield* assignment
        const draft = yield* attach('draft', 'first')
        const translation = {
          mode: 'automatic',
          required: ['draft'],
          submitted: new Map([['draft', draft.cursor]]),
        } as const
        const check = checkContinuation(task, translation, producers, blobs)
        assert.strictEqual((yield* check).outcome, 'automatic')
        const refusal = (reason: string) => ({
          outcome: 'refused',
          problems: [{ input: 'draft', reason }],
        })
        assert.deepStrictEqual(
          yield* checkContinuation(task, translation, producers, {
            ...blobs,
            read: () =>
              Effect.succeed(
                Stream.make(Buffer.from('ot'), Buffer.from('her')),
              ),
          }),
          refusal('changed'),
        )
        assert.deepStrictEqual(
          yield* checkContinuation(task, translation, producers, {
            ...blobs,
            read: () =>
              Effect.succeed(
                Stream.fail(new BlobError({ message: 'private', cause: null })),
              ),
          }),
          refusal('inaccessible'),
        )
        producers.clear()
        assert.deepStrictEqual(yield* check, refusal('inaccessible'))
        producers.add('plan')
        yield* attach('draft', 'later')
        const opened = yield* Deferred.make<void>()
        const resume = yield* Deferred.make<void>()
        const checking = yield* Effect.forkChild(
          checkContinuation(task, translation, producers, {
            ...blobs,
            read: (id, digest) =>
              blobs.read(id, digest).pipe(
                Effect.tap(() => Deferred.succeed(opened, undefined)),
                Effect.tap(() => Deferred.await(resume)),
              ),
          }),
        )
        yield* Deferred.await(opened)
        yield* removePayload(task, draft.cursor, 'Private.', alice)
        yield* Deferred.succeed(resume, undefined)
        assert.deepStrictEqual(yield* Fiber.join(checking), refusal('removed'))
        assert.deepStrictEqual(yield* check, refusal('removed'))
      }),
    ),
)

it.effect(
  'only an explicit assisted release accepts gaps; observation needs no assignment',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const { task, blobs, attach, producers } = yield* assignment
        const draft = yield* attach('draft', 'published')
        const required = ['draft', 'source', 'reference', 'invalid', 'valid']
        const submitted = new Map([
          ['draft', 'draft'],
          ['reference', 'I saved it'],
          ['invalid', `${draft.cursor}\u0000`],
          ['valid', draft.cursor],
        ])
        const problems = ['draft', 'source', 'reference', 'invalid'].map(
          (input) => ({
            input,
            reason: 'missing',
          }),
        )
        for (const mode of ['automatic', 'assisted'] as const) {
          assert.deepStrictEqual(
            yield* checkContinuation(
              task,
              { mode, required, submitted },
              producers,
              blobs,
            ),
            {
              outcome: mode === 'automatic' ? 'refused' : 'assisted',
              problems,
            },
          )
        }
        assert.deepStrictEqual(
          yield* checkContinuation(
            task,
            { mode: 'observation_only' },
            producers,
            blobs,
          ),
          {
            outcome: 'observation_only',
            problems: [],
          },
        )
      }),
    ),
)
