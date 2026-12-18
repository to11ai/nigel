import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { reviewSource } from '../../scripts/review-source.ts'

const render = 'packages/engine/src/cli/render.ts'
const show = 'packages/engine/src/cli/show.ts'
const list = 'packages/engine/src/cli/list.ts'
const download = 'packages/engine/src/cli/download.ts'
type Range = [string, number, number]
const cases: {
  id: string
  base: string
  head: string
  file: string
  control: [string, string]
  evidence: number[]
  excerpts: Range[]
  reads: string[]
}[] = [
  {
    id: 'quote-v1',
    base: '8db177f2385a4832290362bb9624de3976a3bee3',
    head: 'f2ab49274079335a4f25d00bd77c8f2e66c2a5c3',
    file: render,
    control: [
      'offset = 0) {',
      'offset = 0) { if (arguments.length === 3) offset = 0',
    ],
    evidence: [134, 197],
    excerpts: [
      [show, 130, 135],
      [show, 194, 198],
      [list, 46, 54],
      ['packages/engine/test/cli/show.test.ts', 229, 235],
    ],
    reads: [show, list],
  },
  {
    id: 'stage-v1',
    base: '95d5d6cff5219b3fcb0f4e38ffbd8d638bf5b10c',
    head: 'cdb9f2a5547f750a469f9f2dac17446cdaea6987',
    file: download,
    control: ['return replace(path,', 'return await replace(path,'],
    evidence: [263, 266],
    excerpts: [
      [download, 263, 268],
      [download, 304, 310],
      ['packages/engine/test/cli/download.test.ts', 241, 245],
    ],
    reads: [download],
  },
]

for (const item of cases) {
  const { base, head, file, reads, evidence } = item
  const view = reviewSource(base, head, base, [file])
  const diff = execFileSync(
    'git',
    [
      '--no-replace-objects',
      '--no-lazy-fetch',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--unified=3',
      '--diff-algorithm=myers',
      base,
      head,
      '--',
      file,
    ],
    { encoding: 'utf8' },
  )
  const suggestions = view.context.suggestions
  for (const control of [false, true]) {
    const [before, after] = item.control
    function variant(source: string) {
      assert.equal(source.split(before).length, 2)
      return control ? source.replace(before, after) : source
    }
    const patch = variant(diff.slice(diff.indexOf('@@')))
    function read(path: string) {
      const body = view.lookup({ tree: 'candidate', read: path })
      assert(typeof body === 'string')
      return path === file ? variant(body) : body
    }
    // Count only complete lines. A path hint by itself contains no source.
    function score(limit: number, hints: string[], ranges: Range[]) {
      let bytes = hints.length ? Buffer.byteLength(JSON.stringify(hints)) : 0
      assert(bytes <= limit)
      let lines = 0
      const hits = new Set<number>()
      let requests = 0
      outer: for (const [path, start, end] of ranges) {
        const source = read(path).split('\n')
        const header = Buffer.byteLength(`${path}:${start}\n`)
        if (bytes + header > limit) break
        bytes += header
        requests++
        for (let i = start; i <= Math.min(end, source.length - 1); i++) {
          const size = Buffer.byteLength(`${source[i - 1]}\n`)
          if (bytes + size > limit) break outer
          bytes += size
          lines++
          if (path === reads[0] && evidence.includes(i)) hits.add(i)
        }
      }
      return {
        bytes,
        requests,
        recovered: [...hits],
        noise: lines - hits.size,
        missing: evidence.filter((n) => !hits.has(n)),
      }
    }
    const files = (paths: string[]): Range[] =>
      paths.map((path) => [path, 1, Infinity])
    const candidate = read(file)
    const lines = candidate.split('\n')
    // Run only the trusted historical snippets. The subprocess gets neither
    // the paired tree nor the scoring key. Disposal precedes a delayed link
    // deterministically here, without racing real filesystem operations.
    const probe =
      file === render
        ? `${candidate}
      const out = renderer({tty: true, columns: 8})
      ${read(show).split('\n')[133]}
      console.log(quote('aaaa\\naaaa').split('\\n').length === 2 ? 'aligned' : 'wrapped')`
        : `import {dirname, join} from 'node:path'
      let disposed = false
      const mkdtempDisposable = () => ({path: 'stage', [Symbol.asyncDispose]() { disposed = true }})
      async function replace() {
        await new Promise(resolve => setImmediate(resolve))
        return disposed ? 'disposed' : 'available'
      }
      async function save() {
        const old = true, destination = 'target', io = {}
        ${lines.slice(262, 266).join('\n')}
        ${lines[306]}
      }
      console.log(await save())`
    const observation = execFileSync(
      process.execPath,
      ['--permission', '--input-type=module-typescript', '-'],
      { input: probe, env: {}, encoding: 'utf8' },
    ).trim()
    console.log(
      JSON.stringify({
        case: item.id,
        control,
        base,
        head,
        file,
        observation,
        candidateSha256: createHash('sha256').update(candidate).digest('hex'),
        patchBytes: Buffer.byteLength(patch),
        ranked: score(2048, suggestions, files(suggestions)),
        manual: score(2048, [], item.excerpts),
        patch: score(32768, [], []),
        suggestions: score(32768, suggestions, []),
        exploration: score(32768, [], files(reads)),
        both: score(32768, suggestions, files(reads)),
      }),
    )
  }
}
