import { scenarios } from '../packages/engine/test/e2e/scenarios.ts'

type Run = {
  repository: string
  path: string
  event: string
  head_branch: string
  head_sha: string
  id: number
  run_attempt: number
  status: string
  conclusion: string
}

type Issue = {
  number: number
  title: string
  evidence: string[]
  notification: 'sending' | 'sent' | 'missing owner' | 'failed'
}

export function investigations(
  owners: ReadonlyMap<string, string>,
  notify: (thread: string, message: string) => Promise<void>,
) {
  const issues = new Map<string, Issue>()

  async function record(scenario: string, title: string, run: Run) {
    let issue = issues.get(title)
    if (!issue) {
      issue = {
        number: issues.size + 1,
        title,
        evidence: [],
        notification: 'missing owner',
      }
      issues.set(title, issue)
    }
    const summary = `Run ${run.id} attempt ${run.run_attempt} at ${run.head_sha}`
    if (!issue.evidence.includes(summary)) issue.evidence.push(summary)
    if (issue.notification === 'sent' || issue.notification === 'sending')
      return
    const owner = owners.get(scenario)
    if (!owner) {
      issue.notification = 'missing owner'
      return
    }
    // Why: all deliveries share this fixture. Claim before yielding to the sender.
    issue.notification = 'sending'
    try {
      await notify(owner, `Investigate #${issue.number}: ${title}`)
      issue.notification = 'sent'
    } catch {
      issue.notification = 'failed'
    }
  }

  async function route(
    run: Run,
    artifact: {
      repository: string
      runId: number
      name: string
      report: unknown
    },
  ) {
    const { report } = artifact
    if (
      run.repository !== 'to11ai/nigel' ||
      run.path !== '.github/workflows/deterministic.yml' ||
      run.event !== 'schedule' ||
      run.head_branch !== 'main' ||
      run.status !== 'completed' ||
      run.conclusion !== 'failure' ||
      typeof run.head_sha !== 'string' ||
      !/^[0-9a-f]{40}$/.test(run.head_sha) ||
      !Number.isSafeInteger(run.id) ||
      run.id < 1 ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1 ||
      artifact.repository !== run.repository ||
      artifact.runId !== run.id ||
      artifact.name !== `deterministic-${run.id}-${run.run_attempt}` ||
      !report ||
      typeof report !== 'object' ||
      !('event' in report) ||
      report.event !== run.event ||
      !('revision' in report) ||
      report.revision !== run.head_sha ||
      !('attempt' in report) ||
      report.attempt !== run.run_attempt ||
      !('passed' in report) ||
      report.passed !== false ||
      !('scenarios' in report) ||
      !report.scenarios ||
      typeof report.scenarios !== 'object' ||
      Object.keys(report.scenarios).length !== scenarios.size
    )
      return
    const states = new Map(Object.entries(report.scenarios))
    const failures: [string, string][] = []
    for (const [name, [, ...cases]] of scenarios) {
      const value = states.get(name)
      if (
        typeof value !== 'string' ||
        value.length !== cases.length ||
        /[^PF?]/.test(value)
      )
        return
      for (const index of cases.keys()) {
        if (value[index] === 'F') {
          failures.push([
            name,
            `Scheduled acceptance: ${name} case ${index + 1}`,
          ])
        }
      }
    }
    if (!failures.length)
      failures.push(['suite', 'Scheduled acceptance: suite'])
    await Promise.all(failures.map(([name, title]) => record(name, title, run)))
  }
  return { route, issues }
}
