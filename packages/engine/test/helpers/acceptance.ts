import { resolve } from 'node:path'
import { Effect, Predicate, type Schema } from 'effect'
import { stageScript } from '../../src/cases/agent.ts'
import { readDefinitionDir } from '../../src/definition/read.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { type Command, fakeSandboxProvider } from '../../src/sandbox/fake.ts'

const root = resolve(import.meta.dirname, '../../../..')
const base = 'a'.repeat(40)
const tree = 'e'.repeat(40)
const repository = 'acme/api'
const url = `https://github.com/${repository}/pull/7`
export const acceptanceSecrets = [
  ['ANTHROPIC_API_KEY', 'auth-value'],
  ['FACTORY_PUSH_TOKEN', 'push-value'],
  ['GH_TOKEN', 'read-value'],
] as const
export const issue = {
  title: 'Document the expiry response',
  body: 'expiry: Show HTTP 410 for expired links.',
  labels: ['requirements:expiry'],
}
export const merged = {
  number: 7,
  target: 'main',
  head: 'c'.repeat(40),
  landed: 'f'.repeat(40),
}
const plan = {
  steps: ['Document expiry'],
  files: ['README.md'],
  tests: ['Check the example'],
  risks: ['Confusing missing and expired links'],
}
const blocker = {
  id: 'expiry',
  severity: 'high',
  route: 'correct',
  location: { path: 'README.md', side: 'new', line: 3 },
  failure: 'Example shows 404 instead of 410.',
  suggestion: 'Show 410 on expiry.',
  evidence: 'README.md:3 returns 404.',
}

/** Keep these instances across restarts. A fresh task needs a fresh script. */
export const acceptanceFakes = Effect.fnUntraced(function* (
  scenario: 'restart' | 'revision' = 'restart',
) {
  const files = yield* readDefinitionDir(resolve(root, '.nigel'), { root })
  const revision = scenario === 'revision'
  const approved = { plan: 2, approval: revision ? 2 : 1 }
  const identities = revision
    ? [{ plan: 1, approval: 1 }, approved]
    : [approved]
  const first = {
    base,
    head: 'b'.repeat(40),
    entry: 1,
    round: revision ? 2 : 1,
  }
  const revised = { ...first, head: merged.head, round: first.round + 1 }
  const builds = [first, revised]
  const attempts = revision
    ? [{ ...first, head: '9'.repeat(40), round: 1 }, ...builds]
    : builds
  const stages = issueScript(
    {
      triage: [{ kind: 'change', small: false, security: false, base }],
      plan: [plan, { ...plan, steps: [...plan.steps, 'Name HTTP 410'] }],
      plan_review: [
        {
          findings: [
            {
              severity: revision ? 'medium' : 'high',
              detail: 'Specify the expiry status.',
            },
          ],
        },
        { findings: [] },
      ],
      plan_identity: identities.map(() => ({ exit_code: 0 })),
      approved_plan: [{ exit_code: 0, result: approved }],
      implement: attempts.map(({ head }) => ({ head })),
      check: attempts.map((build) =>
        build.round < first.round
          ? {
              exit_code: 1,
              result: {
                ...build,
                classification: 'regression',
                tree: '8'.repeat(40),
                reports: { head: { tail: 'Expected 410 at expiry' } },
              },
            }
          : {
              exit_code: 0,
              result: {
                ...build,
                classification: 'passed',
                tree: build.head === first.head ? 'd'.repeat(40) : tree,
              },
            },
      ),
      measure: builds.map(({ head }) => ({
        exit_code: 0,
        result: {
          base,
          head,
          mergeBase: base,
          files: [{ path: 'README.md' }],
          additions: 3,
          deletions: 0,
          small: true,
          security: false,
          specialists: [],
          evaluateSkills: false,
          patchAvailable: true,
        },
      })),
      evaluate: builds.map(({ head }) => ({
        exit_code: 0,
        result: { base, head, status: 'skipped', reason: 'Documentation only' },
      })),
      standards_review: builds.map(() => ({
        status: 'complete',
        summary: 'No violations.',
      })),
      requirements_review: [
        { status: 'complete', summary: blocker.failure },
        { status: 'complete', summary: 'Example now shows 410.' },
      ],
      review_verdict: [
        {
          exit_code: 0,
          result: { verdict: 'correct', sources: ['requirements_review'] },
        },
        { exit_code: 0, result: { verdict: 'pass', sources: [] } },
      ],
      correct: [{ exit_code: 0 }],
      answer: [
        {
          status: 'complete',
          summary: 'Changed 404 to 410.',
          followUps: false,
        },
      ],
      prepare_requirements: [{ exit_code: 0, result: { valid: true } }],
      conformance: [
        {
          ...revised,
          comparisons: [
            {
              step: 'Document expiry',
              status: 'matched',
              evidence: 'README shows an expired link.',
            },
            {
              step: 'Name HTTP 410',
              status: 'matched',
              evidence: 'Example returns 410.',
            },
          ],
        },
      ],
      pull_request: [
        {
          exit_code: 0,
          result: {
            ...revised,
            repository,
            url,
            number: merged.number,
            target: merged.target,
            ticket: 2,
            parent: 1,
            tree,
          },
        },
      ],
      eligibility: [
        {
          exit_code: 0,
          result: {
            status: 'eligible',
            authority: 'denied',
            reasons: [],
            revision: {
              url,
              branch: merged.target,
              head: revised.head,
              base,
              tree,
              merge: '1'.repeat(40),
              updatedAt: '2026-12-13T00:00:00Z',
            },
          },
        },
      ],
      verify_merge: [
        {
          exit_code: 0,
          result: { verified: true, repository, ...merged, tree },
        },
      ],
      outcome: [
        {
          landed: merged.landed,
          verdict: 'met',
          evidence: 'The landed README shows 410 on expiry.',
        },
      ],
    },
    {
      plan_identity: identities.map((identity) => [
        ['plan-identity.json', JSON.stringify(identity)],
      ]),
      standards_review: builds.map(() => [
        ['standards.json', '{"findings":[]}'],
      ]),
      requirements_review: [
        [['requirements.json', JSON.stringify({ findings: [blocker] })]],
        [['requirements.json', '{"findings":[]}']],
      ],
      review_verdict: [
        [['findings.json', JSON.stringify({ findings: [blocker] })]],
        [['findings.json', '{"findings":[]}']],
      ],
      answer: [[['answers.json', '{"id":"expiry","disposition":"fixed"}']]],
      prepare_requirements: [
        [
          [
            'requirements-handoff.json',
            '{"id":"expiry","answer":"Changed 404 to 410."}',
          ],
        ],
      ],
    },
  )
  const harness = yield* fakeHarnessAdapter({
    name: 'claude-code',
    script: stages.script,
  })
  const sandbox = yield* fakeSandboxProvider({
    name: 'local',
    answer: stages.answer,
  })
  return {
    files,
    harness,
    sandbox,
    merged,
    script: stages.script,
    answer: stages.answer,
    recheck: stages.recheck,
    problems: stages.problems,
    task: issue,
    secrets: acceptanceSecrets,
  }
})

// A move back to check starts a new build entry on the same head. Repeat
// only the work already seen in this round, with fresh idempotency keys.
function issueScript(
  results: Record<string, Array<Record<string, Schema.Json>>>,
  outputs: Record<string, Array<Array<[string, string]>>>,
) {
  const stages = stageScript(results, outputs)
  return {
    ...stages,
    answer(command: Command) {
      const answer = stages.answer(command)
      const { NIGEL_STAGE, VISIT } = command.env
      if (
        NIGEL_STAGE !== 'prepare_requirements' ||
        typeof answer.result !== 'object' ||
        answer.result === null
      )
        return answer
      return { ...answer, result: { ...answer.result, visit: Number(VISIT) } }
    },
    recheck(visits: Readonly<Record<string, number>>, stage: string) {
      const round = visits.check
      if (round !== 1 && round !== 2) throw new Error('Unexpected check')
      const repeat = ['check', 'measure', 'evaluate']
      if (round === 2) repeat.push('answer')
      if (stage !== 'answer') {
        if (round === 2) repeat.push('prepare_requirements')
        repeat.push('standards_review')
        if (stage === 'requirements_review') repeat.push(stage)
      }
      for (const name of repeat) {
        const count = visits[name] ?? 0
        function copy<T>(entries: T[] | undefined) {
          if (!entries) return
          const prior = entries[count - 1]
          if (!prior) throw new Error(`Missing ${name} entry ${count}`)
          entries.splice(count, 0, structuredClone(prior))
        }
        copy(results[name])
        copy(outputs[name])
      }
      let nextRound = 0
      for (const check of results.check?.slice(round) ?? []) {
        if (!Predicate.isObject(check.result))
          throw new Error('Missing check result')
        Object.assign(check.result, { entry: 2, round: ++nextRound })
      }
      const comparison = results.conformance?.[0]
      if (!comparison) throw new Error('Missing comparison')
      comparison.entry = 2
      comparison.round = nextRound
    },
  }
}
