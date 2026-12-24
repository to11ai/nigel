import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkLinks } from './docs-links.ts'

const saved = {
  '/start': ['install', 'install-1'],
  '/guide': ['install', 'install-1'],
}
const guide = '<h2 id="install">Install</h2><h2 id="install-1">Install</h2>'
const moved = `/start /guide 301
/start.md /guide.md 301
/start.mdx /guide.mdx 301`

test('only saved public pages and their mirrors can redirect to a public page', () => {
  const pages = new Map([['/guide', guide]])
  assert.deepEqual(
    checkLinks(saved, pages, moved),
    new Set(['/guide.md', '/guide.mdx']),
  )
  assert.throws(
    () => checkLinks(saved, pages, `${moved}\n/drafts/notes /guide 301`),
    /drafts\/notes/,
  )
  assert.throws(
    () => checkLinks(saved, pages, '/start /guide 301'),
    /start\.md/,
  )
  assert.throws(() => checkLinks(saved, pages, ''), /start/)
  assert.throws(
    () => checkLinks(saved, pages, '/start /missing 301'),
    /missing/,
  )
  assert.throws(
    () => checkLinks(saved, pages, '/start /old 301\n/old /start 301'),
    /old/,
  )
})

test('explicit redirects from the homepage must move both index mirrors', () => {
  const inventory = { '/': [], '/guide': [] }
  const pages = new Map([['/guide', 'Guide']])
  const rules = `/ /guide 301
/index.md /guide.md 301
/index.mdx /guide.mdx 301`
  assert.deepEqual(
    checkLinks(inventory, pages, rules),
    new Set(['/guide.md', '/guide.mdx']),
  )
  assert.throws(() => checkLinks(inventory, pages, '/ /guide 301'), /index\.md/)
  for (const suffix of ['.md', '.mdx']) {
    const wrong = rules.replace(`/index${suffix} `, `/${suffix} `)
    assert.throws(() => checkLinks(inventory, pages, wrong), /index\.md/)
  }
})

test('redirects to the homepage must target both index mirrors', () => {
  const inventory = { '/start': [], '/': [] }
  const pages = new Map([['/', 'Home']])
  const rules = `/start / 301
/start.md /index.md 301
/start.mdx /index.mdx 301`
  assert.deepEqual(
    checkLinks(inventory, pages, rules),
    new Set(['/index.md', '/index.mdx']),
  )
  for (const suffix of ['.md', '.mdx']) {
    const wrong = rules.replace(`/index${suffix} `, `/${suffix} `)
    assert.throws(() => checkLinks(inventory, pages, wrong), /start\.md/)
  }
})

test('a link through a moved page must reach the right repeated heading', () => {
  const inventory = { ...saved, '/learn/intro': [] }
  const pages = new Map([
    ['/guide', guide],
    ['/learn/intro', '<a href="../st%61rt/#install-1">Install again</a>'],
  ])
  checkLinks(inventory, pages, moved)
  for (const path of ['../start', '/start/', '/st%61rt']) {
    pages.set('/learn/intro', `<a href="${path}#install-2">Install again</a>`)
    assert.throws(() => checkLinks(inventory, pages, moved), /install-2/, path)
  }
})

test('a redirected link can target any unique element on the new page', () => {
  const section = '<section id="examples"></section>'
  const content = `<main id="blume-content">${guide}${section}</main>`
  const pages = new Map([
    ['/guide', content],
    [
      '/',
      '<a href="/start#blume-content">Skip</a><a href="/start#examples">Examples</a>',
    ],
  ])
  const inventory = { ...saved, '/': [] }
  checkLinks(inventory, pages, moved)
  pages.set('/guide', content + section)
  assert.throws(() => checkLinks(inventory, pages, moved), /\/guide#examples/)
})

test('an old heading needs exactly one target on the destination page', () => {
  const inventory = { ...saved, '/guide': ['install', 'retry'] }
  const renamed = '<h2 id="install">Install</h2><h2 id="retry">Retry</h2>'
  const alias = '<a id="install-1"></a>'
  const pages = new Map([['/guide', renamed + alias]])
  checkLinks(inventory, pages, moved)
  pages.set('/guide', `${renamed}<!-- ${alias} -->`)
  assert.throws(() => checkLinks(inventory, pages, moved), /start#install-1/)
  pages.set('/guide', guide + alias)
  assert.throws(() => checkLinks(saved, pages, moved), /guide#install-1/)

  const panel = '<div id="install-1">Panel</div>'
  pages.set('/guide', renamed + panel)
  assert.throws(() => checkLinks(inventory, pages, moved), /start#install-1/)
  pages.set(
    '/guide',
    `<header id="banner"><template>${panel}</template></header>${guide}`,
  )
  checkLinks(saved, pages, moved)
  for (const html of [panel + guide, guide + panel]) {
    pages.set('/guide', html)
    assert.throws(
      () => checkLinks(saved, pages, moved),
      /Ambiguous target: \/guide#install-1/,
    )
  }
})

test('the inventory records every new page and heading under its own path', () => {
  const pages = new Map([['/guide', guide]])
  checkLinks(saved, pages, moved)
  assert.throws(
    () => checkLinks({ ...saved, '/guide': ['install'] }, pages, moved),
    /guide#install-1/,
  )
  pages.set('/intro', '<h1>Welcome</h1>')
  assert.throws(() => checkLinks(saved, pages, moved), /intro/)
})

test('a candidate cannot retire a bookmark by deleting its inventory entry', () => {
  const previous = { '/start': ['install', 'install-1'] }
  const pages = new Map([['/guide', guide]])
  checkLinks(saved, pages, moved, previous)
  const shortened = { ...saved, '/start': ['install'] }
  assert.throws(
    () => checkLinks(shortened, pages, moved, previous),
    /start#install-1/,
  )
  assert.throws(
    () => checkLinks({ '/guide': saved['/guide'] }, pages, '', previous),
    /start/,
  )
})
