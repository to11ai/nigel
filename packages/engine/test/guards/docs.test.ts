import { join } from 'node:path'
import { expect, test } from 'vitest'
import { brokenLinks, copiedLines, readDocs } from '../helpers/docs.ts'
import { fixtures } from '../helpers/fixtures.ts'
import { repositoryRoot } from './source.ts'

const broken = join(fixtures, 'docs-broken')

test('a shared line names each document once, ignoring fenced and short lines', async () => {
  expect(copiedLines(await readDocs(broken))).toEqual([
    { line: '1234567890'.repeat(9), in: ['docs/a.md', 'docs/b.md'] },
  ])
  const line = 'x'.repeat(80)
  const docs = [
    {
      path: 'a.md',
      text: ` ${line} \n${line}\nshort\n~~~~\n~~~\n${line}y\n~~~~`,
    },
    { path: 'b.md', text: `${line}\nshort\n${line}y` },
    { path: 'c.md', text: `${line}\n${line}z\n${line}z` },
  ]
  expect(copiedLines(docs)).toEqual([{ line, in: ['a.md', 'b.md', 'c.md'] }])
  expect(copiedLines(docs, 81)).toEqual([])
})

test('each long line has one home', async () => {
  expect(copiedLines(await readDocs(repositoryRoot))).toEqual([])
})

test('missing files and missing headings have distinct reasons', async () => {
  expect(await brokenLinks(broken, await readDocs(broken))).toEqual([
    { from: 'docs/a.md', link: 'b.md#three', reason: 'heading' },
    { from: 'docs/a.md', link: 'c.md', reason: 'file' },
  ])
})

test('the entire fragment must match a heading', async () => {
  const docs = [
    { path: 'a.md', text: '[Good](b.md#two) [Bad](b.md#two#missing)' },
    { path: 'b.md', text: '## Two' },
  ]
  expect(await brokenLinks(broken, docs)).toEqual([
    { from: 'a.md', link: 'b.md#two#missing', reason: 'heading' },
  ])
})

test('a directory above the repository cannot satisfy a link', async () => {
  const docs = [{ path: 'docs/a.md', text: '[Root](../) [Outside](../../)' }]
  expect(await brokenLinks(broken, docs)).toEqual([
    { from: 'docs/a.md', link: '../../', reason: 'file' },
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
    { from: 'SECURITY.md', link: 'docs/a.md#none', reason: 'heading' },
    { from: 'docs/a.md', link: '#hidden', reason: 'heading' },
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
      from: 'docs/a.md',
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

test('the guard reads nested documents and the three root documents when present', async () => {
  expect((await readDocs(broken)).map((doc) => doc.path)).toEqual([
    'docs/a.md',
    'docs/b.md',
  ])
  expect((await readDocs(repositoryRoot)).map((doc) => doc.path)).toEqual(
    expect.arrayContaining([
      'README.md',
      'AGENTS.md',
      'SECURITY.md',
      'docs/design/overview.md',
      'packages/engine/AGENTS.md',
    ]),
  )
})
