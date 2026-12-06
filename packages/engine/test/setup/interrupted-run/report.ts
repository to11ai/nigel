// Prints the process id and the folder of the server on a line of its own, so
// that the test can look for both after the run.
// With EXIT_BEFORE_TEARDOWN=1 the run then exits before its teardown.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Effect } from 'effect'
import type { TestProject } from 'vitest/node'
import { Database } from '../../../src/store/database.ts'

export async function setup(project: TestProject): Promise<void> {
  const [row] = await Effect.runPromise(
    Database.connect(project.getProvidedContext().databaseOwnerAddress).pipe(
      Effect.flatMap((owner) => owner.query('show data_directory')),
      Effect.scoped,
    ),
  )
  const folder = String(row?.data_directory)
  const pidFile = await readFile(join(folder, 'postmaster.pid'), 'utf8')
  const pid = Number.parseInt(pidFile, 10)
  // Why the wait: on a pipe the write can be asynchronous, and an exit right
  // after it could end the process before the test reads the line.
  await new Promise<void>((done) =>
    process.stdout.write(`\nserver ${JSON.stringify({ pid, folder })}\n`, () =>
      done(),
    ),
  )
  if (process.env.EXIT_BEFORE_TEARDOWN === '1') process.exit(1)
}
