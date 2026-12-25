import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { checkFiles, publicInputs } from './docs-public.ts'

function site(t: TestContext) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'docs-'))
  t.after(() => rmSync(root, { recursive: true }))
  const docs = join(root, 'docs/user')
  mkdirSync(join(docs, 'drafts'), { recursive: true })
  writeFileSync(join(root, 'blume.config.ts'), 'export default {}')
  writeFileSync(join(root, 'components.ts'), 'export default {}')
  return { root, docs }
}

test('a public page cannot include or distribute unpublished Markdown', (t) => {
  const { root, docs } = site(t)
  const page = join(docs, 'index.md')
  const draft = join(docs, 'unpublished.md')
  const data = join(docs, 'data.csv')
  writeFileSync(page, '# Order history')
  writeFileSync(draft, '---\ndraft: true\n---\nPrivate instructions')
  writeFileSync(data, 'order,total\n1,300')
  const check = (includes: string[], downloads: string[]) =>
    publicInputs(root, [page], includes, downloads)
  assert.doesNotThrow(() => check([], [data]))
  assert.throws(() => check([draft], []), /Non-public source/)
  assert.throws(() => check([], [draft]), /Non-public source/)
  const notes = join(docs, 'drafts/notes.txt')
  writeFileSync(notes, 'Private notes')
  assert.throws(() => check([], [notes]), /Non-public source/)
  mkdirSync(join(root, 'public/_astro'), { recursive: true })
  writeFileSync(join(root, 'public/_astro/notes.txt'), 'Private notes')
  assert.throws(() => check([], []), /public\//)
})

test('a checkout alias preserves the inventory but a linked download cannot expose drafts', (t) => {
  const { root, docs } = site(t)
  const alias = join(root, 'checkout')
  symlinkSync(root, alias, 'dir')
  const page = join(docs, 'index.md')
  writeFileSync(page, '# Orders')
  const check = (downloads: string[]) =>
    publicInputs(alias, [join(alias, 'docs/user/index.md')], [], downloads)
  assert.deepEqual(check([]), publicInputs(root, [page], [], []))
  writeFileSync(join(docs, 'drafts/orders.csv'), 'Private orders')
  symlinkSync('drafts', join(docs, 'downloads'), 'dir')
  assert.throws(
    () => check([join(alias, 'docs/user/downloads/orders.csv')]),
    /Non-public source/,
  )
})

test('public MDX supports Blume components but cannot read excluded files through JavaScript', (t) => {
  const { root, docs } = site(t)
  writeFileSync(join(docs, 'drafts/internal.txt'), 'Private notes')
  const page = join(docs, 'orders.mdx')
  const check = () => publicInputs(root, [page], [], [])
  writeFileSync(page, '<Callout type="info">Order history</Callout>')
  assert.doesNotThrow(check)
  writeFileSync(page, "import notes from './drafts/internal.txt?raw'")
  assert.throws(check, /MDX/)
  writeFileSync(page, "{await import('./drafts/internal.txt?raw')}")
  assert.throws(check, /MDX/)
})

test('a build inventory goes stale when a page appears or a draft becomes public', (t) => {
  const { root, docs } = site(t)
  const inventory = () => publicInputs(root, [], [], [])
  const before = inventory()
  const page = join(docs, 'orders.mdx')
  writeFileSync(page, '# Orders')
  assert.notDeepEqual(inventory(), before)
  writeFileSync(page, '---\ndraft: true\n---\n# Orders')
  const withDraft = inventory()
  writeFileSync(page, '# Orders')
  assert.notDeepEqual(inventory(), withDraft)
})

test('an unchanged route cannot hide a replaced body or an extra download', (t) => {
  const dist = mkdtempSync(join(realpathSync(tmpdir()), 'docs-'))
  t.after(() => rmSync(dist, { recursive: true }))
  const body = '<main>Order history</main>'
  const expected = { 'index.html': hash('sha256', body) }
  const page = join(dist, 'index.html')
  writeFileSync(page, body)
  assert.doesNotThrow(() => checkFiles(dist, expected))
  writeFileSync(page, '<main>Private notes</main>')
  assert.throws(() => checkFiles(dist, expected), /index.html/)
  writeFileSync(page, body)
  mkdirSync(join(dist, '_astro'))
  writeFileSync(join(dist, '_astro/notes.txt'), 'Private notes')
  assert.throws(() => checkFiles(dist, expected), /notes.txt/)
})
