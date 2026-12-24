import { deepStrictEqual } from 'node:assert'

const redirect = (timing: string) =>
  `a late result reply cannot block a redirect or restore its dropped result (comment: ${timing})`

export const scenarios = new Map<string, [string, string, ...string[]]>([
  [
    'issue',
    [
      'test/e2e/issue.acceptance.ts',
      'installed issue journey cleans up on success',
      'installed issue journey cleans up on failure',
    ],
  ],
  [
    'questions',
    [
      'test/cli/journey.test.ts',
      'publishes the reviewed revision and verifies the receipt through the executable',
    ],
  ],
  [
    'redirect',
    [
      'test/runner/wait.test.ts',
      redirect('same heartbeat'),
      redirect('held'),
      redirect('pending'),
    ],
  ],
  [
    'restart',
    [
      'test/e2e/restart.acceptance.ts',
      'holds detached work across repeated crashes with intact evidence',
      'holds detached work across repeated crashes with missing evidence',
    ],
  ],
  [
    'replay',
    [
      'test/e2e/nigel-builds-nigel.test.ts',
      'an issue goes from triage to a met outcome',
    ],
  ],
  [
    'publication',
    [
      'test/e2e/publication.test.ts',
      'restart after queue and lost publication report with complete history',
      'restart after queue and lost publication report with unknown history',
    ],
  ],
  [
    'cancel',
    [
      'test/runner/runner.test.ts',
      'a heartbeat ends a cancelled hanging attempt and frees its place',
    ],
  ],
  [
    'masking',
    [
      'test/runner/runner.test.ts',
      'setup, start and the harness get only their own variables and mask the whole attempt',
    ],
  ],
  [
    'isolation',
    [
      'test/runner/editorial.test.ts',
      'two editors judge the approved article independently over call',
      'two editors judge the approved article independently over http',
    ],
  ],
])

export function select(names: string[]) {
  return [...new Set(names.length ? names : scenarios.keys())].flatMap(
    (scenario) => {
      const entry = scenarios.get(scenario)
      if (!entry) throw new Error(`Unknown scenario: ${scenario}`)
      const [file, ...cases] = entry
      return cases.map((name) => ({ file, name }))
    },
  )
}

export function caseOutcomes(raw: string) {
  const count = select([]).length
  const states =
    raw.length === count && /^[PF?]+$/.test(raw) ? raw : '?'.repeat(count)
  const outcomes: Record<string, string> = {}
  let offset = 0
  for (const [scenario, [, ...cases]] of scenarios) {
    outcomes[scenario] = states.slice(offset, offset + cases.length)
    offset += cases.length
  }
  return { scenarios: outcomes, completePass: states === 'P'.repeat(count) }
}

type Case = { file: string; name: string }

export function verify(
  selected: Case[],
  results: (Case & { state: string })[],
) {
  const key = ({ file, name }: Case) => `${file}: ${name}`
  const expected = new Set(selected.map(key))
  deepStrictEqual(
    results
      .filter(
        (result) => result.state !== 'skipped' || expected.has(key(result)),
      )
      .map((result) => [key(result), result.state])
      .sort(),
    selected.map((item) => [key(item), 'passed']).sort(),
  )
}
