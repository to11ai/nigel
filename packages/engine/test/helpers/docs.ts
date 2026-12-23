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

function* prose(text: string) {
  let fence: string | undefined
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined
    } else if (marker) fence = marker
    else yield { index, line }
  }
}

const linkTarget = /\]\([^)]*\)/g

function headingText(title: string) {
  // Why: only an equal-width backtick run closes code. An unmatched run
  // leaves the rest of the heading open to emphasis.
  const parts = title.match(/`+|_+|[^`_]+/g) ?? []
  const lastTick = new Map<string, number>()
  for (const [i, part] of parts.entries()) {
    if (part.startsWith('`')) lastTick.set(part, i)
  }

  const open: { index: number; remaining: number }[] = []
  let code = ''
  for (const [i, part] of parts.entries()) {
    if (code) {
      if (part === code) code = ''
    } else if (part.startsWith('`')) {
      if (lastTick.get(part) !== i) code = part
    } else if (part.startsWith('_')) {
      const before = parts[i - 1] ?? ' '
      const after = parts[i + 1] ?? ' '
      let remaining = part.length
      if (!/[\s\\]$/.test(before) && !/^[\p{L}\p{N}]/u.test(after)) {
        // Why: a single run can close both inner and outer emphasis.
        while (remaining) {
          const opener = open.at(-1)
          if (!opener) break
          const used = Math.min(remaining, opener.remaining)
          remaining -= used
          opener.remaining -= used
          parts[opener.index] = '_'.repeat(opener.remaining)
          if (!opener.remaining) open.pop()
        }
        parts[i] = '_'.repeat(remaining)
      }
      if (remaining && !/[\p{L}\p{N}\\]$/u.test(before) && !/^\s/.test(after)) {
        open.push({ index: i, remaining })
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
