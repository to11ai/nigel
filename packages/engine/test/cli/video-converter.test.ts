import { execFile } from 'node:child_process'
import {
  mkdtempDisposable,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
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
import { applyFiles } from '../helpers/snapshots.ts'
import { withStore } from '../helpers/store.ts'
import { mediaApi } from './media.ts'

const exec = promisify(execFile)

for (const scenario of ['conversion', 'bad input', 'missing output'])
  it.live(
    `video-converter without a harness: ${scenario}`,
    () =>
      withStore(
        ({ app }) =>
          Effect.gen(function* () {
            const files = yield* Effect.promise(() =>
              fixture('../../../../examples/video-converter'),
            )
            if (scenario === 'missing output')
              files['project.yaml'] = (files['project.yaml'] ?? '').replace(
                'file: converted.mp4',
                'file: absent.mp4',
              )
            const { project } = yield* applyFiles(files)
            const dir = yield* Effect.acquireDisposable(
              Effect.promise(() =>
                mkdtempDisposable(join(tmpdir(), 'converter-')),
              ),
            )
            const source = join(dir.path, 'recording.avi')
            if (scenario === 'bad input')
              yield* Effect.promise(() => writeFile(source, 'not a video'))
            else
              yield* Effect.promise(async () => {
                await exec('ffmpeg', [
                  '-v',
                  'error',
                  '-f',
                  'lavfi',
                  '-i',
                  'testsrc2=size=640x480:rate=20',
                  '-f',
                  'lavfi',
                  '-i',
                  'sine=frequency=440',
                  '-t',
                  '1',
                  '-c:v',
                  'rawvideo',
                  '-c:a',
                  'pcm_s16le',
                  source,
                ])
                assert.isAbove(
                  (await stat(source)).size,
                  defaults.mcp.bodyBytes,
                )
              })
            const { task, blobs } = yield* mediaApi(dir.path)
            const { id } = yield* task([
              'create',
              '--project',
              project,
              '--title',
              'Convert',
              '--file',
              `recording=${source}`,
            ])
            yield* Effect.promise(() => rm(source))
            const root = join(dir.path, 'boxes')
            const provider = yield* localSandboxProvider({ root })
            const { stop } = yield* runWithFakes([], {
              blobs,
              adapter: null,
              secrets: [],
              path: process.env.PATH,
              provider: () => provider,
            })
            const result = yield* task(
              ['wait', id, '--timeout', '15s'],
              scenario === 'conversion' ? 0 : 3,
            )
            yield* stop
            assert.deepEqual(yield* Effect.promise(() => readdir(root)), [])
            const runs = Object.values((yield* foldTask(app, id)).runs)
            assert.lengthOf(runs, 1)
            assert.deepInclude(runs[0]?.result, {
              ok: scenario !== 'bad input',
            })
            const events = yield* readThread(app, id)
            const attachments = events.filter(
              (e) => e.type === 'artifact.added',
            )
            if (scenario !== 'conversion') {
              assert.equal(result.state, 'needs_decision')
              assert.lengthOf(attachments, 1)
              assert.notInclude(
                events.map((e) => e.type),
                'task.finished',
              )
              if (scenario === 'missing output')
                assert.deepInclude(
                  events.find((e) => e.type === 'task.needs_decision')?.payload,
                  { files: [{ fault: 'missing', paths: ['absent.mp4'] }] },
                )
              return
            }
            assert.lengthOf(attachments, 2)
            const output = attachments[1]
            assert.isDefined(output)
            assert.isBelow(
              events.indexOf(output),
              events.findIndex((e) => e.type === 'task.finished'),
            )
            const destination = join(dir.path, 'download.mp4')
            const download = yield* task([
              'download',
              id,
              '--cursor',
              output.cursor,
              '-o',
              destination,
            ])
            assert.isTrue(download.verified)
            const { stdout } = yield* Effect.promise(() =>
              exec('ffprobe', [
                '-v',
                'error',
                '-count_frames',
                '-show_streams',
                '-show_format',
                '-of',
                'json',
                destination,
              ]),
            )
            const { streams, format } = JSON.parse(stdout)
            assert.include(format.format_name.split(','), 'mp4')
            assert.deepInclude(streams[0], {
              codec_name: 'h264',
              width: 640,
              height: 480,
              nb_read_frames: '20',
            })
            assert.equal(streams[1].codec_name, 'aac')
            for (const stream of streams) {
              assert.closeTo(Number(stream.start_time), 0, 0.05)
              assert.closeTo(Number(stream.duration), 1, 0.05)
            }
          }).pipe(Effect.provide(Admission.trustedLocal)),
        TransactionClock.layer,
      ),
    30000,
  )
