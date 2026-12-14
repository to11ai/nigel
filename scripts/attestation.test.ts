import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import test from 'node:test'

const example = readFileSync('docs/design/attestation.example.json', 'utf8')

function run(input: string) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    ['scripts/attestation.ts'],
    { input, encoding: 'utf8' },
  )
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
  assert.equal(result.structure, 'invalid')
  assert.equal(result.origin, 'unverified')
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
    reject(JSON.stringify({ record, expected }), new RegExp(field))
  }
  for (const [from, to, reason] of [
    ['not_selected', '', 'checks'],
    ['skills', 'suite', 'duplicate'],
    ['example-2.1', '', 'reviewers'],
    ['low', 'critical', 'findings'],
    ['"round":3,"plan"', '"round":2,"plan"', 'decision'],
  ] as const) {
    const raw = JSON.stringify(JSON.parse(example))
    reject(raw.replaceAll(from, to), new RegExp(reason))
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
    reject(JSON.stringify(input), new RegExp(field))
  }
})

test('reject ambiguous input without echoing payloads', () => {
  reject(example.replace('"version": 1', '"version": 2'), /version/)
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
