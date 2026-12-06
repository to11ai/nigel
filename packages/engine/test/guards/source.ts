import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// The root of the engine. Paths of source files are relative to it.
export const root = fileURLToPath(new URL('../..', import.meta.url))

export interface SourceFile {
  readonly path: string
  readonly text: string
}

// A folder that does not exist yet has no files.
export async function filesUnder(
  folders: ReadonlyArray<string>,
): Promise<SourceFile[]> {
  const files: SourceFile[] = []
  for (const folder of folders) {
    const entries = await readdir(join(root, folder), {
      recursive: true,
      withFileTypes: true,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return []
      throw error
    })
    for (const entry of entries) {
      if (!entry.isFile()) continue
      const absolute = join(entry.parentPath, entry.name)
      files.push({
        path: relative(root, absolute),
        text: await readFile(absolute, 'utf8'),
      })
    }
  }
  return files.sort((a, b) => a.path.localeCompare(b.path))
}

export function isCode(path: string): boolean {
  return /\.[cm]?[jt]sx?$/.test(path)
}

export interface Import {
  readonly line: number
  readonly specifier: string
  // The names that `import { … }` or `export { … }` takes. Undefined when the
  // import takes the whole module.
  readonly names: ReadonlyArray<string> | undefined
}

const importForms = [
  // import … from 'x' and export … from 'x', also over several lines
  /^[ \t]*(?:import|export)\b(?<clause>[^'"`;=()]*?)\bfrom\s*['"](?<specifier>[^'"]+)['"]/dgm,
  // import 'x'
  /^[ \t]*import\s*['"](?<specifier>[^'"]+)['"]/dgm,
  // import('x') and require('x')
  /\b(?:import|require)\s*\(\s*['"`](?<specifier>[^'"`]+)['"`]/dg,
]

function namesOf(clause: string | undefined): string[] | undefined {
  const braces = clause
    ?.trim()
    .replace(/^type\s+/, '')
    .match(/^\{([^}]*)\}$/)
  if (braces?.[1] === undefined) return undefined
  return braces[1]
    .split(',')
    .map((name) => name.trim().replace(/^type\s+/, ''))
    .filter((name) => name !== '')
    .map((name) => name.split(/\s+as\s+/)[0] ?? name)
}

// Each import of a text, with the line that names the specifier.
export function importsOf(text: string): Import[] {
  const found = new Map<number, Import>()
  for (const form of importForms) {
    for (const match of text.matchAll(form)) {
      const start = match.indices?.groups?.specifier?.[0]
      const specifier = match.groups?.specifier
      if (start === undefined || specifier === undefined) continue
      found.set(start, {
        line: text.slice(0, start).split('\n').length,
        specifier,
        names: namesOf(match.groups?.clause),
      })
    }
  }
  return [...found].sort(([a], [b]) => a - b).map(([, found]) => found)
}

export function linesOf(
  file: SourceFile,
): Array<{ line: number; text: string }> {
  return file.text
    .split('\n')
    .map((text, index) => ({ line: index + 1, text: text.trim() }))
}
