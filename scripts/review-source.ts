import { isUtf8 } from 'node:buffer'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { engine, graph } from './affected-graph.ts'
import { baseText, requireBaseScript } from './measure.ts'
import { type Family, object, text } from './review.ts'
import { inventory } from './verification-inputs.ts'

export type Settings = {
  effort: 'medium' | 'high'
  maxPromptBytes: number
  timeoutMs: number
}

export function modelFor(family: Family, role: string) {
  return family === 'astra'
    ? 'gpt-6.3-astra'
    : role === 'comment_review'
      ? 'claude-sonnet-5-6'
      : 'claude-opus-5-6'
}

export function riskPathsFor(files: { path: string; security: boolean }[]) {
  const risk = new Set(inventory(new Set(files.map(({ path }) => path))))
  for (const { path, security } of files) {
    if (security || path.startsWith('packages/engine/src/')) risk.add(path)
  }
  return [...risk].sort()
}

export function reviewRules(base: string, sources: string[]) {
  for (const path of [
    'scripts/verification-inputs.ts',
    'scripts/review.ts',
    'scripts/review-source.ts',
    'scripts/affected-graph.ts',
    'packages/engine/test/guards/source.ts',
  ])
    requireBaseScript(base, join(import.meta.dirname, '..', path), path)
  const rules = JSON.parse(
    baseText(base, 'scripts/review-prompts/settings.json'),
  )
  const settings: Record<string, Settings> = {}
  for (const source of sources) {
    const { effort, maxPromptBytes, timeoutMs } = rules[source]
    if (
      (effort !== 'medium' && effort !== 'high') ||
      !Number.isSafeInteger(maxPromptBytes) ||
      maxPromptBytes <= 0 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 2147483647 ||
      Object.keys(rules[source]).length !== 3
    )
      throw new Error(`Invalid review settings: ${source}`)
    settings[source] = { effort, maxPromptBytes, timeoutMs }
  }
  const paths = Object.fromEntries(
    ['shared', ...sources].map((name) => [
      name,
      `scripts/review-prompts/${name}.md`,
    ]),
  )
  const templates = new Map<string, string>()
  for (const [name, path] of Object.entries(paths)) {
    const template = baseText(base, path)
    if (!text(template)) throw new Error(`Invalid review template: ${name}`)
    templates.set(name, template)
  }
  return { settings, paths, templates }
}

// Why: neither checkout paths nor reviewer strings may reach Git as revision expressions.
function snapshot(commit: string, binary?: Map<string, string>) {
  const decode = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
  const options = ['--no-replace-objects', '--no-lazy-fetch']
  const maxBuffer = 64 * 1024 * 1024
  const listing = execFileSync(
    'git',
    [...options, 'ls-tree', '-rz', '--full-tree', commit],
    { maxBuffer },
  )
  const entries = []
  for (let start = 0; start < listing.length; ) {
    const end = listing.indexOf(0, start)
    const tab = listing.indexOf(9, start)
    if (tab < start || tab >= end - 1) throw Error('Invalid tree entry')
    const header = listing.toString('ascii', start, tab)
    const name = listing.subarray(tab + 1, end)
    start = end + 1
    // Why: Git forbids a zero byte in a path, so a byte name cannot shadow a text name.
    const path =
      binary && !isUtf8(name)
        ? `\0${name.toString('hex')}`
        : decode.decode(name)
    if (header.startsWith('120000 blob ')) continue
    const id = /^100(?:644|755) blob ([0-9a-f]{40})$/.exec(header)?.[1]
    if (!id) throw Error('Unsupported tree entry')
    entries.push({ id, path })
  }
  const blobs = execFileSync('git', [...options, 'cat-file', '--batch'], {
    input: entries.map(({ id }) => `${id}\n`).join(''),
    maxBuffer,
  })
  const files = new Map<string, string>()
  let offset = 0
  for (const { id, path } of entries) {
    const end = blobs.indexOf(10, offset)
    const [hash, type, size] = blobs.toString('ascii', offset, end).split(' ')
    if (hash !== id || type !== 'blob') throw Error('Missing source')
    offset = end + 1
    const bytes = blobs.subarray(offset, offset + Number(size))
    if (bytes.includes(0) || !isUtf8(bytes)) {
      if (!binary) throw Error('Binary source')
      binary.set(path, bytes.toString('hex'))
    } else files.set(path, decode.decode(bytes))
    offset += bytes.length + 1
  }
  return files
}

export function reviewSource(
  base: string,
  head: string,
  mergeBase: string,
  changed: string[],
  preserveBytes = false,
) {
  const trees = { base, candidate: head }
  const binary = preserveBytes
    ? { base: new Map<string, string>(), candidate: new Map<string, string>() }
    : undefined
  const files = {
    base: snapshot(base, binary?.base),
    candidate: snapshot(head, binary?.candidate),
  }
  const names = [...files.candidate.keys()]
    .filter((path) => path.startsWith(`${engine}/`))
    .map((path) => path.slice(engine.length + 1))
    .filter((path) => /^(src\/.+\.(ts|mjs)|test\/.+\.ts)$/.test(path))
  const { callers, paths } = graph(
    changed,
    names,
    (file) => files.candidate.get(`${engine}/${file}`) ?? '',
  )
  const suggestions = [...callers, ...Object.keys(paths)].map(
    (file) => `${engine}/${file}`,
  )
  function lookup(request: unknown) {
    if (!object(request) || Object.keys(request).length !== 2) return
    const { tree, read, search } = request
    if (tree !== 'base' && tree !== 'candidate') return
    if (text(read)) return files[tree].get(read)
    if (typeof search === 'string' && search.length && !search.includes('\0'))
      return [...files[tree]]
        .filter(([, body]) => body.includes(search))
        .map(([path]) => path)
  }
  return { context: { trees, mergeBase, suggestions }, lookup, files, binary }
}
