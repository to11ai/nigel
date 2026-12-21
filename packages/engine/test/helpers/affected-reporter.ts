import { writeFileSync } from 'node:fs'
import type { Reporter } from 'vitest/node'

// Why pair pure names with ids: only the database inventory requires unique
// full names, and a positional id alone cannot reveal a rename between runs.
export default class AffectedReporter implements Reporter {
  onTestRunEnd: Reporter['onTestRunEnd'] = (modules, errors, reason) => {
    const output = process.env.NIGEL_AFFECTED_RESULTS
    if (!output) throw new Error('Run with pnpm test:affected')
    const ran: string[] = []
    const excluded: string[] = []
    const failures: string[] = []
    const database: { file: string; name: string; projectName: string }[] = []
    const tiers = process.env.NIGEL_AFFECTED_TIERS === '1'
    let incomplete = reason === 'interrupted' || errors.length > 0
    for (const module of modules) {
      const file = module.relativeModuleId
      if (module.errors().length) {
        failures.push(file)
        incomplete = true
      }
      if (tiers) {
        for (const suite of module.children.allSuites()) {
          if (!suite.errors().length) continue
          failures.push(`${file}#suite:${suite.id}:${suite.fullName}`)
          incomplete = true
        }
      }
      const named = tiers && module.project.name === 'database'
      for (const test of module.children.allTests()) {
        const state = test.result().state
        const key = named
          ? test.fullName
          : tiers
            ? `${test.id}:${test.fullName}`
            : test.id
        const id = `${file}#${key}`
        // A contributor's server decides its own settings and logins.
        if (
          state === 'skipped' &&
          process.env.NIGEL_TEST_DATABASE_URL &&
          file === 'test/store/database.test.ts' &&
          test.parent.type === 'suite' &&
          test.parent.name === 'the test server'
        ) {
          excluded.push(id)
          continue
        }
        if (state !== 'passed' && state !== 'failed') {
          incomplete = true
          continue
        }
        if (named)
          database.push({
            file: module.moduleId,
            name: test.fullName,
            projectName: module.project.name,
          })
        ran.push(id)
        if (state === 'failed') failures.push(id)
      }
    }
    writeFileSync(
      output,
      JSON.stringify({
        ran,
        excluded,
        failures,
        incomplete,
        database: tiers ? database : undefined,
      }),
    )
  }
}
