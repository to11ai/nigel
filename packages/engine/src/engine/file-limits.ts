import { Effect } from 'effect'
import type { ReadFile } from '../runs/input.ts'
import { defaults } from '../store/defaults.ts'
import type { TaskContext } from '../store/with-task.ts'

/**
 * Checks one tool call or all the files of one stage under the task lock.
 * Gives the cursors to replace and the limit reached at each refused path.
 * Why check together: none of the new files is in the thread yet.
 */
export const checkFiles = Effect.fnUntraced(function* (
  { task, tx }: TaskContext,
  files: ReadonlyArray<ReadFile & { path: string }>,
) {
  const replaces = new Map<string, string>()
  const faults = new Map<string, 'too_large' | 'paths' | 'task_size'>()
  if (files.length === 0) return { replaces, faults }
  // A path is taken while any file of it remains. The newest remaining
  // file is not current if a removed file replaced it. A removal of that
  // removal keeps `replaces` in turn, so look at every depth.
  const newest = yield* tx.query(
    `select path, cursor, cursor in (
       select jsonb_path_query(payload, '$.**.replaces') #>> '{}'
         from events where task = $1 and type = 'payload.removed'
     ) as replaced
       from (select distinct on (payload ->> 'path') payload ->> 'path' as path, cursor
               from events
              where task = $1 and type = 'artifact.added' and payload ? 'path'
              order by payload ->> 'path', position desc) latest`,
    [task.id],
  )
  const taken = new Set<string>()
  for (const row of newest) {
    taken.add(String(row.path))
    if (!row.replaced) replaces.set(String(row.path), String(row.cursor))
  }
  // The store keeps replaced files too, each digest once. Only the
  // digests in this batch need to leave the database.
  const [held] = yield* tx.query(
    `select coalesce(sum(size), 0)::bigint as bytes,
            jsonb_object_agg(digest, size) filter (where digest = any($2::text[])) as kept
       from (select payload ->> 'digest' as digest,
                    max((payload ->> 'size')::bigint) as size
               from events
              where task = $1 and type = 'artifact.added' and payload ? 'digest'
              group by 1) files`,
    [task.id, files.map(({ digest }) => digest)],
  )
  const kept = (held?.kept ?? {}) as Record<string, number>
  let bytes = Number(held?.bytes)
  const { paths, fileBytes, taskFileBytes } = defaults.tools
  for (const { path, digest, size } of files) {
    // Count the largest size reported for a digest, as the query does.
    const previous = kept[digest] ?? 0
    const more = Math.max(0, size - previous)
    if (size > fileBytes) faults.set(path, 'too_large')
    else if (!taken.has(path) && taken.size >= paths) faults.set(path, 'paths')
    else if (bytes + more > taskFileBytes) faults.set(path, 'task_size')
    else {
      taken.add(path)
      kept[digest] = previous + more
      bytes += more
    }
  }
  return { replaces, faults }
})
