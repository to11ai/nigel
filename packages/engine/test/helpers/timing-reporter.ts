import type { Reporter, TestCase } from 'vitest/node'
import {
  checkpoint,
  postgresFailure,
  waitClaims,
} from '../../../../scripts/checkpoint.ts'

function record(test: TestCase) {
  const diagnostic = test.diagnostic()
  const timing = test.meta().timing
  const file = test.module.relativeModuleId
  const state = test.result().state
  return {
    file: /^[a-zA-Z0-9_./-]{1,160}$/.test(file) ? file : null,
    id: /^-?[0-9_]{1,64}$/.test(test.id) ? test.id : null,
    worker: test.module.diagnostic().workerId || null,
    state,
    start: diagnostic?.startTime ?? null,
    // Why: Vitest can mark a case failed before cleanup finishes. Its
    // diagnostic gives zero even if the worker never recorded an attempt.
    ms:
      diagnostic && state !== 'pending' && test.attempts().length > 0
        ? Math.round(diagnostic.duration)
        : null,
    omitted: timing?.omitted ?? null,
    checkpoint: state === 'failed' ? checkpoint(timing?.checkpoint) : undefined,
    postgres:
      state === 'failed' ? postgresFailure(timing?.postgres) : undefined,
    wait:
      state === 'failed' && timing?.wait
        ? { ...timing.wait, claims: waitClaims(file, timing.wait) }
        : undefined,
    spans:
      timing?.spans.map(({ phase, start, ms, outcome }) => ({
        phase,
        start,
        ms,
        outcome,
      })) ?? null,
  }
}

export default class TimingReporter implements Reporter {
  readonly local: boolean
  private started = false
  private nextCase = 0
  private samples = 0
  constructor(local: boolean) {
    this.local = local
  }

  onTestCaseReady: Reporter['onTestCaseReady'] = () => {
    if (this.local || this.started) return
    this.started = true
    console.log('nigel-progress tests-start')
  }

  onTestCaseResult: Reporter['onTestCaseResult'] = (test) => {
    if (this.local || this.samples >= 60 || test.result().state === 'skipped')
      return
    const now = performance.now()
    if (now < this.nextCase) return
    this.samples++
    this.nextCase = now + 10000
    console.log('nigel-progress case')
  }

  onInit: Reporter['onInit'] = (vitest) => {
    if (!this.local)
      console.log(
        'nigel-settings',
        JSON.stringify({
          workers: vitest.config.maxWorkers,
          seed: vitest.getSeed(),
        }),
      )
  }

  onTestRunEnd: Reporter['onTestRunEnd'] = (modules, errors, reason) => {
    if (!this.local && reason === 'passed' && !errors.length) return
    const cases = modules
      .filter((m) => m.project.name === 'database')
      .flatMap((m) => [...m.children.allTests()])
      .filter((test) => test.result().state !== 'skipped')
      .map(record)
    const failures = cases.filter((test) => test.state === 'failed')
    const pending = cases.filter(
      (test) => test.state === 'pending' && test.start !== null,
    )
    const others = cases.filter((test) => test.state === 'passed')
    const focus = failures[0]
    if (focus?.start != null && focus.ms != null) {
      const start = focus.start
      const end = start + focus.ms
      const overlap = (test: ReturnType<typeof record>) =>
        test.start === null || test.ms === null
          ? 0
          : Math.min(test.start + test.ms, end) - Math.max(test.start, start)
      others.sort((a, b) => overlap(b) - overlap(a))
    }
    const rows = [...failures, ...pending, ...others].slice(0, 16)
    console.log(
      'nigel-timing',
      JSON.stringify({ reason, omittedCases: cases.length - rows.length }),
    )
    for (const row of rows) console.log('nigel-timing', JSON.stringify(row))
  }
}
