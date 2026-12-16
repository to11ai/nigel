import { resolve } from 'node:path'
import { Effect } from 'effect'
import { stageScript } from '../../src/cases/agent.ts'
import { readDefinitionDir } from '../../src/definition/read.ts'
import { fakeHarnessAdapter } from '../../src/harness/fake.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'

const root = resolve(import.meta.dirname, '../../../..')
const base = 'a'.repeat(40)
const first = { base, head: 'b'.repeat(40), entry: 1, round: 1 }
const revised = { base, head: 'c'.repeat(40), entry: 1, round: 2 }
const builds = [first, revised]
const tree = 'e'.repeat(40)
const repository = 'acme/api'
const url = `https://github.com/${repository}/pull/7`
const merged = {
  number: 7,
  target: 'main',
  head: revised.head,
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
export const acceptanceFakes = Effect.fnUntraced(function* () {
  const files = yield* readDefinitionDir(resolve(root, '.nigel'), { root })
  const stages = stageScript(
    {
      triage: [{ kind: 'change', small: false, security: false, base }],
      plan: [plan, { ...plan, steps: [...plan.steps, 'Name HTTP 410'] }],
      plan_review: [
        {
          findings: [
            { severity: 'high', detail: 'Specify the expiry status.' },
          ],
        },
        { findings: [] },
      ],
      plan_identity: [{ exit_code: 0 }],
      approved_plan: [{ exit_code: 0, result: { plan: 2, approval: 1 } }],
      implement: builds.map(({ head }) => ({ head })),
      check: builds.map((build) => ({
        exit_code: 0,
        result: {
          ...build,
          classification: 'passed',
          tree: build.round === 1 ? 'd'.repeat(40) : tree,
        },
      })),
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
      prepare_requirements: [
        { exit_code: 0, result: { valid: true, visit: 2 } },
      ],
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
      plan_identity: [[['plan-identity.json', '{"plan":2,"approval":1}']]],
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
    problems: stages.problems,
    task: {
      title: 'Document the expiry response',
      body: 'expiry: Show HTTP 410 for expired links.',
      labels: ['requirements:expiry'],
    },
    secrets: [
      ['ANTHROPIC_API_KEY', 'auth-value'],
      ['FACTORY_PUSH_TOKEN', 'push-value'],
      ['GH_TOKEN', 'read-value'],
    ] as const,
  }
})
