import { writeFileSync } from 'node:fs'
import type { Reporter } from 'vitest/node'

// Case ids distinguish repeated names without keeping messages or stacks.
export default class AffectedReporter implements Reporter {
  onTestRunEnd: Reporter['onTestRunEnd'] = (modules, errors, reason) => {
    const output = process.env.NIGEL_AFFECTED_RESULTS
    if (!output) throw new Error('Run with pnpm test:affected')
    const ran: string[] = []
    const failures: string[] = []
    let incomplete = reason === 'interrupted' || errors.length > 0
    for (const module of modules) {
      const file = module.relativeModuleId
      if (module.errors().length) {
        failures.push(file)
        incomplete = true
      }
      for (const test of module.children.allTests()) {
        const state = test.result().state
        if (state !== 'passed' && state !== 'failed') {
          incomplete = true
          continue
        }
        ran.push(`${file}#${test.id}`)
        if (state === 'failed') failures.push(`${file}#${test.id}`)
      }
    }
    writeFileSync(output, JSON.stringify({ ran, failures, incomplete }))
  }
}
