import { lstatSync } from 'node:fs'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'

export interface Doc {
  path: string
  text: string
}

export async function readDocs(root: string): Promise<Doc[]> {
  const entries = await readdir(root, { withFileTypes: true })
  const paths = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        ['README.md', 'AGENTS.md', 'GLOSSARY.md', 'SECURITY.md'].includes(
          entry.name,
        ),
    )
    .map((entry) => entry.name)
  const rules = 'packages/engine/AGENTS.md'
  if (lstatSync(join(root, rules), { throwIfNoEntry: false })?.isFile()) {
    paths.push(rules)
  }
  if (entries.some((entry) => entry.isDirectory() && entry.name === 'docs')) {
    for (const entry of await readdir(join(root, 'docs'), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (entry.isFile() && /\.mdx?$/i.test(entry.name)) {
        paths.push(relative(root, join(entry.parentPath, entry.name)))
      }
    }
  }
  return Promise.all(
    paths.sort().map(async (path) => ({
      path,
      text: await readFile(join(root, path), 'utf8'),
    })),
  )
}

const blockBoundary =
  /^ {0,3}(?:#{1,6}(?:\s|$)|(?:=+|-+|([*_-])(?:\s*\1){2,})?\s*$)/
const containerStart = /^ {0,3}(?:> ?|(?:[-+*]|\d{1,9}[.)]) +)/
const fenceStart = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/

function* prose(text: string) {
  let fence: string | undefined
  const containers: string[] = []
  let inParagraph = false
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    let body = line
    // Why: leaving a nested item ends its fence but not the parent list.
    for (const [depth, prefix] of containers.entries()) {
      if (prefix === '>') {
        const quote = /^ {0,3}> ?/.exec(body)
        if (quote) {
          body = body.slice(quote[0].length)
          continue
        }
      } else if (body.startsWith(prefix) || !body.trim()) {
        body = body.slice(prefix.length)
        continue
      }
      // Why: a paragraph can wrap without repeating its list or quote prefix.
      if (
        inParagraph &&
        !blockBoundary.test(body) &&
        !containerStart.test(body) &&
        !fenceStart.test(body)
      )
        break
      containers.length = depth
      inParagraph = false
      fence = undefined
      break
    }
    if (fence) {
      const close = /^ {0,3}(`+|~+)\s*$/.exec(body)?.[1]
      if (close?.startsWith(fence)) fence = undefined
      continue
    }
    // Why: extra quote and list marks inside a fence belong to the example.
    while (true) {
      const opener = containerStart.exec(body)?.[0]
      if (!opener) break
      containers.push(opener.includes('>') ? '>' : ' '.repeat(opener.length))
      inParagraph = false
      body = body.slice(opener.length)
    }
    fence = fenceStart.exec(body)?.[1]
    const paragraph = !fence && !blockBoundary.test(body)
    if (!fence)
      yield { index, line, body, startsBlock: !inParagraph || !paragraph }
    inParagraph = paragraph
  }
}

export const workMarkers = [/\b(?:TODO|FIXME|HACK|XXX)\b/g, /@todo\b/gi]

function* inlineProse(text: string) {
  const lines = [...prose(text)]
  let start = 0
  for (const i of lines.keys()) {
    if (lines[i + 1]?.startsBlock === false) continue
    // Why: a code span can wrap. Keep offsets for labels with code and
    // remove paired backslashes before testing which openers are escaped.
    const paragraph = lines.slice(start, i + 1)
    const masked = paragraph
      .map(({ line }) => line)
      .join('\n')
      .replace(/\\\\/g, '  ')
      .replace(/(?<![`\\])(`+)(?!`).*?(?<!`)\1(?!`)/gs, (span) =>
        span.replace(/[^\n]/g, '`'),
      )
      .split('\n')
    for (const [j, row] of paragraph.entries())
      yield { ...row, masked: masked[j] ?? row.line }
    start = i + 1
  }
}

export function staleMarkers(docs: Doc[]) {
  const stale: { path: string; line: number; marker: string }[] = []
  for (const { path, text } of docs) {
    for (const { index, masked } of inlineProse(text)) {
      for (const pattern of workMarkers) {
        const marker = masked.match(pattern)?.[0]
        if (marker) {
          stale.push({ path, line: index + 1, marker })
          break
        }
      }
    }
  }
  return stale
}

const linkTarget = /\]\([^)]*\)/g

function inlineLinks(line: string) {
  return Array.from(line.matchAll(linkTarget), ([match]) => match.slice(2, -1))
}

// Why: GitHub treats ASCII symbols and Unicode punctuation as boundaries
// for underscore emphasis, but not other symbols such as ×.
const boundary = /[\s\p{P}$+<=>^`|~]/u

function headingText(title: string) {
  // Why: only an equal-width backtick run closes code. An unmatched run
  // leaves the rest of the heading open to emphasis.
  const parts = title.match(/\\[\\_]|`+|_+|[^`_\\]+|\\/g) ?? []
  const lastTick = new Map<string, number>()
  for (const [i, part] of parts.entries()) {
    if (part.startsWith('`')) lastTick.set(part, i)
  }

  const open: { index: number; width: number; canClose: boolean }[] = []
  const rejectedThrough = new Map<number, number>()
  let code = ''
  for (const [i, part] of parts.entries()) {
    if (code) {
      if (part === code) code = ''
    } else if (part.startsWith('`')) {
      // Why: outside code a lone backslash escapes only the first tick.
      // Inside code the backslash is literal, so closers keep their full width.
      const ticks = parts[i - 1] === '\\' ? part.slice(1) : part
      if ((lastTick.get(ticks) ?? -1) > i) code = ticks
    } else if (part.startsWith('_')) {
      const before = parts[i - 1]?.match(/.$/u)?.[0] ?? ' '
      const after = parts[i + 1]?.match(/^./u)?.[0] ?? ' '
      const canOpen = boundary.test(before) && !/\s/.test(after)
      const canClose = boundary.test(after) && !/\s/.test(before)
      // Why: the rule of three gives six closer classes. Once a class
      // rejects every earlier opener, scanning them again is quadratic.
      const kind = (canOpen ? 3 : 0) + (part.length % 3)
      const floor = rejectedThrough.get(kind) ?? -1
      let remaining = part.length
      while (canClose && remaining) {
        let index = open.length - 1
        let opener = open[index]
        while (
          opener &&
          opener.index > floor &&
          (canOpen || opener.canClose) &&
          part.length % 3 !== 0 &&
          (opener.width + part.length) % 3 === 0
        ) {
          opener = open[--index]
        }
        if (!opener || opener.index <= floor) {
          rejectedThrough.set(kind, i - 1)
          break
        }
        const markers = parts[opener.index] ?? ''
        const used = Math.min(remaining, markers.length)
        remaining -= used
        parts[opener.index] = markers.slice(used)
        open.length = markers.length === used ? index : index + 1
      }
      parts[i] = part.slice(0, remaining)
      if (remaining && canOpen) {
        open.push({ index: i, width: part.length, canClose })
      }
    }
  }
  return parts.join('')
}

export function outline(text: string) {
  const used = new Set<string>()
  const sections: { index: number; fragment: string; links: string[] }[] = []
  const preamble: string[] = []
  let links = preamble
  for (const { index, line } of prose(text)) {
    const title = /^ {0,3}#{1,6}\s+(.+)/.exec(line)?.[1]
    if (title) {
      const base = headingText(
        title.replace(/\s+#+\s*$/, '').replace(linkTarget, ']'),
      )
        .trim()
        .toLowerCase()
        .replace(/[^\p{L}\p{N}_ -]/gu, '')
        .replaceAll(' ', '-')
      let anchor = base
      for (let n = 1; used.has(anchor); n++) anchor = `${base}-${n}`
      used.add(anchor)
      links = []
      sections.push({ index, fragment: `#${anchor}`, links })
    }
    links.push(...inlineLinks(line))
  }
  if (sections[0]?.index !== 0)
    sections.unshift({ index: 0, fragment: '', links: preamble })
  return sections
}

export interface BrokenLink {
  from: string
  link: string
  reason: 'file' | 'heading' | 'definition'
}

const labelKey = (label: string) =>
  label.trim().replace(/\s+/g, ' ').toLowerCase()
const referenceUse = /(?<!\\)\[([^[\]]*)\]\[([^[\]]*)\]/dg
const referenceTarget = /^(?:<([^<>]+)>|([^\s<>]+))(?:\s+(.+))?$/
const referenceTitle =
  /^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))$/

async function localTarget(root: string, target: string) {
  if (target === '..' || target.startsWith(`..${sep}`) || isAbsolute(target))
    return false
  try {
    const file = await realpath(join(root, target))
    if (file !== root && !file.startsWith(root + sep)) return false
    const entry = await stat(file)
    return entry.isFile() || entry.isDirectory()
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' ||
        error.code === 'ENOTDIR' ||
        error.code === 'ELOOP')
    )
      return false
    throw error
  }
}

export async function brokenLinks(
  root: string,
  docs: Doc[],
): Promise<BrokenLink[]> {
  const directory = await realpath(root)
  const headings = new Map(
    docs.map(({ path, text }) => [
      path,
      new Set(outline(text).map((s) => s.fragment)),
    ]),
  )
  const broken: BrokenLink[] = []
  for (const doc of docs) {
    // Why: a reference can precede its definition, but only in the same page.
    const lines = [...inlineProse(doc.text)]
    const labels = new Set<string>()
    const destinations = new Map<number, string>()
    let nextDefinition = 0
    for (const [i, { index, body, startsBlock, masked }] of lines.entries()) {
      // Why: definitions can follow each other but cannot interrupt prose.
      if (!startsBlock && i !== nextDefinition) continue
      if (!masked.includes('[')) continue
      const definition = /^ {0,3}\[([^[\]^]+)\]:\s*(.*)$/.exec(body)
      if (!definition?.[1]) continue
      let value = definition[2]
      let location = index
      let following = i + 1
      if (!value) {
        const next = lines[following++]
        if (!next || next.startsBlock) continue
        value = next.body.trimStart()
        location = next.index
      }
      const target = referenceTarget.exec(value.trimEnd())
      const destination = target?.[1] ?? target?.[2]
      const title = target?.[3]
      if (!destination || (title && !referenceTitle.test(title))) continue
      labels.add(labelKey(definition[1]))
      destinations.set(location, destination)
      const next = lines[following]
      if (
        !title &&
        next &&
        !next.startsBlock &&
        referenceTitle.test(next.body.trim())
      )
        following++
      nextDefinition = following
    }
    for (const { index, line, masked } of lines) {
      const from = `${doc.path}:${index + 1}`
      for (const match of masked.matchAll(referenceUse)) {
        const [link, text, id] = match.indices ?? []
        if (!link || !text || !id) continue
        const label = line.slice(...id) || line.slice(...text)
        if (label && !labels.has(labelKey(label)))
          broken.push({ from, link: line.slice(...link), reason: 'definition' })
      }
      const links = inlineLinks(line)
      const destination = destinations.get(index)
      if (destination) links.push(destination)
      for (const link of links) {
        if (/^(https?:\/\/|mailto:)/i.test(link)) continue
        const hash = link.indexOf('#')
        const path = hash < 0 ? link : link.slice(0, hash)
        const fragment = hash < 0 ? '' : link.slice(hash + 1)
        const target = path ? join(dirname(doc.path), path) : doc.path
        const names = headings.get(target)
        if (names) {
          if (fragment && !names.has(`#${fragment}`))
            broken.push({ from, link, reason: 'heading' })
        } else if (!(await localTarget(directory, target))) {
          broken.push({ from, link, reason: 'file' })
        }
      }
    }
  }
  return broken
}

export interface CopiedLine {
  line: string
  in: string[]
}

export function copiedLines(docs: Doc[], minLength = 80): CopiedLine[] {
  const homes = new Map<string, Map<string, number>>()
  for (const { path, text } of docs) {
    for (const { index, line, masked } of inlineProse(text)) {
      if ([...line.trim()].length < minLength) continue
      // Why: spaces inside inline code can change the example.
      const key = line
        .replace(/[ \t]+/g, (spaces, at) => (masked[at] === '`' ? spaces : ' '))
        .trim()
      const paths = homes.get(key)
      if (!paths) homes.set(key, new Map([[path, index + 1]]))
      else if (!paths.has(path)) paths.set(path, index + 1)
    }
  }
  const copies: CopiedLine[] = []
  for (const [line, paths] of homes) {
    if (paths.size > 1)
      copies.push({ line, in: [...paths].map(([path, n]) => `${path}:${n}`) })
  }
  return copies
}
