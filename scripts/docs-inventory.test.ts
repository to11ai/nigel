import assert from 'node:assert/strict'
import { test } from 'node:test'
import { compare, inventory, measure } from './docs-inventory.ts'

test('the inventory keeps the preamble and fenced bytes but not sample headings or links', () => {
  const files = new Map([
    [
      'docs/a.md',
      [
        'Intro\n## A\n[Other](b.md#two)\n~~~~\n~~~\n## A\n[Missing](x)\n~~~~\n## A\n[First](#a)',
        '### What does _not_ qualify',
        '### run_id and `_id_`',
        '### _foo_bar_ __strong__ ___both___',
        '### __outer _inner_ text__ and ``_id_ ` x``',
        '### __outer _inner___ and ___inner_ outer__',
        String.raw`### \\_foo_ and \_lit_`,
        '### __a!_?',
        '### ×_foo_',
        '### \\`_word_\\` then `_id_`',
        '### \\``_id_` then _word_',
        '### `_id_\\` then _word_',
      ].join('\n'),
    ],
  ])
  const { sections, links } = inventory(files)
  assert.deepEqual(
    sections.map(({ id, line }) => [id, line]),
    [
      ['docs/a.md', 1],
      ['docs/a.md#a', 2],
      ['docs/a.md#a-1', 9],
      ['docs/a.md#what-does-not-qualify', 11],
      ['docs/a.md#run_id-and-_id_', 12],
      ['docs/a.md#foo_bar-strong-both', 13],
      ['docs/a.md#outer-inner-text-and-_id_--x', 14],
      ['docs/a.md#outer-inner-and-inner-outer', 15],
      ['docs/a.md#foo-and-_lit_', 16],
      ['docs/a.md#__a_', 17],
      ['docs/a.md#_foo_', 18],
      ['docs/a.md#word-then-_id_', 19],
      ['docs/a.md#_id_-then-word', 20],
      ['docs/a.md#_id_-then-word-1', 21],
    ],
  )
  assert.deepEqual(links, [
    { from: 'docs/a.md#a', link: 'b.md#two' },
    { from: 'docs/a.md#a-1', link: '#a' },
  ])
  assert.equal(sections[1]?.bytes, 55)
})

test('the corpus includes non-pages and nested guidance, and points back to tool readers', () => {
  const { sources, readers } = inventory(
    new Map([
      ['GLOSSARY.md', '# Terms'],
      ['src/AGENTS.md', 'Read the terms'],
      ['.agents/skills/a/SKILL.md', 'Read the terms'],
      ['docs/adr/change.md', '# Change'],
      ['examples/task/project.yaml', '# a comment'],
      ['docs/design/example.json', '{}'],
      [
        'scripts/read.ts',
        `load('../docs/design/example.json')\nread('docs/adr/change.md#change')`,
      ],
      ['turbo.json', '"$TURBO_ROOT$/docs/**"'],
    ]),
  )
  assert.deepEqual(sources, [
    'GLOSSARY.md',
    'src/AGENTS.md',
    '.agents/skills/a/SKILL.md',
    'docs/adr/change.md',
    'examples/task/project.yaml',
    'docs/design/example.json',
  ])
  assert.deepEqual(readers, [
    { from: 'scripts/read.ts', line: 1, target: 'docs/design/example.json' },
    { from: 'scripts/read.ts', line: 2, target: 'docs/adr/change.md#change' },
    { from: 'turbo.json', line: 1, target: 'docs/**' },
  ])
})

test('a plain path in review instructions is a reader, not a Markdown link', () => {
  const { readers, links } = inventory(
    new Map([
      ['AGENTS.md', 'Root'],
      ['packages/engine/AGENTS.md', 'Engine'],
      ['CLAUDE.md', '@AGENTS.md and packages/engine/AGENTS.md'],
      [
        '.nigel/agents/reviewer.md',
        'Follow base/docs/design/review-verdict.md.',
      ],
    ]),
  )
  assert.deepEqual(links, [])
  assert.deepEqual(readers, [
    { from: 'CLAUDE.md', line: 1, target: 'AGENTS.md' },
    { from: 'CLAUDE.md', line: 1, target: 'packages/engine/AGENTS.md' },
    {
      from: '.nigel/agents/reviewer.md',
      line: 1,
      target: 'docs/design/review-verdict.md',
    },
  ])
})

test('a new file cannot hide an omitted input or an edit under a surviving heading', () => {
  const before = inventory(
    new Map([
      ['docs/start.md', '# Start\n## Steps\nDo A'],
      ['examples/task/project.yaml', '# A'],
    ]),
  )
  const after = inventory(
    new Map([
      ['docs/start.md', '# Start\n## Steps\nDo B'],
      ['docs/new.md', '# New'],
    ]),
  )
  assert.deepEqual(compare(before, after), {
    missing: ['examples/task/project.yaml'],
    added: ['docs/new.md#new'],
    edited: ['docs/start.md#steps'],
    retained: ['docs/start.md#start'],
  })
  assert.deepEqual(compare(before, before).missing, [])
})

test('binary assets count their original bytes without supplying reader references', () => {
  const assets = (byte: number) =>
    inventory(
      new Map([
        ['docs/diagram.png', Buffer.from([byte, 0, 10])],
        ['other.bin', Buffer.from('\0docs/diagram.png')],
      ]),
    )
  const original = assets(255)
  assert.deepEqual(original.sources, ['docs/diagram.png'])
  assert.deepEqual(original.readers, [])
  assert.equal(original.sections[0]?.bytes, 3)
  assert.deepEqual(compare(original, assets(254)).edited, ['docs/diagram.png'])
})

test('a reading counts the chosen sections once, without losing a missing pointer', () => {
  const corpus = inventory(
    new Map([
      ['docs/start.md', '# Start\n## Next\nGo'],
      ['docs/other.md', 'Other'],
    ]),
  )
  assert.deepEqual(measure(corpus, ['docs/start.md#next']), {
    files: 1,
    sections: 1,
    bytes: 10,
  })
  assert.deepEqual(measure(corpus, ['docs/start.md', 'docs/start.md#next']), {
    files: 1,
    sections: 2,
    bytes: 18,
  })
  assert.throws(
    () => measure(corpus, ['docs/start.md#end']),
    /docs\/start.md#end/,
  )
})
