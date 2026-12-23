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
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && line.trim() === marker) fence = undefined
    } else if (marker) fence = marker
    else yield line
  }
}

const linkTarget = /\]\([^)]*\)/g

function anchors(text: string) {
  const used = new Set<string>()
  for (const line of prose(text)) {
    const title = /^ {0,3}#{1,6}\s+(.+)/.exec(line)?.[1]
    if (!title) continue
    const base = title
      .replace(/\s+#+\s*$/, '')
      .replace(linkTarget, ']')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}_ -]/gu, '')
      .replaceAll(' ', '-')
    let anchor = base
    for (let n = 1; used.has(anchor); n++) anchor = `${base}-${n}`
    used.add(anchor)
  }
  return used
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
  const headings = new Map(docs.map((doc) => [doc.path, anchors(doc.text)]))
  const broken: BrokenLink[] = []
  for (const { path: from, text } of docs) {
    for (const line of prose(text)) {
      for (const [match] of line.matchAll(linkTarget)) {
        const link = match.slice(2, -1)
        if (/^(https?:\/\/|mailto:)/i.test(link)) continue
        const hash = link.indexOf('#')
        const path = hash < 0 ? link : link.slice(0, hash)
        const fragment = hash < 0 ? '' : link.slice(hash + 1)
        const target = path ? join(dirname(from), path) : from
        const names = headings.get(target)
        if (names) {
          if (fragment && !names.has(fragment))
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
    for (const raw of prose(text)) {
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
