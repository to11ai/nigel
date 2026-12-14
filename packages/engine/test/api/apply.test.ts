import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber } from 'effect'
import { apiClient } from '../../src/api/client.ts'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database, NoAnswerError } from '../../src/store/database.ts'
import { activeDefinition } from '../../src/store/snapshots.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { applyFixture, fixtureFiles, named } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const token = 'local-control'
const send = (port: number, body: string) =>
  Effect.promise((signal) =>
    fetch(`http://127.0.0.1:${port}/definitions`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body,
      signal,
    }),
  )
const values = {
  token,
  stored: new Map<string, string>(),
  declared: [],
  environment: {},
}
const writes = Effect.gen(function* () {
  return {
    user: alice,
    admission: yield* Admission,
    clock: yield* TransactionClock,
    content: ContentCheck.local(Effect.succeed(values)),
  }
})

it.effect(
  'reports warnings and sorted additions, edits and deletions for the selected project',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { apply } = apiClient(
          yield* listenForApi(token, app, { writes: yield* writes }),
          token,
        )
        const original = yield* fixtureFiles
        const files = { ...original, 'skills/docs/old.md': 'old' }
        const first = yield* apply({ files })
        assert.isTrue(first.created)
        assert.equal(first.name, 'issue-to-pr')
        assert.equal(first.version, 1)
        assert.deepEqual(first.changed, Object.keys(files).sort())
        assert.isTrue(
          first.problems.some(
            (p) => p.level === 'warning' && p.code === 'tokens_not_enforced',
          ),
        )
        const same = yield* apply({ files, project: 'issue-to-pr' })
        assert.deepEqual(same, {
          ...first,
          created: false,
          version: 2,
          changed: [],
        })
        const changed = yield* apply({
          files: { ...named(original, 'acme'), 'skills/docs/new.md': 'new' },
          project: first.project,
        })
        assert.isFalse(changed.created)
        assert.equal(changed.renamedFrom, 'issue-to-pr')
        assert.equal(changed.name, 'acme')
        assert.equal(changed.project, first.project)
        assert.equal(changed.version, 3)
        assert.deepEqual(changed.changed, [
          'project.yaml',
          'skills/docs/new.md',
          'skills/docs/old.md',
        ])
        assert.equal(
          (yield* activeDefinition(app, first.project))?.definition.project
            .name,
          'acme',
        )
      }),
    ),
)

it.effect(
  'rejects unsafe files and invalid definitions without changing the active version',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const port = yield* listenForApi(token, app, { writes: yield* writes })
        const { apply } = apiClient(port, token)
        const files = yield* fixtureFiles
        const path = `skills/docs/${'é'.repeat(506)}`
        const { project } = yield* apply({ files: { ...files, [path]: 'ok' } })
        const suspect = `sk-${'x'.repeat(24)}`
        for (const [input, status, code] of [
          [{ files, project: 'missing' }, 404, 'not_found'],
          [
            { files: { ...files, [`${path}x`]: 'long' } },
            422,
            'invalid_definition',
          ],
          [{ files: { ...files, [path]: suspect } }, 422, 'possible_secret'],
          [
            { files: { ...files, [path]: token }, keepPossibleSecrets: true },
            422,
            'secret_in_input',
          ],
          [
            { files: { ...files, [`skills/docs/${token}`]: 'x' } },
            422,
            'secret_in_input',
          ],
        ] as const) {
          const error = yield* Effect.flip(apply(input))
          if (error._tag !== 'ApiError') return yield* Effect.die(error)
          assert.equal(error.status, status)
          assert.equal(error.error.code, code)
          if (code === 'invalid_definition')
            assert.deepInclude(error.error.problems?.[0], {
              file: `${path}x`,
              code: 'limit',
            })
          assert.notInclude(JSON.stringify(error.error), token)
          assert.notInclude(JSON.stringify(error.error), suspect)
        }
        assert.equal((yield* activeDefinition(app, project))?.version, 1)
        assert.equal(
          (yield* apply({
            files: { ...files, [path]: suspect },
            keepPossibleSecrets: true,
          })).version,
          2,
        )
        const unavailable = yield* Effect.flip(
          apiClient(yield* listenForApi(token, app), token).apply({ files }),
        )
        assert.deepInclude(unavailable, { status: 503 })
      }),
    ),
)

it.effect.each(['checkout', 'begin', 'lookup', 'body', 'commit'] as const)(
  'reports whether the definition could have changed after losing the database at %s',
  (stage) =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const { project } = yield* applyFixture()
        const lost = Effect.fail(
          new NoAnswerError({ message: 'private', cause: null }),
        )
        let attempts = 0
        const database = Database.of({
          query: app.query,
          transaction: (body) => {
            attempts++
            if (stage === 'checkout') return lost
            if (stage === 'begin') return app.transaction(() => lost)
            if (stage === 'commit')
              return Effect.andThen(app.transaction(body), lost)
            return app.transaction((tx) =>
              body({
                query: (sql, args) => {
                  if (stage === 'lookup') return lost
                  const result = tx.query(sql, args)
                  return sql.startsWith('insert into definitions')
                    ? Effect.andThen(result, lost)
                    : result
                },
              }),
            )
          },
        })
        const port = yield* listenForApi(token, database, {
          writes: yield* writes,
        })
        const error = yield* Effect.flip(
          apiClient(port, token).apply({ project, files: yield* fixtureFiles }),
        )
        assert.equal(attempts, 1)
        const active = yield* activeDefinition(app, project)
        assert.equal(active?.version, stage === 'commit' ? 2 : 1)
        if (stage === 'commit') assert.equal(error._tag, 'OutcomeUnknownError')
        else {
          assert.equal(error._tag, 'ApiError')
          if (error._tag === 'ApiError') {
            assert.equal(error.status, 503)
            assert.equal(error.error.code, 'unavailable')
          }
        }
        assert.notInclude(JSON.stringify(error), 'private')
      }),
    ),
)

it.effect(
  'reserves two applications, keeps health available and recovers after masking fails',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const busy = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        let reads = 0
        const content = ContentCheck.local(
          Effect.gen(function* () {
            if (++reads > 2) return values
            if (reads === 2) yield* Deferred.succeed(busy, undefined)
            yield* Deferred.await(release)
            return yield* Effect.fail('unavailable')
          }),
        )
        const port = yield* listenForApi(token, app, {
          writes: { ...(yield* writes), content },
        })
        const { apply, health } = apiClient(port, token)
        const files = yield* fixtureFiles
        const pending = yield* Effect.forkChild(
          Effect.all(
            [Effect.flip(apply({ files })), Effect.flip(apply({ files }))],
            { concurrency: 2 },
          ),
        )
        yield* Deferred.await(busy)
        assert.deepEqual(yield* health, { ok: true })
        const large = {
          files: { 'tests/large.yaml': 'a'.repeat(8 * 1024 * 1024) },
        }
        const refused = yield* Effect.flip(apply(large))
        assert.equal(
          refused._tag === 'ApiError' && refused.error.code,
          'capacity_exceeded',
        )
        const excess = yield* send(port, JSON.stringify({ files }))
        yield* Deferred.succeed(release, undefined)
        assert.equal(excess.status, 503)
        assert.equal(excess.headers.get('retry-after'), '1')
        assert.equal(
          (yield* Effect.promise(() => excess.json())).error.code,
          'capacity_exceeded',
        )
        for (const error of yield* Fiber.join(pending)) {
          assert.equal(
            error._tag === 'ApiError' && error.error.code,
            'masking_unavailable',
          )
        }
        assert.equal((yield* apply({ files })).version, 1)
      }),
    ),
)

it.effect(
  'counts discarded case bytes at the HTTP boundary but omits cases from the snapshot',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const port = yield* listenForApi(token, app, { writes: yield* writes })
        const files = yield* fixtureFiles
        const body = (text: string) =>
          JSON.stringify({
            files: { ...files, 'tests/example.yaml': text },
          })
        const padding = ' '.repeat(
          32 * 1024 * 1024 - Buffer.byteLength(body('é')),
        )
        const over = yield* send(port, padding + body('éx'))
        assert.equal(over.status, 413)
        const exact = yield* send(port, padding + body('é'))
        assert.equal(exact.status, 200)
        const reply = yield* Effect.promise(() => exact.json())
        assert.equal(reply.version, 1)
        assert.deepEqual(reply.changed, Object.keys(files).sort())
        assert.deepEqual(
          (yield* activeDefinition(app, reply.project))?.files,
          files,
        )
      }),
    ),
  20000,
)
