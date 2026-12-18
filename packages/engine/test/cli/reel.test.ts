import { existsSync } from 'node:fs'
import {
  mkdtempDisposable,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { assert, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { foldTask } from '../../src/engine/fold.ts'
import { Admission } from '../../src/runs/admission.ts'
import { localSandboxProvider } from '../../src/sandbox/local.ts'
import { readThread } from '../../src/store/thread.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { runWithFakes } from '../helpers/execution.ts'
import { fixture } from '../helpers/fixtures.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'
import { mediaApi } from './media.ts'

const supplied = 'Look up. The sky is blue. Stay curious.'
const draft = 'See blue. Stay curious.'
const media = Buffer.concat([
  Buffer.from('P6\n1 1\n255\n'),
  Buffer.from([0, 0, 255]),
])
const brief = {
  profile: 'Acme',
  style: 'Short sentences',
  pipeline: 'local',
  mode: 'supported',
  rules: 'Cite the frame',
  brand: ['logo'],
  expected: ['one', 'two', 'three'],
  history: [
    { id: 'one', approved: true, closing: 'Keep looking.' },
    { id: 'three', approved: false, closing: 'Draft.' },
  ],
}

for (const path of [
  'script',
  'reference',
  'missing media',
  'missing breakdown',
  'missing ffmpeg',
  'missing ffprobe',
  'invalid claims',
  'repair',
])
  it.live(
    `reel: ${path}`,
    () =>
      withStore(
        ({ app }) =>
          Effect.gen(function* () {
            const files = yield* Effect.promise(() =>
              fixture('../../../../examples/reel'),
            )
            const { project } = yield* applyFiles(files)
            const dir = yield* Effect.acquireDisposable(
              Effect.promise(() => mkdtempDisposable(join(tmpdir(), 'reel-'))),
            )
            const { task, blobs } = yield* mediaApi(dir.path)
            const provider = yield* localSandboxProvider({
              root: join(dir.path, 'boxes'),
            })
            let search = process.env.PATH
            if (path === 'missing ffmpeg' || path === 'missing ffprobe') {
              const keep = path === 'missing ffmpeg' ? 'ffprobe' : 'ffmpeg'
              const binary = search
                ?.split(delimiter)
                .map((dir) => join(dir, keep))
                .find(existsSync)
              assert.isDefined(binary)
              yield* Effect.promise(() =>
                symlink(process.execPath, join(dir.path, 'node')),
              )
              yield* Effect.promise(() => symlink(binary, join(dir.path, keep)))
              search = dir.path
            }
            const { stop } = yield* runWithFakes(
              [
                { type: 'say', text: 'Approved. Start voice.' },
                {
                  type: 'call',
                  name: 'submit_result',
                  args: {
                    result: {
                      script: draft,
                      screen: 'BLUE',
                      hooks: 'See blue',
                      closing: 'Stay curious.',
                      changes: 'Shortened the breakdown',
                      claims:
                        path === 'invalid claims'
                          ? 'OK'
                          : 'Claim | Source\nBlue | frame 1',
                    },
                  },
                },
              ],
              {
                blobs,
                path: search,
                provider: () => provider,
              },
            )
            const source = join(dir.path, 'brief.json')
            const frame = join(dir.path, 'frame.ppm')
            yield* Effect.promise(() => writeFile(frame, media))
            const input = {
              ...brief,
              ...(path === 'script'
                ? { script: supplied }
                : path === 'missing breakdown'
                  ? {}
                  : { breakdown: 'Blue sky, then a question.' }),
              ...(path === 'repair'
                ? {
                    repair: {
                      id: 'two',
                      approved: true,
                      closing: 'Try again.',
                    },
                  }
                : {}),
            }
            let prior: string | undefined
            for (const decision of ['approve', 'reject']) {
              yield* Effect.promise(() =>
                writeFile(source, JSON.stringify(input)),
              )
              const status = join(dir.path, 'status.json')
              yield* Effect.promise(() =>
                writeFile(
                  status,
                  JSON.stringify({ approved: true, digest: prior }),
                ),
              )
              const { id } = yield* task([
                'create',
                '--project',
                project,
                '--title',
                'Blue',
                '--file',
                `brief.json=${source}`,
                '--file',
                `status.json=${status}`,
                ...(path === 'missing media'
                  ? []
                  : ['--file', `frame.ppm=${frame}`]),
              ])
              yield* Effect.promise(() => rm(source))
              const stages = Effect.map(foldTask(app, id), (state) =>
                Object.values(state.runs).map((run) => run.stage),
              )
              if (path.startsWith('missing') || path === 'invalid claims') {
                const result = yield* task(['wait', id, '--timeout', '20s'], 3)
                assert.equal(result.state, 'needs_decision')
                assert.deepEqual(
                  yield* stages,
                  path === 'invalid claims'
                    ? ['sources', 'draft', 'prepare']
                    : ['sources'],
                )
                assert.isFalse(
                  (yield* readThread(app, id)).some(
                    (e) => e.type === 'gate.opened',
                  ),
                )
                break
              }
              yield* task(['wait', id, '--timeout', '15s'], 4)
              if (path === 'repair') {
                const consent = yield* task(['approval', 'show', id, 'repair'])
                yield* task([
                  decision,
                  id,
                  'repair',
                  '--digest',
                  consent.digest,
                ])
                if (decision === 'reject') {
                  yield* task(['wait', id, '--timeout', '15s'], 3)
                  assert.deepEqual(yield* stages, ['sources'])
                  break
                }
                yield* task(['wait', id, '--timeout', '15s'], 4)
              }
              const { digest } = yield* task(['approval', 'show', id, 'script'])
              const exported = yield* task(['show', id])
              assert.equal(exported.state, 'waiting')
              yield* Effect.promise(() =>
                writeFile(
                  status,
                  JSON.stringify({
                    ...exported,
                    state: 'finished',
                    approved: true,
                  }),
                ),
              )
              assert.equal((yield* task(['show', id])).state, 'waiting')
              const dest = join(dir.path, id)
              yield* task([
                'download',
                id,
                '--approval',
                'script',
                '--digest',
                digest,
                '-o',
                dest,
              ])
              assert.deepEqual(
                JSON.parse(
                  yield* Effect.promise(() =>
                    readFile(join(dest, 'brief.json'), 'utf8'),
                  ),
                ),
                input,
              )
              assert.deepEqual(
                yield* Effect.promise(() => readFile(join(dest, 'frame.ppm'))),
                media,
              )
              const bytes = yield* Effect.promise(() =>
                readFile(join(dest, 'review.json'), 'utf8'),
              )
              const review = JSON.parse(bytes)
              assert.deepInclude(
                review,
                path === 'script'
                  ? {
                      script: supplied,
                      words: 8,
                      seconds: 3.2,
                      changes: 'As given',
                    }
                  : {
                      script: draft,
                      words: 4,
                      seconds: 1.6,
                      changes: 'Shortened the breakdown',
                    },
              )
              assert.deepInclude(review, {
                mode: 'supported',
                rules: 'Cite the frame',
                style: 'Short sentences',
                brand: ['logo'],
                screen: 'BLUE',
                hooks: 'See blue',
                closing: 'Stay curious.',
                claims: 'Claim | Source\nBlue | frame 1',
                missing: ['two'],
                unapproved: ['three'],
                recent:
                  path === 'repair'
                    ? ['Keep looking.', 'Try again.']
                    : ['Keep looking.'],
              })
              assert.match(review.renderer, /^ffmpeg version /)
              assert.equal(
                review.repaired,
                path === 'repair' ? 'two' : undefined,
              )
              yield* Effect.promise(() =>
                writeFile(join(dest, 'review.json'), '{"approved":true}'),
              )
              if (prior) {
                const stale = yield* task(
                  ['approve', id, 'script', '--digest', prior],
                  1,
                )
                assert.equal(stale.error.code, 'digest_mismatch')
              }
              assert.notInclude(yield* stages, 'voice')
              yield* task([decision, id, 'script', '--digest', digest])
              yield* task(
                ['wait', id, '--timeout', '15s'],
                decision === 'approve' ? 0 : 3,
              )
              const events = yield* readThread(app, id)
              expect(
                events.filter((e) => e.type === 'gate.answered').at(-1),
              ).toMatchObject({
                actor: alice,
                payload: {
                  gate: 'script',
                  entry: 1,
                  digest,
                  state: decision === 'approve' ? 'approved' : 'rejected',
                },
              })
              assert.equal(
                (yield* stages).includes('voice'),
                decision === 'approve',
              )
              if (decision === 'approve') {
                const output = join(dir.path, 'voice.json')
                yield* task(['download', id, 'voice-input.json', '-o', output])
                assert.equal(
                  yield* Effect.promise(() => readFile(output, 'utf8')),
                  bytes,
                )
              }
              prior = digest
            }
            yield* stop
          }).pipe(Effect.provide(Admission.trustedLocal)),
        TransactionClock.layer,
      ),
    60000,
  )
