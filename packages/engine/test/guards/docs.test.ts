import { join } from 'node:path'
import { expect, test } from 'vitest'
import {
  brokenLinks,
  copiedLines,
  readDocs,
  staleMarkers,
} from '../helpers/docs.ts'
import { fixtures } from '../helpers/fixtures.ts'
import { repositoryRoot } from './source.ts'

const broken = join(fixtures, 'docs-broken')

test('a shared line names each document once, ignoring fenced and short lines', async () => {
  expect(copiedLines(await readDocs(broken))).toEqual([
    { line: '1234567890'.repeat(9), in: ['docs/a.md:9', 'docs/b.md:3'] },
  ])
  const line = 'One fact'.repeat(10)
  const docs = [
    {
      path: 'a.md',
      text: ` ${line} \n${line}\nshort\n~~~~\n~~~\n${line}y\n~~~~`,
    },
    { path: 'b.md', text: `${line}\nshort\n${line}y` },
    { path: 'c.md', text: `${line.replace(' ', '  ')}\n${line}z\n${line}z` },
  ]
  expect(copiedLines(docs)).toEqual([
    { line, in: ['a.md:1', 'b.md:1', 'c.md:1'] },
  ])
  expect(copiedLines(docs, 81)).toEqual([])
  const example = 'Run `nigel  test` before continuing.'
  expect(
    copiedLines([
      { path: 'a.md', text: `${line} ${example}` },
      {
        path: 'b.md',
        text: `\n${line}\t\t${example.replace('before', ' before')}`,
      },
      { path: 'c.md', text: `${line} ${example.replace('  ', ' ')}` },
    ]),
  ).toEqual([{ line: `${line} ${example}`, in: ['a.md:1', 'b.md:2'] }])
})

test('each long line has one home', async () => {
  expect(copiedLines(await readDocs(repositoryRoot))).toEqual([])
})

test('documents leave work markers in examples, not instructions', async () => {
  const path = 'docs/guide.mdx'
  const text = [
    'Avoid `TODO` and ``FIXME: `field` ``.',
    '~~~~md',
    '~~~',
    'TODO: example',
    '~~~~',
    'Use `nigel start`. TODO: add the next step.',
    '<!-- FIXME: replace the old link -->',
    '> ```md',
    '> TODO: quoted example',
    '> ```',
    '> TODO: real instruction',
    '- Run the example:',
    '',
    '    ~~~text',
    '    TODO: list example',
    '    ~~~',
    'TODO: after the list',
    '- Another example:',
    '  ```md',
    '  > TODO: [Example](example.md)',
    '  ```',
    'TODO: [Missing](gone.md)',
    '- ```example``` [Missing](gone.md)',
    '- Parent',
    '  1. Child',
    '',
    '    ```md',
    '    TODO: [Example](example.md)',
    '    ```',
    '  TODO: [Parent](parent.md)',
    '- > ```md',
    '  > TODO: [Example](example.md)',
    '  > ```',
    '  > TODO: [Quoted](quoted.md)',
  ].join('\n')
  expect.soft(staleMarkers([{ path, text }])).toEqual([
    { path, line: 6, marker: 'TODO' },
    { path, line: 7, marker: 'FIXME' },
    { path, line: 11, marker: 'TODO' },
    { path, line: 17, marker: 'TODO' },
    { path, line: 22, marker: 'TODO' },
    { path, line: 30, marker: 'TODO' },
    { path, line: 34, marker: 'TODO' },
  ])
  expect(await brokenLinks(broken, [{ path, text }])).toEqual([
    { from: 'docs/guide.mdx:22', link: 'gone.md', reason: 'file' },
    { from: 'docs/guide.mdx:23', link: 'gone.md', reason: 'file' },
    { from: 'docs/guide.mdx:30', link: 'parent.md', reason: 'file' },
    { from: 'docs/guide.mdx:34', link: 'quoted.md', reason: 'file' },
  ])
  expect(staleMarkers(await readDocs(repositoryRoot))).toEqual([])
})

test('inline code hides markers and references only between its delimiters', async () => {
  const path = 'a.md'
  const text = [
    'After \\\\`TODO [Sample][]` check [Real][missing].',
    'After \\`FIXME [Literal][]\\` check \\[Escaped][].',
    'After \\\\[Guide][] check the label.',
    'Avoid `TODO:',
    '[Example][missing]',
    '[example]: hidden.md',
    'example`. FIXME: [Example][]',
    'Unmatched `TODO: [Check][]',
    '',
    'New paragraph `OK`.',
    '',
    '> Avoid `TODO:',
    '[Sample][]',
    '> example`. FIXME: [Quoted][]',
    '[quoted]: a.md',
    '',
    '- Avoid `TODO:',
    '[Sample][]',
    '  example`. FIXME: [Listed][]',
    '[listed]: a.md',
    '',
    '> [Outside][]',
    '',
    '[outside]: a.md',
  ].join('\n')
  expect.soft(staleMarkers([{ path, text }])).toEqual([
    { path, line: 2, marker: 'FIXME' },
    { path, line: 7, marker: 'FIXME' },
    { path, line: 8, marker: 'TODO' },
    { path, line: 14, marker: 'FIXME' },
    { path, line: 19, marker: 'FIXME' },
  ])
  expect(await brokenLinks(broken, [{ path, text }])).toEqual([
    { from: 'a.md:1', link: '[Real][missing]', reason: 'definition' },
    { from: 'a.md:2', link: '[Literal][]', reason: 'definition' },
    { from: 'a.md:3', link: '[Guide][]', reason: 'definition' },
    { from: 'a.md:7', link: '[Example][]', reason: 'definition' },
    { from: 'a.md:8', link: '[Check][]', reason: 'definition' },
    { from: 'a.md:14', link: '[Quoted][]', reason: 'definition' },
    { from: 'a.md:19', link: '[Listed][]', reason: 'definition' },
  ])
})

test('missing files and missing headings have distinct reasons', async () => {
  expect(await brokenLinks(broken, await readDocs(broken))).toEqual([
    { from: 'docs/a.md:3', link: 'b.md#three', reason: 'heading' },
    { from: 'docs/a.md:3', link: 'c.md', reason: 'file' },
  ])
})

test('reference links report the broken destination at its definition', async () => {
  const text = [
    '[Guide][START] [Setup][old] [Example][example] [Lost][hidden]',
    '',
    '[start]: guide.mdx#start "First task"',
    '[old]: guide.mdx#setup',
    '[example]: gone.md',
    '```md',
    '[hidden]: hidden.md',
    '[Sample][missing]',
    '```',
    'Use `[label][id]` or \\[literal][id].',
    '[Read][valid] [More][stale]',
    '',
    '[valid]:',
    '  <guide.mdx#start> "Read first"',
    '[stale]:',
    '  gone.mdx',
    '',
    '[Guide][] [Start][] [Read][plain] [More][outdated]',
    '',
    '[plain]:',
    'guide.mdx#start',
    '[outdated]:',
    'guide.mdx#removed',
    '',
    'Use [`nigel test`][] or [Test][`nigel test`].',
    'Unlike `[Sample][]`, [`nigel run`][] and [`run`][old `run`] need definitions.',
    '',
    '[`nigel test`]: guide.mdx',
  ].join('\n')
  const docs = [
    { path: 'a.md', text },
    { path: 'guide.mdx', text: '## Start' },
  ]
  expect(await brokenLinks(broken, docs)).toEqual([
    { from: 'a.md:1', link: '[Lost][hidden]', reason: 'definition' },
    { from: 'a.md:4', link: 'guide.mdx#setup', reason: 'heading' },
    { from: 'a.md:5', link: 'gone.md', reason: 'file' },
    { from: 'a.md:16', link: 'gone.mdx', reason: 'file' },
    { from: 'a.md:18', link: '[Guide][]', reason: 'definition' },
    { from: 'a.md:23', link: 'guide.mdx#removed', reason: 'heading' },
    { from: 'a.md:26', link: '[`nigel run`][]', reason: 'definition' },
    { from: 'a.md:26', link: '[`run`][old `run`]', reason: 'definition' },
  ])
})

test('reference definitions in lists and quotes keep their destination line', async () => {
  const text = [
    '> [Guide][guide] [Read][old]',
    '>',
    '> [guide]: https://example.org',
    '> [old]:',
    '>   <missing.md> "Old guide"',
    '',
    '- [Start][] [More][]',
    '- [start]: a.md',
    '- [more]: a.md#gone',
    '',
    '[Bad][] [Empty][] [Separate][] [Read][]',
    '',
    '> [bad]: a.md extra prose',
    '>',
    '> [empty]:',
    '> This is ordinary prose.',
    '- [separate]:',
    '- a.md',
    '- [read]:',
    '  a.md (Read first)',
  ].join('\n')
  expect(await brokenLinks(broken, [{ path: 'a.md', text }])).toEqual([
    { from: 'a.md:5', link: 'missing.md', reason: 'file' },
    { from: 'a.md:9', link: 'a.md#gone', reason: 'heading' },
    { from: 'a.md:11', link: '[Bad][]', reason: 'definition' },
    { from: 'a.md:11', link: '[Empty][]', reason: 'definition' },
    { from: 'a.md:11', link: '[Separate][]', reason: 'definition' },
  ])
})

test('reference definitions cannot interrupt a paragraph', async () => {
  const text = [
    '> [Guide][guide]',
    '> [guide]: https://example.org',
    '',
    '[Word][word]',
    '[word]: file.md',
    '## Links',
    '[one]: a.md',
    '[two]:',
    '  a.md#links',
    '[three]: missing.md',
    '[One][] [Two][] [Three][]',
    'More links',
    '===',
    '[four]: a.md',
    '[Four][] [Five][]',
    '***',
    '[five]: a.md',
    '',
    '[Guide title][] [Next][] [Old][] [Extra][] [Prose][]',
    '',
    '[guide title]: a.md',
    '  "Guide title"',
    '[next]:',
    '  a.md',
    '  (Next title)',
    '[old]: old.md "Old title"',
    '  "Not a second title"',
    '[extra]: a.md',
    '',
    '[more]: a.md',
    '  "Not a title" either',
    '[prose]: a.md',
  ].join('\n')
  expect(await brokenLinks(broken, [{ path: 'a.md', text }])).toEqual([
    { from: 'a.md:1', link: '[Guide][guide]', reason: 'definition' },
    { from: 'a.md:4', link: '[Word][word]', reason: 'definition' },
    { from: 'a.md:10', link: 'missing.md', reason: 'file' },
    { from: 'a.md:19', link: '[Extra][]', reason: 'definition' },
    { from: 'a.md:19', link: '[Prose][]', reason: 'definition' },
    { from: 'a.md:26', link: 'old.md', reason: 'file' },
  ])
})

test('the entire fragment must match a heading', async () => {
  const docs = [
    { path: 'a.md', text: '[Good](b.md#two) [Bad](b.md#two#missing)' },
    { path: 'b.md', text: '## Two' },
  ]
  expect(await brokenLinks(broken, docs)).toEqual([
    { from: 'a.md:1', link: 'b.md#two#missing', reason: 'heading' },
  ])
})

test('a directory above the repository cannot satisfy a link', async () => {
  const docs = [{ path: 'docs/a.md', text: '[Root](../) [Outside](../../)' }]
  expect(await brokenLinks(broken, docs)).toEqual([
    { from: 'docs/a.md:1', link: '../../', reason: 'file' },
  ])
})

test('security links resolve repeated headings, directories and files outside the document set', async () => {
  const docs = [
    {
      path: 'SECURITY.md',
      text: '[First](docs/a.md#01-nigel-builds-nigel) [Again](docs/a.md#01-nigel-builds-nigel-1) [Missing](docs/a.md#none) [Folder](docs/) [Other](package.json#name) [Mail](mailto:a@example.org)',
    },
    {
      path: 'docs/a.md',
      text: '## 0.1: nigel builds nigel\n## 0.1: nigel builds nigel\n[Self](#01-nigel-builds-nigel-1) [Missing](#hidden)\n~~~\n## Hidden\n~~~',
    },
  ]
  expect(await brokenLinks(repositoryRoot, docs)).toEqual([
    { from: 'SECURITY.md:1', link: 'docs/a.md#none', reason: 'heading' },
    { from: 'docs/a.md:3', link: '#hidden', reason: 'heading' },
  ])
})

test('a heading includes the link label but not the destination', async () => {
  const docs = [
    {
      path: 'docs/a.md',
      text: '## Decision for [#417](https://example.org)\n[Decision](#decision-for-417) [Wrong](#decision-for-417httpsexampleorg)',
    },
  ]
  expect(await brokenLinks(repositoryRoot, docs)).toEqual([
    {
      from: 'docs/a.md:2',
      link: '#decision-for-417httpsexampleorg',
      reason: 'heading',
    },
  ])
})

test('all local document links resolve', async () => {
  expect(
    await brokenLinks(repositoryRoot, await readDocs(repositoryRoot)),
  ).toEqual([])
})

test('the guard reads nested Markdown and MDX and the root documents when present', async () => {
  expect((await readDocs(broken)).map((doc) => doc.path)).toEqual([
    'docs/a.md',
    'docs/b.md',
    'docs/guide/start.mdx',
  ])
  expect((await readDocs(repositoryRoot)).map((doc) => doc.path)).toEqual(
    expect.arrayContaining([
      'README.md',
      'AGENTS.md',
      'GLOSSARY.md',
      'SECURITY.md',
      'docs/design/overview.md',
      'packages/engine/AGENTS.md',
    ]),
  )
})
