import { expect, test } from 'vitest'
import { filesUnder } from './source.ts'

// Why: a change waits for the lock of its own task and for nothing else, so
// two changes can never wait for each other. Every row that a change writes
// belongs to its task, and no row is shared between tasks. A statement that
// takes the lock of a row by name is therefore listed here, with what it
// locks and why no circle of waits can pass through it. A new one fails this
// test until it is listed. The guard reads comments too.

const folders = ['src/store', 'src/engine', 'src/runs']

// For each file, one line for each statement in it that names a lock.
const named: Readonly<Record<string, ReadonlyArray<string>>> = {
  'src/engine/background.ts': [
    'cleanup waits for creation under the upload id alone, then checks task visibility without locking another row',
  ],
  'src/engine/gates.ts': [
    'the row of the refusals of a person that a refused answer counts, after the task: a row of the refusals belongs to one task',
  ],
  'src/engine/needs.ts': [
    'each task of the project that a new task needs, after the project, one at a time in the order of their ids: the creation holds the locks of several tasks, and a change to a task waits for no other lock',
  ],
  'src/runs/fence.ts': [
    'a run of the task of a change, after the task: the fence, the claim, the heartbeat and the check of the leases lock the task first, and a run belongs to one task',
  ],
  'src/store/database.ts': [
    'the control plane session tries its advisory lock without waiting and takes no task or migration lock',
  ],
  'src/store/migrate.ts': [
    'the one advisory lock of a run of the migrations, which holds nothing else and which no change to a task takes',
  ],
  'src/store/migrations/0006_removal.sql': [
    'the event of a removal, in remove_payload: a change of its task calls it',
  ],
  'src/store/migrations/0007_retention.sql': [
    'the task of delete_stream_events: the change of that task calls it',
  ],
  'src/store/migrations/0034_removed_prompts.sql': [
    'the event of a removal, in the remove_payload that takes the prompts away as well: a change of its task calls it',
  ],
  'src/store/migrations/0043_removed_file_lists.sql': [
    'the event of a removal, in the remove_payload that takes file lists away as well: a change of its task calls it',
  ],
  'src/store/snapshots.ts': [
    'the project of an apply: an apply locks one project and no task',
  ],
  'src/store/with-task.ts': [
    'the task of a change, before anything else that the change touches',
    'the project of the creation of a task, before anything else that the creation touches: it takes the next number of the project, and the new task is no lock that another change can hold',
    'the upload id before insertion, shared between creations: only cleanup takes the exclusive lock and it waits on nothing else once held',
    'a run of that task, after the task: a run belongs to one task',
  ],
}

const lock =
  /\bfor\s+(?:no\s+key\s+)?update\b|\bfor\s+(?:key\s+)?share\b|\block\s+table\b|\bdo\s+update\b|\bpg_(?:try_)?advisory\w*/gi

// The lines of a text on which a statement names a lock. The words of a
// statement can lie on two lines.
function locksIn(text: string): number[] {
  return [...text.matchAll(lock)].map(
    (match) => text.slice(0, match.index).split('\n').length,
  )
}

test('every statement that names a lock in the store, the engine and the runs is listed', async () => {
  const found: string[] = []
  const files = await filesUnder(folders)
  for (const file of files) {
    const lines = locksIn(file.text)
    const listed = named[file.path]?.length ?? 0
    if (lines.length !== listed) {
      found.push(
        `${file.path} names a lock on the lines ${lines.join(', ')} and lists ${listed}`,
      )
    }
  }
  for (const path of Object.keys(named)) {
    if (!files.some((file) => file.path === path)) {
      found.push(`${path} is listed and is not there`)
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its pattern, so the pattern has tests too.
test('the guard finds each way to name a lock', () => {
  const texts = [
    "tx.query('select id from tasks where id = $1 for update')",
    "tx.query('select id from tasks where id = $1 FOR UPDATE')",
    'select id from tasks where id = $1\n   for\n   update',
    "tx.query('select id from tasks where id = $1 for no key update')",
    "tx.query('select id from tasks where id = $1 for update skip locked')",
    "tx.query('select id from tasks where id = $1 for update nowait')",
    "tx.query('select id from tasks where id = $1 for share')",
    "tx.query('select id from tasks where id = $1 for key share')",
    "tx.query('lock table tasks in exclusive mode')",
    'on conflict (digest) do update set size = excluded.size',
    'on conflict (digest) do\n  update set size = excluded.size',
    "tx.query('select pg_advisory_xact_lock($1)', [key])",
    "tx.query('select pg_try_advisory_lock($1)', [key])",
  ]
  expect(texts.filter((text) => locksIn(text).length !== 1)).toEqual([])
})

test('the guard gives the line of each lock', () => {
  expect(
    locksIn(
      'select 1;\nselect id from tasks for update;\n\nselect id from runs\n for share;',
    ),
  ).toEqual([2, 5])
})

test('the guard allows what names no lock', () => {
  const texts = [
    'on conflict (task, digest) do nothing',
    "tx.query('update tasks set title = $2 where id = $1', [task, title])",
    "tx.query('select id from tasks where id = $1', [task])",
    'grant select, insert, update, delete on runs to nigel_app;',
    '// The time of the last change, for updates of the board.',
    'const updated = row.updated_at',
    'for (const update of updates) apply(update)',
    'const shared = lock.table',
  ]
  expect(texts.filter((text) => locksIn(text).length > 0)).toEqual([])
})
