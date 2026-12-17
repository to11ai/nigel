import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { assert } from '@effect/vitest'
import { Effect } from 'effect'
import { ContentCheck } from '../../src/api/content.ts'
import { listenForApi } from '../../src/api/server.ts'
import { fileActions } from '../../src/engine/background.ts'
import { localBlobs } from '../../src/runner/blobs.ts'
import { Admission } from '../../src/runs/admission.ts'
import { Database } from '../../src/store/database.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { alice } from '../helpers/store.ts'
import { invoke } from './task.ts'

export const mediaApi = Effect.fnUntraced(function* (dir: string) {
  const objects = join(dir, 'objects')
  yield* Effect.promise(() => mkdir(objects, { mode: 0o700 }))
  const blobs = localBlobs(objects)
  const token = 'local-control'
  const port = yield* listenForApi(token, yield* Database, {
    actions: yield* fileActions,
    blobs,
    writes: {
      user: alice,
      clock: yield* TransactionClock,
      admission: yield* Admission,
      content: ContentCheck.local(
        Effect.succeed({
          token,
          stored: new Map(),
          declared: [],
          environment: {},
        }),
      ),
    },
  })
  const task = (args: string[], code = 0) =>
    Effect.promise(async () => {
      const result = await invoke([...args, '--json'], {
        env: { NIGEL_URL: `http://127.0.0.1:${port}`, NIGEL_TOKEN: token },
      })
      assert.equal(
        result.code,
        code,
        [...result.stderr, ...result.stdout].join('\n'),
      )
      return JSON.parse(result.stdout.join('\n'))
    })
  return { task, blobs }
})
