import assert from 'node:assert/strict'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import type { BlumeManifest } from 'blume/core/types.ts'

type Inventory = Record<string, string[]>

function decoded(value: string) {
  try {
    return decodeURIComponent(value)
  } catch {
    // Why: Blume's preview keeps malformed escapes as sent.
    return value
  }
}

function mirrorPath(path: string, suffix: string) {
  return (path === '/' ? '/index' : path) + suffix
}

export function checkLinks(
  inventory: Inventory,
  pages: ReadonlyMap<string, string>,
  rules: string,
  previous?: Inventory,
) {
  if (previous !== undefined) {
    assert(previous && Object.keys(previous).length, 'Empty previous inventory')
    for (const [path, ids] of Object.entries(previous)) {
      assert(Array.isArray(ids), `Invalid previous inventory: ${path}`)
      assert(Array.isArray(inventory[path]), `Removed public page: ${path}`)
      for (const id of ids) {
        assert(inventory[path].includes(id), `Removed bookmark: ${path}#${id}`)
      }
    }
  }
  const redirects = new Map<string, string>()
  for (const line of rules.trim().split('\n')) {
    if (!line) continue
    const [from, to, status, extra] = line.split(' ')
    assert(
      from &&
        to &&
        status &&
        extra === undefined &&
        /^30[1278]$/.test(status) &&
        !redirects.has(from),
      `Invalid redirect: ${line}`,
    )
    redirects.set(from, to)
  }
  // Why: a move must preserve both mirrors, even when Blume reserves the
  // homepage mirrors instead of generating redirects for them.
  const unexpected = new Set(redirects.keys())
  const mirrors = new Set<string>()
  for (const from of Object.keys(previous ?? inventory)) {
    const to = redirects.get(from)
    if (!to) continue
    assert(
      !pages.has(from) && pages.has(to),
      `Redirect must reach a public page directly: ${from} → ${to}`,
    )
    unexpected.delete(from)
    for (const suffix of ['.md', '.mdx']) {
      const mirror = mirrorPath(from, suffix)
      const destination = mirrorPath(to, suffix)
      assert.equal(
        redirects.get(mirror),
        destination,
        `Missing or wrong redirect: ${mirror}`,
      )
      mirrors.add(destination)
      unexpected.delete(mirror)
    }
  }
  assert(!unexpected.size, `Unexpected redirect: ${[...unexpected].join(', ')}`)
  const targets = new Map<
    string,
    { bookmarks: Set<string>; counts: Map<string, number> }
  >()
  const links = []
  for (const [path, source] of pages) {
    const recorded = inventory[path]
    assert(Array.isArray(recorded), `Unrecorded public page: ${path}`)
    const html = source.replace(
      /<!--[\s\S]*?-->|(<(script|style|template|textarea|title)\b[^>]*>)[\s\S]*?<\/\2>/gi,
      '$1',
    )
    // Why: a browser can land on any element with the ID, even though only
    // a heading or an explicit alias can preserve a saved bookmark.
    const counts = new Map<string, number>()
    const bookmarks = new Set<string>()
    for (const [, tag, double, single, bare] of html.matchAll(
      /<([a-z][^\s/>]*)(?:[^<>"']|"[^"]*"|'[^']*')*?\sid\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    )) {
      const id = double ?? single ?? bare
      assert(tag && id !== undefined)
      counts.set(id, (counts.get(id) ?? 0) + 1)
      if (/^h[1-6]$/i.test(tag)) {
        assert(
          recorded.includes(id),
          `Unrecorded public heading: ${path}#${id}`,
        )
      } else if (!/^(a|span)$/i.test(tag)) continue
      bookmarks.add(id)
    }
    for (const id of bookmarks) {
      assert(counts.get(id) === 1, `Ambiguous target: ${path}#${id}`)
    }
    targets.set(path, { bookmarks, counts })
    if (!redirects.size) continue
    // Why: Blume checks fragments on direct links but stops at a redirect.
    const base = new URL(
      path,
      process.env.DOCS_ORIGIN ?? 'http://localhost:4321',
    )
    for (const [, , href] of html.matchAll(
      /<a\b[^>]*\shref=(["'])([^"']*#[^"']+)\1/gi,
    )) {
      assert(href)
      const url = new URL(href, base)
      if (url.origin !== base.origin) continue
      const route = decoded(url.pathname).replace(/\/+$/, '') || '/'
      const destination = redirects.get(route)
      if (!destination) continue
      const id = decoded(url.hash.slice(1).replace(/:~:.*/, ''))
      if (id && id !== 'top') links.push({ path, href, destination, id })
    }
  }
  for (const [path, fragments] of Object.entries(inventory)) {
    const destination = redirects.get(path) ?? path
    const page = targets.get(destination)
    assert(page, `Missing public page: ${path} → ${destination}`)
    for (const id of fragments) {
      assert(page.bookmarks.has(id), `Missing saved link: ${path}#${id}`)
    }
  }
  for (const { path, href, destination, id } of links) {
    assert(
      targets.get(destination)?.counts.get(id) === 1,
      `Broken link from ${path}: ${href} → ${destination}#${id}`,
    )
  }
  return mirrors
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { previous: { type: 'string' } } })
  const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
  const { routes }: BlumeManifest = json('.blume/blume.manifest.json')
  const pages = new Map<string, string>()
  for (const { path, hidden, draft } of routes) {
    if (hidden || draft) continue
    pages.set(path, readFileSync(join('dist', path, 'index.html'), 'utf8'))
  }
  const rules = 'dist/_redirects'
  const mirrors = checkLinks(
    json('scripts/docs-links.json'),
    pages,
    existsSync(rules) ? readFileSync(rules, 'utf8') : '',
    values.previous === undefined ? undefined : json(values.previous),
  )
  for (const path of mirrors) {
    const file = lstatSync(join('dist', path), { throwIfNoEntry: false })
    assert(file?.isFile() && file.size, `Missing mirror destination: ${path}`)
  }
}
