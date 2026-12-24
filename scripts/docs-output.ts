import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, normalize, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Navigation, NavNode } from 'blume'
import type { ApiPagesIndex } from 'blume/ai/api/handlers.ts'
import type { BlumeManifest } from 'blume/core/types.ts'
import type { SearchDocument } from 'blume/search/documents.ts'
import { checkFiles, publicInputs } from './docs-public.ts'

const json = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
const read = (file: string) => readFileSync(join('dist', file), 'utf8')

const { routes }: BlumeManifest = json('.blume/blume.manifest.json')
const { inputs, output } = json('.blume/public-docs.json')
const sources = routes.map((route) => {
  assert(
    route.sourcePath && !route.draft && !route.hidden,
    `Non-public page: ${route.path}`,
  )
  return route.sourcePath
})
const includes = Object.keys(json('.blume/src/generated/includes.json'))
const prefix = normalize('blume-assets/content/')
const downloads = Object.keys(output)
  .filter((file) => file.startsWith(prefix))
  .map((file) => resolve(file.slice(prefix.length)))
assert.deepEqual(
  publicInputs(process.cwd(), sources, includes, downloads),
  inputs,
  'Public sources changed; rebuild the docs',
)
const index: ApiPagesIndex = JSON.parse(read('api/docs/pages.json'))
const { site } = index
assert(site && new URL(site).origin === site, 'Invalid site in pages.json')
if (process.env.DOCS_ORIGIN) {
  assert.equal(
    site,
    new URL(process.env.DOCS_ORIGIN).origin,
    'Wrong docs origin',
  )
}
const paths = routes.map(({ path }) => path).sort()
assert(paths.includes('/'), 'Missing docs home page')
assert.equal(index.count, paths.length, 'Wrong page count in pages.json')
function byRoute<T extends { route: string }>(name: string, entries: T[]) {
  assert.deepEqual(entries.map(({ route }) => route).sort(), paths, name)
  return new Map(entries.map((entry) => [entry.route, entry]))
}
const summaries = byRoute('pages.json', index.pages)
const search = byRoute<SearchDocument>(
  'blume-search.json',
  JSON.parse(read('blume-search.json')),
)
const nav: Navigation = JSON.parse(read('api/docs/navigation.json'))
function pages(nodes: NavNode[]): Extract<NavNode, { kind: 'page' }>[] {
  return nodes.flatMap((node) =>
    node.kind === 'page' ? [node] : pages(node.children),
  )
}
const sidebar = byRoute('navigation.json', pages(nav.sidebar))

const llms = read('llms.txt')
const urls = paths.map((path) => site + path)
assert.deepEqual(
  Array.from(
    read('sitemap.xml').matchAll(/<loc>(.*?)<\/loc>/g),
    (m) => m[1],
  ).sort(),
  urls,
  'sitemap.xml',
)
const resources = [
  '/llms-full.txt',
  '/index.md',
  '/api/docs/pages.json',
  '/.well-known/api-catalog',
  '/agent-readability.json',
  '/sitemap.xml',
]
assert.deepEqual(
  Array.from(llms.matchAll(/^- \[.*?\]\(([^)]+)\)/gm), (m) => m[1]).sort(),
  [...urls, ...resources.map((path) => site + path)].sort(),
  'llms.txt',
)

const discovery = JSON.parse(read('agent-readability.json'))
assert.equal(discovery.site, site)
assert.deepEqual(discovery.artifacts, {
  markdown: { pattern: `${site}/{route}.md` },
  api: {
    openapi: `${site}/openapi.json`,
    pages: `${site}/api/docs/pages.json`,
  },
  llmsTxt: `${site}/llms.txt`,
  llmsFullTxt: `${site}/llms-full.txt`,
  apiCatalog: `${site}/.well-known/api-catalog`,
  sitemap: `${site}/sitemap.xml`,
})
assert(read('robots.txt').includes(`Sitemap: ${discovery.artifacts.sitemap}`))
const catalog = JSON.parse(read('.well-known/api-catalog'))
assert.equal(
  catalog.linkset[0]['service-desc'][0].href,
  discovery.artifacts.api.openapi,
)
const api = JSON.parse(read('openapi.json'))
assert.equal(api.servers[0].url, site)
for (const route of [
  '/api/docs/navigation.json',
  '/api/docs/pages.json',
  '/api/docs/pages/{route}.json',
  '/{route}.md',
  '/llms.txt',
  '/llms-full.txt',
  '/agent-readability.json',
]) {
  assert(api.paths[route]?.get, `Missing ${route} in openapi.json`)
}

for (const route of routes) {
  const { path, title, description, id } = route
  const stem = path === '/' ? 'index' : path.slice(1)
  const url = `${site}${path}`
  const page = summaries.get(path)
  assert(
    page && title.trim() && description?.trim(),
    `Missing metadata for ${path}`,
  )
  const detail = `api/docs/pages/${stem}.json`
  assert.partialDeepStrictEqual(
    page,
    {
      title,
      description,
      url,
      markdownUrl: `${site}/${stem}.md`,
      json: `${site}/${detail}`,
    },
    `Invalid pages.json entry: ${path}`,
  )
  const markdown = read(`${stem}.md`)
  assert(markdown.trim(), `Empty mirror: ${path}`)
  assert(read(`${stem}.mdx`).trim(), `Empty source mirror: ${path}`)
  assert(
    isDeepStrictEqual(JSON.parse(read(detail)), { ...page, markdown }),
    `Inconsistent ${detail}`,
  )
  const html = read(join(path.slice(1), 'index.html'))
  assert(
    html.includes(`rel="canonical" href="${url}"`),
    `Wrong canonical link: ${path}`,
  )
  assert(
    html.includes(`href="/${stem}.md" rel="alternate"`),
    `Wrong mirror link: ${path}`,
  )
  const hit = search.get(path)
  assert(
    hit?.title === title &&
      hit.description === description &&
      hit.content.trim(),
    `Invalid search entry: ${path}`,
  )
  const item = sidebar.get(path)
  assert(
    item?.pageId === id && item.label.trim(),
    `Invalid navigation: ${path}`,
  )
}

checkFiles('dist', output)
