import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { readAttestation } from './attestation.ts'

const example = readFileSync('docs/operations/attestation.example.json', 'utf8')

function run(input: string) {
  const { status, stdout, stderr, error } =
    /* external deadline: stop a stalled attestation CLI */ spawnSync(
      process.execPath,
      ['scripts/attestation.ts'],
      {
        input,
        encoding: 'utf8',
        env: { PATH: '' },
        timeout: 10_000,
        killSignal: 'SIGKILL',
      },
    )
  assert.ifError(error)
  assert.equal(stderr, '')
  return { status, result: JSON.parse(stdout) }
}

test('the independent example establishes structure only', () => {
  assert.deepEqual(run(example), {
    status: 0,
    result: { structure: 'valid', origin: 'unverified' },
  })
})

function reject(input: string, reason: RegExp) {
  const { status, result } = run(input)
  assert.equal(status, 1)
  assertRejected(result, reason)
}

function assertRejected(
  result: ReturnType<typeof readAttestation>,
  reason: RegExp,
) {
  assert.equal(result.structure, 'invalid')
  assert.equal(result.origin, 'unverified')
  assert.ok(result.reason)
  assert.match(result.reason, reason)
  assert.doesNotMatch(JSON.stringify(result), /private/)
}

test('agreement cannot hide incomplete or contradictory evidence', () => {
  for (const [field, value] of Object.entries({
    tree: undefined,
    approval: '',
    requirements: ['x', 'x'],
    entry: 0,
    round: 1.5,
    rules: [{ id: 'policy', sha256: 'abc' }],
    checks: [{ id: 'suite', status: 'fail' }],
    reviewers: [],
    decision: {},
  })) {
    const { record, expected } = JSON.parse(example)
    record[field] = expected[field] = value
    assertRejected(
      readAttestation(JSON.stringify({ record, expected })),
      new RegExp(field),
    )
  }
  for (const [from, to, reason] of [
    ['not_selected', '', 'checks'],
    ['skills', 'suite', 'duplicate'],
    ['example-2.1', '', 'reviewers'],
    ['low', 'critical', 'findings'],
    ['"round":3,"plan"', '"round":2,"plan"', 'decision'],
  ] as const) {
    const raw = JSON.stringify(JSON.parse(example))
    assertRejected(
      readAttestation(raw.replaceAll(from, to)),
      new RegExp(reason),
    )
  }
})

test('the record cannot replace independent expectations', () => {
  for (const [field, value] of Object.entries({
    repository: 'acme/other',
    target: 'release',
    pr: 18,
    base: 'e'.repeat(40),
    head: 'e'.repeat(40),
    tree: 'f'.repeat(40),
    approval: 'other',
    requirements: ['other'],
    entry: 3,
    round: 4,
    rules: [],
    checks: [],
    reviewers: [],
    decision: {},
  })) {
    const input = JSON.parse(example)
    input.expected[field] = value
    assertRejected(readAttestation(JSON.stringify(input)), new RegExp(field))
  }
})

test('version 2 requires the same complete roles for each declared family', () => {
  const { expected } = JSON.parse(example)
  const families = ['claude', 'astra']
  const roles = ['standards_review', 'requirements_review', 'comment_review']
  const ids = roles.flatMap((role) =>
    families.map((family) => `${family}:${role}`),
  )
  function pair(names: string[], required = families) {
    const evidence = {
      ...expected,
      families: required,
      reviewers: names.map((id) => ({ id, model: 'example-1', findings: [] })),
    }
    return JSON.stringify({
      record: { version: 2, result: 'pass', ...evidence },
      expected: evidence,
    })
  }
  assert.equal(run(pair(ids)).status, 0)
  for (const names of [
    ids.slice(1),
    ids.slice(2),
    ids.slice(0, -1),
    ids.filter((id) => id.startsWith('astra:')),
    [...ids, 'security'],
    [...ids, 'other:security'],
    [...ids, 'claude:standards_review'],
  ])
    reject(pair(names), /reviewers/)
  reject(pair(ids, ['claude']), /reviewers/)
  reject(pair(ids, ['claude', 'astra', 'astra']), /families/)
  reject(example.replace('"version": 1', '"version": 2'), /families/)
  for (const id of [
    'comment_review',
    'claude:comment_review',
    'claude:security',
    'standards_review',
  ]) {
    const input = JSON.parse(pair(ids))
    for (const side of [input.expected, input.record])
      side.checks.push({ id, status: 'skip', reason: 'not_selected' })
    reject(JSON.stringify(input), /skip/)
  }
})

test('reject ambiguous input without echoing payloads', () => {
  reject(example.replace('"version": 1', '"version": 3'), /version/)
  reject(
    example.replace('"version": 1', '"private": true, "version": 1'),
    /fields/,
  )
  reject(
    example.replace('"version": 1', '"version": 2, "version": 1'),
    /duplicate/,
  )
  reject('private', /JSON/)
})
