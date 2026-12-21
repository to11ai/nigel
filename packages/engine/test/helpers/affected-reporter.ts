import { writeFileSync } from 'node:fs'
import type { Reporter } from 'vitest/node'

// Case ids distinguish repeated names without keeping messages or stacks.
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
      for (const test of module.children.allTests()) {
        const state = test.result().state
        const named = tiers && module.project.name === 'database'
        const id = `${file}#${named ? test.fullName : test.id}`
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
