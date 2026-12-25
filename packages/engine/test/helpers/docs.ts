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
        ['README.md', 'AGENTS.md', 'SECURITY.md'].includes(entry.name),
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
      if (entry.isFile() && entry.name.endsWith('.md')) {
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

export function* prose(text: string) {
  let fence: string | undefined
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined
    } else if (marker) fence = marker
    else yield { index, line }
  }
}

export function referenceDrift(inventory: string[], entries: string[]) {
  const expected = new Set(inventory)
  const documented = new Set<string>()
  const repeated: string[] = []
  for (const entry of entries) {
    if (documented.has(entry)) repeated.push(entry)
    documented.add(entry)
  }
  return {
    missing: inventory.filter((item) => !documented.has(item)),
    stale: entries.filter((entry) => !expected.has(entry)),
    repeated,
  }
}

const linkTarget = /\]\([^)]*\)/g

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
    for (const [match] of line.matchAll(linkTarget))
      links.push(match.slice(2, -1))
  }
  if (sections[0]?.index !== 0)
    sections.unshift({ index: 0, fragment: '', links: preamble })
  return sections
}

export interface BrokenLink {
  from: string
  link: string
  reason: 'file' | 'heading'
}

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
  const outlines = docs.map(({ path, text }) => ({
    path,
    sections: outline(text),
  }))
  const headings = new Map(
    outlines.map(({ path, sections }) => [
      path,
      new Set(sections.map((s) => s.fragment)),
    ]),
  )
  const broken: BrokenLink[] = []
  for (const { path: from, sections } of outlines) {
    for (const { links } of sections) {
      for (const link of links) {
        if (/^(https?:\/\/|mailto:)/i.test(link)) continue
        const hash = link.indexOf('#')
        const path = hash < 0 ? link : link.slice(0, hash)
        const fragment = hash < 0 ? '' : link.slice(hash + 1)
        const target = path ? join(dirname(from), path) : from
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
  const homes = new Map<string, Set<string>>()
  for (const { path, text } of docs) {
    for (const { line: raw } of prose(text)) {
      const line = raw.trim()
      if ([...line].length < minLength) continue
      const paths = homes.get(line)
      if (paths) paths.add(path)
      else homes.set(line, new Set([path]))
    }
  }
  const copies: CopiedLine[] = []
  for (const [line, paths] of homes) {
    if (paths.size > 1) copies.push({ line, in: [...paths] })
  }
  return copies
}
