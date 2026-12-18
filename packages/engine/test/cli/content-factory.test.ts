import {
  mkdtempDisposable,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { foldTask } from '../../src/engine/fold.ts'
import { Admission } from '../../src/runs/admission.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import { defaults } from '../../src/store/defaults.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { fixture } from '../helpers/fixtures.ts'
import { claim, report } from '../helpers/runner.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'
import { mediaApi } from './media.ts'

for (const scenario of ['approved revision', 'MOV disguised as MP4'])
  it.live(
    `content-factory: ${scenario}`,
    () =>
      withStore(
        ({ app }) =>
          Effect.gen(function* () {
            const files = yield* Effect.promise(() =>
              fixture('../../../../examples/content-factory'),
            )
            if (scenario === 'MOV disguised as MP4')
              files['project.yaml'] = (files['project.yaml'] ?? '').replace(
                '+faststart temporary.mp4',
                '+faststart -f mov temporary.mp4',
              )
            const { project } = yield* applyFiles(files)
            const dir = yield* Effect.acquireDisposable(
              Effect.promise(() =>
                mkdtempDisposable(join(tmpdir(), 'factory-')),
              ),
            )
            const { task, blobs } = yield* mediaApi(dir.path)
            const source = join(dir.path, 'brief')
            yield* Effect.promise(() => writeFile(source, 'sunset\n'))
            const { id } = yield* task([
              'create',
              '--project',
              project,
              '--title',
              'Two scenes',
              '--file',
              `brief.txt=${source}`,
            ])
            yield* Effect.promise(() => rm(source))
            if (scenario === 'approved revision') {
              const first = yield* claim({ providers: ['local'] })
              assert.isDefined(first)
              yield* report(
                first,
                { state: 'failed', reason: 'could_not_run' },
                0,
              )
            }
            const root = join(dir.path, 'boxes')
            const provider = yield* localSandboxProvider({ root })
            const { stop } = yield* runWithFakes([], {
              blobs,
              adapter: null,
              secrets: [],
              path: process.env.PATH,
              provider: () => provider,
            })
            if (scenario === 'MOV disguised as MP4') {
              const result = yield* task(['wait', id, '--timeout', '30s'], 3)
              yield* stop
              assert.equal(result.state, 'needs_decision')
              const runs = Object.values((yield* foldTask(app, id)).runs)
              const checks = runs.filter((r) => r.stage === 'technical')
              assert.lengthOf(checks, 3)
              for (const check of checks)
                assert.deepInclude(check.result, { ok: false })
              assert.isFalse(
                runs.some((r) => r.stage === 'review' || r.stage === 'deliver'),
              )
              assert.isFalse(
                (yield* readThread(app, id)).some(
                  (e) => e.type === 'gate.opened',
                ),
              )
              return
            }
            const inspect = Effect.fnUntraced(function* (
              gate: string,
              folder: string,
            ) {
              yield* task(['wait', id, '--timeout', '30s'], 4)
              const { digest } = yield* task(['approval', 'show', id, gate])
              const destination = join(dir.path, folder)
              const result = yield* task([
                'download',
                id,
                '--approval',
                gate,
                '--digest',
                digest,
                '-o',
                destination,
              ])
              assert.isTrue(result.verified)
              return { digest, destination }
            })
            const review = yield* inspect('creative', 'review')
            yield* Effect.promise(async () => {
              assert.equal(
                await readFile(join(review.destination, 'brief.txt'), 'utf8'),
                'sunset\n',
              )
              const catalogue = JSON.parse(
                await readFile(
                  join(review.destination, 'catalogue.json'),
                  'utf8',
                ),
              )
              assert.sameMembers(
                catalogue
                  .filter((f: { available: boolean }) => f.available)
                  .map((f: { path: string }) => f.path),
                ['brief.txt', 'preview.mp4'],
              )
              assert.isAbove(
                catalogue.find((f: { path: string }) => f.path === 'first.avi')
                  .size,
                defaults.mcp.bodyBytes,
              )
            })
            yield* task(['reject', id, 'creative', '--digest', review.digest])
            const next = yield* inspect('creative', 'second')
            yield* task(['approve', id, 'creative', '--digest', next.digest])
            const rejected = yield* inspect('release', 'rejected')
            yield* task(['reject', id, 'release', '--digest', rejected.digest])
            const last = yield* inspect('creative', 'third')
            yield* task(['approve', id, 'creative', '--digest', last.digest])
            const approved = yield* inspect('release', 'approved')
            assert.notEqual(approved.digest, rejected.digest)
            const stale = yield* task(
              ['approve', id, 'release', '--digest', rejected.digest],
              1,
            )
            assert.equal(stale.error.code, 'digest_mismatch')
            yield* task(['approve', id, 'release', '--digest', approved.digest])
            yield* task(['wait', id, '--timeout', '15s'])
            yield* stop
            assert.deepEqual(yield* Effect.promise(() => readdir(root)), [])
            const runs = Object.values((yield* foldTask(app, id)).runs)
            assert.equal(runs.find((r) => r.stage === 'script')?.attempt, 2)
            for (const stage of ['clips', 'narration'])
              assert.lengthOf(
                runs.filter((r) => r.stage === stage),
                1,
              )
            const audio = join(dir.path, 'audio.wav')
            yield* task(['download', id, 'narration.wav', '-o', audio])
            const bytes = yield* Effect.promise(() => readFile(audio))
            assert.isTrue(bytes.includes(0))
            assert.throws(() =>
              new TextDecoder('utf8', { fatal: true }).decode(bytes),
            )
            for (const path of ['cut.mp4', 'preview.mp4']) {
              const copy = join(dir.path, path)
              yield* task(['download', id, `delivery/${path}`, '-o', copy])
              yield* Effect.promise(async () => {
                const delivered = await readFile(copy)
                assert.isTrue(
                  delivered.equals(
                    await readFile(join(approved.destination, path)),
                  ),
                )
                assert.isFalse(
                  delivered.equals(
                    await readFile(join(rejected.destination, path)),
                  ),
                )
              })
            }
          }).pipe(Effect.provide(Admission.trustedLocal)),
        TransactionClock.layer,
      ),
    60000,
  )
