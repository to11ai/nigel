import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { repositoryRoot } from './source.ts'

test('only the main schedule, main dispatch and candidate tags run the isolated suite', () => {
  const source = readFileSync(
    join(repositoryRoot, '.github/workflows/deterministic.yml'),
    'utf8',
  )
  const workflow = parse(source)
  expect(workflow.on).toEqual({
    schedule: [0, 6, 12, 18].map((hour) => ({ cron: `17 ${hour} * * *` })),
    workflow_dispatch: null,
    push: { tags: ['v*-rc*'] },
  })
  expect(workflow.permissions).toEqual({ contents: 'read', actions: 'read' })
  expect(Object.keys(workflow.jobs)).toEqual(['suite'])
  const job = workflow.jobs.suite
  expect(job.if).toBe(
    "github.event_name == 'push' || github.ref == 'refs/heads/main'",
  )
  expect(job.permissions).toBeUndefined()
  expect(source).not.toMatch(
    /secrets|environment:|test:live|continue-on-error/i,
  )
  expect(job.steps[0].env).toEqual({ GH_TOKEN: `\${{ github.token }}` })
  expect(source.match(/github\.token/gi)).toHaveLength(1)
  expect(job.steps[1].uses).toMatch(/^actions\/checkout@/)
  expect(job.steps[1].with).toEqual({
    ref: `\${{ github.sha }}`,
    'persist-credentials': false,
  })
  expect(job.steps.flatMap((step: { run?: string }) => step.run ?? [])).toEqual(
    [
      expect.stringContaining('gh api'),
      'pnpm install --frozen-lockfile',
      'node scripts/deterministic.ts > "$RUNNER_TEMP/deterministic.json"',
    ],
  )
  expect(job.steps.at(-3).id).toBe('install')
  const verify = job.steps.at(-2)
  expect(verify.if).toBe("!cancelled() && steps.checkout.outcome == 'success'")
  expect(verify.env.INSTALL_OUTCOME).toBe(`\${{ steps.install.outcome }}`)
  const upload = job.steps.at(-1)
  expect(upload.if).toBe('!cancelled()')
  expect(upload.with.path).toBe(`\${{ runner.temp }}/deterministic.json`)
  expect(upload.with['if-no-files-found']).toBe('error')
})
