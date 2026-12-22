import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { Effect } from 'effect'
import { createVitest } from 'vitest/node'
import { Database } from '../../src/store/database.ts'

assert(!process.env.NIGEL_TEST_DATABASE_URL, 'Use embedded PostgreSQL')
const files = process.argv.slice(2).map((file) => resolve(file))
const vitest = await createVitest({ run: true, watch: false, cache: false })
try {
  await vitest.standalone()
  // Why exact specifications: Vitest's CLI path filters also match substrings.
  const specs = files.flatMap((file) => {
    const matches = vitest.getModuleSpecifications(file)
    assert.equal(matches.length, 1, `Expected one project for ${file}`)
    return matches
  })
  const { testModules, unhandledErrors } =
    await vitest.runTestSpecifications(specs)
  assert.equal(unhandledErrors.length, 0)
  const results = testModules.map((module) => {
    const file = module.relativeModuleId
    const project = module.project.name
    assert(project === 'pure' || project === 'database')
    const cases = [...module.children.allTests()].map((test) => {
      assert.equal(test.result().state, 'passed', `${file} > ${test.fullName}`)
      return test.fullName
    })
    assert(cases.length, `No cases in ${file}`)
    const { collectDuration, duration } = module.diagnostic()
    return { file, project, cases, importMs: collectDuration, testMs: duration }
  })
  let cluster = null
  if (results.some(({ project }) => project === 'database')) {
    const context = vitest.getProjectByName('database').getProvidedContext()
    assert.equal(context.databaseTemplate, 'nigel_migrated')
    const [row] = await Effect.runPromise(
      Effect.gen(function* () {
        const owner = yield* Database.connect(context.databaseOwnerAddress)
        return yield* owner.query(
          'select system_identifier::text as id from pg_control_system()',
        )
      }).pipe(Effect.scoped),
    )
    assert(typeof row?.id === 'string' && row.id)
    cluster = row.id
  }
  // Keep the report separate from Vitest output and progress messages.
  writeFileSync(3, JSON.stringify({ cluster, results }))
} finally {
  await vitest.close()
}
