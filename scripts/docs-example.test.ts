import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { test } from 'node:test'
import { example } from './docs-example.ts'

const project = `https://github.com/to11ai/nigel-factories/tree/${'a'.repeat(40)}/video`
const engine = 'b'.repeat(40)
const artifactSha256 = 'c'.repeat(64)
const definition = Buffer.from(
  'delivery:\n  files: [{ approved_by: release }]\n',
)
const record = {
  origin: 'fixture',
  project,
  engine,
  artifactSha256,
  status: 'pass',
  definitionSha256: hash('sha256', definition),
  excerpt: '  files: [{ approved_by: release }]',
  setup: 'Copy the video project and validate it.',
  dependencies: 'FFmpeg 7.1',
  licence: 'Apache-2.0',
  rights: 'Redistributable generated frames only.',
  redistributable: true,
  attribution: 'Acme contributors',
  syntheticInputs: 'Two solid frames.',
  expectedOutcomes: 'Only the approved cut is delivered.',
  recovery: 'Reject a cut and approve a new one.',
  customisation: 'Change the frame colour and check the preview.',
}
const evidence = Buffer.from(JSON.stringify(record))
const pin = {
  project,
  engine,
  artifactSha256,
  evidenceSha256: hash('sha256', evidence),
}

test('import preserves source indentation and credits the pinned project and engine', () => {
  assert.equal(
    example(pin, evidence, { definition }, 'fixture'),
    `\`\`\`yaml\n  files: [{ approved_by: release }]\n\`\`\`\n\n[Complete project](${project}) by Acme contributors (Apache-2.0). Tested with [nigel](https://github.com/to11ai/nigel/commit/${engine}).`,
  )
})

test('offline guide checks reject edited YAML, lost credit and floating source links', () => {
  const block = example(pin, evidence, { definition }, 'fixture')
  const guide = `# Deliver a video\n\n${block}\n\nInspect the result.`
  assert.equal(example(pin, evidence, { guide }, 'fixture'), block)
  const literal =
    'The opener is `<!--`. Keep `` `[Complete project]` `` and `[Complete\nproject][factory]` in the sample.'
  assert.equal(
    example(pin, evidence, { guide: `${literal}\n\n${guide}` }, 'fixture'),
    block,
  )
  for (const edit of [
    guide.replace('release', 'review'),
    guide.replace('Acme contributors', 'Unknown'),
    guide.replace('a'.repeat(40), 'main'),
    guide.replace(engine, 'main'),
  ]) {
    assert.throws(
      () => example(pin, evidence, { guide: edit }, 'fixture'),
      /guide/,
    )
  }
})

test('a hidden or second copy cannot vouch for the credited example', () => {
  const block = example(pin, evidence, { definition }, 'fixture')
  const hidden = `<!--\n${block}\n-->`
  const floating = block.replace('a'.repeat(40), 'main')
  const reference = block
    .replace('release', 'review')
    .replace(`(${project})`, '[factory]')
  const wrapped = block.replace('Complete project', 'Complete\n  project')
  for (const guide of [
    `${hidden}\n\n${block.replace('release', 'review')}`,
    `${block.replace(engine, 'main')}\n\n${hidden}`,
    `${block}\n\n${floating}`,
    `${block}\n\n${floating.replace('[Complete project]', ' [Complete project]')}`,
    `${block}\n\n${reference}\n\n[factory]: https://github.com/to11ai/nigel-factories/tree/main/video`,
    `${block}\n\n${wrapped}`,
    `${wrapped.replace('a'.repeat(40), 'main')}\n\n${block}`,
    hidden,
    `<div hidden>\n\n${block}\n\n</div>`,
    `[Other link](${project})\n\n~~~~markdown\n${block}\n~~~~`,
  ]) {
    assert.throws(() => example(pin, evidence, { guide }, 'fixture'), /guide/)
  }
  const guide = `<!-- review -->\n\n~~~sh\nnigel validate\n~~~\n\n~~~text\n<!--\n~~~\n\n${block}`
  assert.equal(example(pin, evidence, { guide }, 'fixture'), block)
})

test('quoted credits count across soft breaks but quoted code stays literal', () => {
  const block = example(pin, evidence, { definition }, 'fixture')
  const floating = 'https://github.com/to11ai/nigel-factories/tree/main/video'
  for (const extra of [
    `> [Complete\n> project](${floating})`,
    `> > [Complete\n>> project][factory]\n\n[factory]: ${floating}`,
    `> > ~~~text\n> > example\n> [Complete\n> project](${floating})`,
    `> - ~~~text\n>   sample\n>   ~~~\n>\n> [Complete\n> project](${floating})`,
    `1. > - item\n   >   ~~~text\n   >   sample\n   > [Complete\n   > project](${floating})`,
    `> 1. First\n> 2. ~~~text\n>    sample\n>    ~~~\n>\n> [Complete\n> project](${floating})`,
    `1. First\nextra line\n2. ~~~text\n   sample\n   ~~~\n\n[Complete project](${floating})`,
    `> 1. [Complete\n> project](${floating})`,
  ]) {
    const guide = `${block}\n\n${extra}`
    assert.throws(() => example(pin, evidence, { guide }, 'fixture'), /guide/)
  }
  const inline = '> > Write `[Complete\n>> project][factory]` inside `<div>`.'
  const fenced = '> > ~~~text\n>> [Complete project](example)\n> > ~~~'
  const list =
    '> - ~~~text\n>   > ~~~\n>   [Complete project](example)\n>   ~~~'
  const numbered =
    '1. First\n2. ~~~text\n   [Complete project](example)\n   ~~~'
  const guide = [inline, fenced, list, numbered, block].join('\n\n')
  assert.equal(example(pin, evidence, { guide }, 'fixture'), block)
})

test('CRLF imports match LF excerpts only after checking the original bytes', () => {
  const crlf = Buffer.from(definition.toString().replaceAll('\n', '\r\n'))
  const bytes = Buffer.from(
    JSON.stringify({ ...record, definitionSha256: hash('sha256', crlf) }),
  )
  const expected = { ...pin, evidenceSha256: hash('sha256', bytes) }
  assert.throws(
    () => example(expected, bytes, { definition }, 'fixture'),
    /definition/,
  )
  const block = example(expected, bytes, { definition: crlf }, 'fixture')
  assert.equal(block, example(pin, evidence, { definition }, 'fixture'))
  const guide = block.replaceAll('\n', '\r\n')
  assert.equal(example(expected, bytes, { guide }, 'fixture'), block)
})

test('import checks both the whole definition and the exact lines it credits', () => {
  const changed = Buffer.from(`preview:\n${record.excerpt}\n`)
  assert.throws(
    () => example(pin, evidence, { definition: changed }, 'fixture'),
    /definition/,
  )
  const other = Buffer.from(
    JSON.stringify({ ...record, excerpt: record.excerpt.trim() }),
  )
  const amended = { ...pin, evidenceSha256: hash('sha256', other) }
  assert.throws(
    () => example(amended, other, { definition }, 'fixture'),
    /excerpt/,
  )
})

test('evidence cannot choose a different project, engine build or artifact', () => {
  for (const change of [
    { project: project.replace('video', 'invoice') },
    { engine: 'd'.repeat(40) },
    { artifactSha256: 'e'.repeat(64) },
    { evidenceSha256: 'f'.repeat(64) },
  ]) {
    assert.throws(
      () => example({ ...pin, ...change }, evidence, { definition }, 'fixture'),
      /pin/,
    )
  }
})

test('matching links must still name immutable sources and an exact engine build', () => {
  for (const change of [
    { project: project.replace('a'.repeat(40), 'main') },
    { project: `${project}/../../main/video` },
    { engine: 'latest' },
    { artifactSha256: '' },
  ]) {
    const bytes = Buffer.from(JSON.stringify({ ...record, ...change }))
    const expected = {
      ...pin,
      ...change,
      evidenceSha256: hash('sha256', bytes),
    }
    assert.throws(
      () => example(expected, bytes, { definition }, 'fixture'),
      /pin/,
    )
  }
})

test('a control, incomplete run or missing reuse rights cannot supply a guide', () => {
  assert.throws(() => example(pin, evidence, { definition }), /origin/)
  for (const change of [
    { status: 'incomplete' },
    { recovery: ' ' },
    { licence: 'proprietary' },
    { rights: null },
    { redistributable: false },
    { attribution: '[Acme](https://example.org/main)' },
    { excerpt: '```\nUnfenced' },
  ]) {
    const bytes = Buffer.from(JSON.stringify({ ...record, ...change }))
    const expected = { ...pin, evidenceSha256: hash('sha256', bytes) }
    assert.throws(
      () => example(expected, bytes, { definition }, 'fixture'),
      /evidence/,
    )
  }
})
