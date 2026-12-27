import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { parse } from 'yaml'
import { repositoryRoot } from './source.ts'

test('commercial inspection uses the nominated main revision and no write authority', () => {
  const source = readFileSync(
    join(repositoryRoot, '.github/workflows/commercial-review.yml'),
    'utf8',
  )
  const workflow = parse(source)
  expect(Object.keys(workflow.on)).toEqual(['workflow_dispatch'])
  expect(
    Object.values(workflow.permissions).every((value) => value === 'read'),
  ).toBe(true)
  expect(Object.keys(workflow.jobs)).toEqual(['inspect'])
  const job = workflow.jobs.inspect
  expect(job.if).toContain("github.ref == 'refs/heads/main'")
  expect(job.permissions).toBeUndefined()
  expect(job.steps[0].with).toEqual({
    ref: `\${{ github.sha }}`,
    'persist-credentials': false,
  })
  expect(job.steps.at(-1).shell).toBe('bash')
  expect(job.steps.at(-1).run).toBe(
    'node scripts/commercial-review.ts "$PR" "$GITHUB_SHA" "$HEAD_SHA" | tee -a "$GITHUB_STEP_SUMMARY"',
  )
  expect(source).not.toMatch(
    /--request|secrets|environment:|continue-on-error/i,
  )
})
