import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

// The root of the repository. Paths of manifests and workflows are relative
// to it.
export const repositoryRoot = join(import.meta.dirname, '../../../..')

// The root of the engine. Paths of source files are relative to it.
export const engineRoot = fileURLToPath(new URL('../..', import.meta.url))

export interface SourceFile {
  readonly path: string
  readonly text: string
}

// Every manifest of the workspace: the root one and each under packages/*.
// install-rules.test.ts keeps `packages` in pnpm-workspace.yaml at packages/*.
export function manifests(): SourceFile[] {
  return [
    'package.json',
    ...readdirSync(join(repositoryRoot, 'packages'))
      .map((name) => `packages/${name}/package.json`)
      .filter((file) => existsSync(join(repositoryRoot, file))),
  ].map((path) => ({
    path,
    text: readFileSync(join(repositoryRoot, path), 'utf8'),
  }))
}

// A folder that does not exist yet has no files.
export async function filesUnder(
  folders: ReadonlyArray<string>,
): Promise<SourceFile[]> {
  const files: SourceFile[] = []
  for (const folder of folders) {
    const entries = await readdir(join(engineRoot, folder), {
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
        path: relative(engineRoot, absolute),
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
  readonly typeOnly: boolean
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

function bindings(clause: string): Pick<Import, 'names' | 'typeOnly'> {
  const typeOnly = /^type\b/.test(clause)
  const braces = clause.replace(/^type\b\s*/, '').match(/^\{([^}]*)\}$/)
  if (braces?.[1] === undefined) return { names: undefined, typeOnly }
  const members = braces[1]
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '')
  return {
    typeOnly:
      typeOnly ||
      (members.length > 0 && members.every((name) => /^type\s+/.test(name))),
    names: members.map(
      (name) => name.replace(/^type\s+/, '').split(/\s+as\s+/)[0] ?? name,
    ),
  }
}

// Each import of a text, with the line that names the specifier.
export function importsOf(text: string): Import[] {
  const found = new Map<number, Import>()
  for (const form of importForms) {
    for (const match of text.matchAll(form)) {
      const start = match.indices?.groups?.specifier?.[0]
      const specifier = match.groups?.specifier
      if (start === undefined || specifier === undefined) continue
      const clause = match.groups?.clause?.trim() ?? ''
      found.set(start, {
        line: text.slice(0, start).split('\n').length,
        specifier,
        ...bindings(clause),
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
