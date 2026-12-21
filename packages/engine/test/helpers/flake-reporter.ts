import { appendFileSync } from 'node:fs'
import type { Reporter, TestCase } from 'vitest/node'

function record(value: object) {
  const log = process.env.NIGEL_FLAKE_LOG
  if (!log) throw new Error('Run with pnpm test:flake')
  appendFileSync(log, `${JSON.stringify(value)}\n`)
}

// Vitest serializes assertion values before they reach the reporter.
function numericAssertionValue(value: unknown) {
  if (typeof value === 'number') return value
  if (typeof value === 'string' && /^-?\d+(?:\.\d+)?$/.test(value))
    return Number(value)
}

export default class FlakeReporter implements Reporter {
  readonly ran = new Set<string>()
  tiedTime = false

  onTestCaseResult(test: TestCase) {
    const result = test.result()
    if (result.state === 'passed' || result.state === 'failed') {
      this.ran.add(test.module.relativeModuleId)
      if (test.tags.includes('tied-time')) this.tiedTime = true
    }
    // Why: generated names, messages and stacks can contain private data.
    record({
      event: 'case',
      file: test.module.relativeModuleId,
      line: test.location?.line,
      id: test.id,
      state: result.state,
      matrix: test.meta().matrix,
      errors: result.errors?.map((error) => ({
        assertion: error.name === 'AssertionError',
        actual: numericAssertionValue(error.actual),
        expected: numericAssertionValue(error.expected),
      })),
    })
  }

  onTestRunEnd: Reporter['onTestRunEnd'] = (modules, errors, reason) => {
    for (const module of modules) {
      const moduleErrors = module.errors().length
      if (moduleErrors)
        record({ event: 'module', file: module.relativeModuleId, moduleErrors })
    }
    record({
      event: 'complete',
      reason,
      count: modules.reduce(
        (sum, module) => sum + [...module.children.allTests()].length,
        0,
      ),
      unhandledErrors: errors.length,
      files: [...this.ran],
      tiedTime: this.tiedTime,
    })
  }
}
