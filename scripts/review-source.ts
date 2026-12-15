import { execFileSync } from 'node:child_process'
import { engine, graph } from './affected-graph.ts'
import { object, text } from './review.ts'

// Why: neither checkout paths nor reviewer strings may reach Git as revision expressions.
function snapshot(commit: string) {
  const decode = new TextDecoder('utf8', { fatal: true, ignoreBOM: true })
  const options = ['--no-replace-objects', '--no-lazy-fetch']
  const maxBuffer = 64 * 1024 * 1024
  const listing = execFileSync(
    'git',
    [...options, 'ls-tree', '-rz', '--full-tree', commit],
    { maxBuffer },
  )
  const entries = []
  for (const row of decode.decode(listing).split('\0')) {
    if (!row) continue
    const match = /^100(?:644|755) blob ([0-9a-f]{40})\t(.+)$/s.exec(row)
    if (match?.[1] && match[2]) entries.push({ id: match[1], path: match[2] })
    else if (!row.startsWith('120000 blob '))
      throw Error('Unsupported tree entry')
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
    if (bytes.includes(0)) throw Error('Binary source')
    files.set(path, decode.decode(bytes))
    offset += bytes.length + 1
  }
  return files
}

export function reviewSource(
  base: string,
  head: string,
  mergeBase: string,
  changed: string[],
) {
  const trees = { base, candidate: head }
  const files = { base: snapshot(base), candidate: snapshot(head) }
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
  return { context: { trees, mergeBase, suggestions }, lookup }
}
