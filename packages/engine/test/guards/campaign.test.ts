import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { repositoryRoot } from './source.ts'

test('only scheduled and manual main campaigns retain a report per attempt, even on failure', () => {
  const source = readFileSync(
    join(repositoryRoot, '.github/workflows/campaign.yml'),
    'utf8',
  )
  const workflow = parse(source)
  expect(Object.keys(workflow.on).sort()).toEqual([
    'schedule',
    'workflow_dispatch',
  ])
  expect(workflow.on.schedule).toEqual([{ cron: '47 3 * * *' }])
  expect(workflow.permissions).toEqual({ contents: 'read' })
  expect(Object.keys(workflow.jobs)).toEqual(['campaign'])
  const job = workflow.jobs.campaign
  expect(job.if).toBe("github.ref == 'refs/heads/main'")
  expect(job.permissions).toBeUndefined()
  expect(source).not.toMatch(
    /secrets|environment:|test:live|continue-on-error|github\.token/i,
  )
  expect(job.steps[1].with).toEqual({
    ref: `\${{ github.sha }}`,
    'persist-credentials': false,
  })
  const [verify, upload] = job.steps.slice(-2)
  expect(verify.if).toBe("!cancelled() && steps.checkout.outcome == 'success'")
  expect(verify.shell).toBe('bash')
  expect(verify.run).toBe(
    'node scripts/campaign.ts | tee "$RUNNER_TEMP/campaign.jsonl"',
  )
  expect(upload.if).toBe('!cancelled()')
  expect(upload.with).toEqual({
    name: `campaign-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    path: `\${{ runner.temp }}/campaign.jsonl`,
    'if-no-files-found': 'error',
    'retention-days': `\${{ steps.verify.outcome == 'success' && 7 || 30 }}`,
  })
  const ordinary = readFileSync(
    join(repositoryRoot, '.github/workflows/check.yml'),
    'utf8',
  )
  expect(ordinary).not.toContain('campaign.ts')
})
