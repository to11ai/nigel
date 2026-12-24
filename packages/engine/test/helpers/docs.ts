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

function* prose(text: string) {
  let fence: { marker: string; depth: number; indent: number } | undefined
  let listIndent = 0
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    // Why: extra quote marks inside a fence belong to the example.
    let depth = 0
    let body = line
    while (!fence || depth < fence.depth) {
      const quote = /^ {0,3}> ?/.exec(body)
      if (!quote) break
      depth++
      body = body.slice(quote[0].length)
    }
    const spaces = body.length - body.trimStart().length
    if (fence) {
      // Why: leaving a quote or list ends its example even without a closer.
      if (depth < fence.depth || (body.trim() && spaces < fence.indent)) {
        fence = undefined
      } else {
        const close = body.trim()
        if (
          spaces <= fence.indent + 3 &&
          close.startsWith(fence.marker) &&
          /^(?:`+|~+)$/.test(close)
        )
          fence = undefined
        continue
      }
    }
    const item = /^ *(?:[-+*]|\d{1,9}[.)]) +/.exec(body)?.[0]
    if (item) listIndent = item.length
    else if (body.trim() && spaces < listIndent) listIndent = 0
    const marker = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(
      body.slice(listIndent),
    )?.[1]
    if (marker) fence = { marker, depth, indent: listIndent }
    else yield { index, line }
  }
}

export const workMarkers = [/\b(?:TODO|FIXME|HACK|XXX)\b/g, /@todo\b/gi]

const inlineCode = /(?<![`\\])(`+)(?!`).*?(?<!`)\1(?!`)/g

export function staleMarkers(docs: Doc[]) {
  const stale: { path: string; line: number; marker: string }[] = []
  for (const { path, text } of docs) {
    for (const { index, line } of prose(text)) {
      // Why: the writing rules quote forbidden markers in inline code.
      const words = line.replace(inlineCode, ' ')
      for (const pattern of workMarkers) {
        const marker = words.match(pattern)?.[0]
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
    const lines = [...prose(doc.text)]
    const labels = new Set<string>()
    const destinations = new Map<number, string>()
    for (const [i, { index, line }] of lines.entries()) {
      const definition = /^ {0,3}\[([^[\]^]+)\]:\s*(.*)$/.exec(line)
      if (!definition?.[1]) continue
      let value = definition[2]
      let location = index
      if (!value) {
        const next = lines[i + 1]
        if (next?.index !== index + 1) continue
        value = next.line.trimStart()
        location = next.index
      }
      const target = /^(?:<([^>]+)>|(\S+))/.exec(value)
      const destination = target?.[1] ?? target?.[2]
      if (destination) {
        labels.add(labelKey(definition[1]))
        destinations.set(location, destination)
      }
    }
    for (const { index, line } of lines) {
      const from = `${doc.path}:${index + 1}`
      // Why: brackets inside code are literal, but code can be part of a label.
      const masked = line.replace(inlineCode, (span) => ' '.repeat(span.length))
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
    for (const { index, line } of prose(text)) {
      const trimmed = line.trim()
      if ([...trimmed].length < minLength) continue
      // Why: spaces inside inline code can change the example.
      const key = trimmed.includes('`')
        ? trimmed
        : trimmed.replace(/[ \t]+/g, ' ')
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
