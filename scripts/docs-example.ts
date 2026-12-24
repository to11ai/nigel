import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { closesFence, fenceStart, listPrefix, spanOpeners } from './handoffs.ts'
import { object, text } from './review.ts'

const sourceLink =
  /^https:\/\/github\.com\/to11ai\/nigel-factories\/tree\/(?!0{40})[0-9a-f]{40}(?:\/[\w-][\w.-]*)+$/
const digest = /^[a-f0-9]{64}$/

export function example(
  pin: unknown,
  evidence: Buffer,
  input: { definition: Buffer } | { guide: string },
  origin: 'fixture' | 'observed' = 'observed',
) {
  assert(
    object(pin) && hash('sha256', evidence) === pin.evidenceSha256,
    'Wrong evidence pin',
  )
  const record: unknown = JSON.parse(evidence.toString())
  assert(object(record) && record.origin === origin, 'Wrong evidence origin')
  const { project, engine, artifactSha256 } = pin
  assert(
    text(project) &&
      sourceLink.test(project) &&
      record.project === project &&
      text(engine) &&
      /^(?!0{40})[a-f0-9]{40}$/.test(engine) &&
      record.engine === engine &&
      text(artifactSha256) &&
      digest.test(artifactSha256) &&
      record.artifactSha256 === artifactSha256,
    'Invalid or incompatible project and engine pins',
  )
  const { excerpt, attribution, licence } = record
  assert(
    record.status === 'pass' &&
      licence === 'Apache-2.0' &&
      record.redistributable === true &&
      text(record.definitionSha256) &&
      digest.test(record.definitionSha256) &&
      text(attribution) &&
      /^[\p{L}\p{M}\d ©.,'’()-]+$/u.test(attribution) &&
      text(excerpt) &&
      !excerpt.includes('```') &&
      !excerpt.includes('\r'),
    'Invalid acceptance evidence',
  )
  for (const field of [
    'setup',
    'dependencies',
    'rights',
    'syntheticInputs',
    'expectedOutcomes',
    'recovery',
    'customisation',
  ]) {
    assert(text(record[field]), `Missing evidence: ${field}`)
  }
  if ('definition' in input) {
    assert(
      hash('sha256', input.definition) === record.definitionSha256,
      'Wrong definition',
    )
    const source = new TextDecoder('utf8', { fatal: true })
      .decode(input.definition)
      .replaceAll('\r\n', '\n')
    assert(`\n${source}\n`.includes(`\n${excerpt}\n`), 'Missing source excerpt')
  }
  const block = [
    '```yaml',
    excerpt,
    '```',
    '',
    `[Complete project](${project}) by ${attribution} (${licence}). Tested with [nigel](https://github.com/to11ai/nigel/commit/${engine}).`,
  ].join('\n')
  if ('guide' in input) {
    const lines = input.guide.split(/\r?\n/)
    const paragraphs: { first: number; depth: number; parts: string[] }[] = []
    const containers: string[] = []
    const quote = /^ {0,3}> ?/
    let fence = ''
    for (const [index, raw] of lines.entries()) {
      let line = raw
      // Why: a fence ends when its list item or quote ends. Further
      // markers inside the fence are literal, not new containers.
      for (const [depth, prefix] of containers.entries()) {
        const marker = prefix === '>' ? quote.exec(line)?.[0] : prefix
        if (marker && (line.startsWith(marker) || !line.trim())) {
          line = line.slice(marker.length)
          continue
        }
        containers.length = depth
        fence = ''
        break
      }
      if (fence) {
        if (closesFence(line, fence)) fence = ''
        continue
      }
      let previous = paragraphs.at(-1)
      if (previous && previous.first + previous.parts.length !== index)
        previous = undefined
      while (true) {
        const marker = quote.exec(line)?.[0]
        if (marker) {
          containers.push('>')
          line = line.slice(marker.length)
        } else {
          // Why: a dedented line may continue a wrapped label, but a
          // numbered sibling starts a new item outside that paragraph.
          const sameLevel = previous?.depth === containers.length
          const item = listPrefix(line, 0, sameLevel)
          if (!item) break
          containers.push(' '.repeat(item.indent))
          line = item.line
        }
        previous = undefined
      }
      fence = fenceStart.exec(line)?.[1] ?? ''
      if (fence || !line.trim()) continue
      if (previous) previous.parts.push(line)
      else
        paragraphs.push({
          first: index,
          depth: containers.length,
          parts: [line],
        })
    }
    let end = 0
    let comment = false
    for (const { first, parts } of paragraphs) {
      const paragraph = parts.join('\n')
      const openers = spanOpeners(paragraph)
      let ticks = ''
      for (const { index: offset, 0: token } of paragraph.matchAll(
        /`+|<!--|-->|<\/?[a-z][\w-]*(?=[\s/>]|$)|\[\s*Complete\s+project\s*\]/gi,
      )) {
        if (ticks) {
          if (token === ticks) ticks = ''
        } else if (token.startsWith('`')) {
          if (!comment) ticks = openers.get(offset) ?? ''
        } else if (token === '<!--') comment = true
        else if (token === '-->') comment = false
        else if (token.startsWith('<')) assert(comment, 'Raw HTML in guide')
        else {
          assert(!comment && !end, 'Hidden or ambiguous guide credit')
          end = first + paragraph.slice(0, offset).split('\n').length
        }
      }
    }
    const start = end - block.split('\n').length
    assert(
      start >= 0 && lines.slice(start, end).join('\n') === block,
      'Missing or changed guide example',
    )
  }
  return block
}

if (import.meta.main) {
  try {
    const [pin, evidence, guide] = process.argv.slice(2)
    assert(
      pin && evidence && process.argv.length <= 5,
      'Usage: node scripts/docs-example.ts pin.json evidence.json [guide.md]',
    )
    const block = example(
      JSON.parse(readFileSync(pin, 'utf8')),
      readFileSync(evidence),
      guide === undefined
        ? { definition: readFileSync(0) }
        : { guide: readFileSync(guide, 'utf8') },
    )
    if (guide === undefined) console.log(block)
  } catch (error) {
    console.error(
      error instanceof assert.AssertionError
        ? error.message
        : 'Unreadable example input',
    )
    process.exitCode = 1
  }
}
