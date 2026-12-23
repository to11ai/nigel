import assert from 'node:assert/strict'
import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { outline } from '../packages/engine/test/helpers/docs.ts'

const page = /\.mdx?$/i
const material =
  /^(?:docs|examples|\.agents|\.claude|\.nigel|scripts\/review-prompts|packages\/engine\/test\/fixtures)\//
const reference =
  /(?:\b(?:docs|examples|evaluations|review-prompts)|\.(?:agents|claude|nigel))\/[\w.*$#/{}-]*|\b[\w./-]+\.mdx?\b(?:#[\w-]+)?|(?<=['"])(?:docs|examples|review-prompts)(?=['"])/g

export function inventory(files: ReadonlyMap<string, string | Buffer>) {
  const sources = []
  const sections = []
  const links = []
  const readers = []
  for (const [path, data] of files) {
    const markdown = page.test(path)
    const binary = Buffer.isBuffer(data) && (data.includes(0) || !isUtf8(data))
    assert(!markdown || !binary, `Expected UTF-8 Markdown: ${path}`)
    const text = binary ? '' : data.toString()
    if (
      !markdown ||
      /^(?:\.agents\/|\.nigel\/|scripts\/review-prompts\/)|(?:^|\/)(AGENTS|CLAUDE)\.md$/.test(
        path,
      )
    ) {
      for (const [i, line] of text.split('\n').entries()) {
        for (const [match] of line.matchAll(reference)) {
          const literal = match.replace(/\.$/, '')
          // Why: review prompts can name a checkout before the docs root.
          // Keep the full path for tracked files and known material roots.
          const target =
            material.test(literal) || files.has(literal.replace(/#.*/, ''))
              ? literal
              : literal.replace(
                  /^.*?\/(?=docs\/|examples\/|review-prompts\/)/,
                  '',
                )
          readers.push({ from: path, line: i + 1, target })
        }
      }
    }
    if (
      !markdown &&
      !material.test(path) &&
      path !== 'LICENSE' &&
      !/^evaluations\/.*\.json$/.test(path)
    )
      continue
    sources.push(path)
    const parts = markdown
      ? outline(text)
      : [{ index: 0, fragment: '', links: [] }]
    const lines = text.split(/(?<=\n)/)
    for (const [i, { index, fragment, links: targets }] of parts.entries()) {
      const body = markdown
        ? lines.slice(index, parts[i + 1]?.index).join('')
        : data
      const id = path + fragment
      sections.push({
        path,
        id,
        line: index + 1,
        bytes: Buffer.byteLength(body),
        digest: hash('sha256', body),
      })
      for (const link of targets) links.push({ from: id, link })
    }
  }
  return { sources, sections, links, readers }
}

type Inventory = ReturnType<typeof inventory>

export function measure(corpus: Inventory, reading: string[]) {
  assert(
    Array.isArray(reading) && reading.length,
    'Expected a nonempty reading list',
  )
  const chosen = new Set(reading)
  const missing = new Set(chosen)
  const files = new Set<string>()
  let bytes = 0
  let sections = 0
  for (const { path, id, bytes: size } of corpus.sections) {
    if (!chosen.has(path) && !chosen.has(id)) continue
    missing.delete(path)
    missing.delete(id)
    files.add(path)
    bytes += size
    sections++
  }
  assert(!missing.size, `Unknown reading: ${[...missing].join(', ')}`)
  return { files: files.size, sections, bytes }
}

export function compare(before: Inventory, after: Inventory) {
  const current = new Map(after.sections.map(({ id, digest }) => [id, digest]))
  const missing = []
  const edited = []
  const retained = []
  for (const { id, digest } of before.sections) {
    if (!current.has(id)) missing.push(id)
    else if (current.get(id) === digest) retained.push(id)
    else edited.push(id)
    current.delete(id)
  }
  return { missing, edited, retained, added: [...current.keys()] }
}

const baseline = '71cc55df865e4534bbe01fec92f8104030fa79e4'

// Why: an omission in the collector would otherwise affect both sides equally.
export function checkSources(paths: string[]) {
  assert.equal(
    hash('sha256', `${paths.join('\n')}\n`),
    'e28c6abe29c43647552fdaf7a6f3061c63c7c71f807dfdcf9f9f3111a5a249f1',
    `Incomplete documentation sources for ${baseline}`,
  )
}

const common = [
  'AGENTS.md',
  'README.md',
  'docs/roadmap.md',
  'docs/design/overview.md',
  'docs/design/implementation.md',
  'docs/agents/development.md',
  'docs/agents/domain.md',
  '.agents/skills/implement/SKILL.md',
  '.agents/skills/tdd/SKILL.md',
  'GLOSSARY.md',
]
const original = {
  lease: [...common, 'docs/design/runs-and-sandboxes.md'],
  approval: [
    ...common,
    'docs/design/tasks-and-process.md',
    'docs/adr/0002-the-process-is-a-graph-of-stages.md',
  ],
  upgrade: common,
}

// Why: read the committed bytes, including link destinations, without following
// links or running the other revision's code, filters or checkout hooks.
function collect(revision: string, routes: typeof original) {
  assert.match(revision, /^[a-f0-9]{40}$/)
  const git = (args: string[], input?: string) =>
    execFileSync('git', ['--no-replace-objects', ...args], {
      // Why: some Git versions lack --no-lazy-fetch. Deny transports even
      // where Git does not recognise the environment setting either.
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '' },
      input,
      maxBuffer: 64 * 1024 * 1024,
    })
  assert.equal(git(['cat-file', '-t', revision]).toString(), 'commit\n')
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
  const entries = decoder
    .decode(git(['ls-tree', '-rz', '--full-tree', revision]))
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t')
      const [, type, id] = entry.slice(0, tab).split(' ')
      assert(type === 'blob' && id, 'Expected a blob')
      return { path: entry.slice(tab + 1), id }
    })
  const blobs = git(
    ['cat-file', '--batch'],
    entries.map(({ id }) => `${id}\n`).join(''),
  )
  const files = new Map<string, Buffer>()
  let start = 0
  for (const { id, path } of entries) {
    const end = blobs.indexOf(10, start)
    const [oid, type, size] = blobs.toString('ascii', start, end).split(' ')
    assert(oid === id && type === 'blob', `Missing blob: ${path}`)
    start = end + 1 + Number(size)
    assert(blobs[start] === 10, `Incomplete blob: ${path}`)
    files.set(path, blobs.subarray(end + 1, start))
    start++
  }
  const corpus = inventory(files)
  const readings = Object.fromEntries(
    (Object.keys(original) as (keyof typeof original)[]).map((task) => {
      const paths = routes[task]
      return [task, { paths, ...measure(corpus, paths) }]
    }),
  )
  return {
    revision,
    footprint: measure(corpus, corpus.sources),
    markdown: measure(
      corpus,
      corpus.sources.filter((path) => page.test(path)),
    ),
    readings,
    ...corpus,
  }
}

if (import.meta.main) {
  const [revision, routes, extra] = process.argv.slice(2)
  assert(
    revision && !extra,
    'Usage: node scripts/docs-inventory.ts <full commit id> [readings.json]',
  )
  const before = collect(baseline, original)
  checkSources(before.sources)
  const after = collect(
    revision,
    routes ? JSON.parse(readFileSync(routes, 'utf8')) : original,
  )
  const changes = compare(before, after)
  console.log(JSON.stringify({ before, after, ...changes }))
  if (changes.missing.length) process.exitCode = 1
}
