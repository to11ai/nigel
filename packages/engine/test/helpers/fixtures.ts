import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import type { DefinitionFiles } from '../../src/definition/parse.ts'

const fixtures = new URL('../fixtures/', import.meta.url).pathname

// Reads the fixture folder of that name into a map of files: the path of each
// file inside the folder, with `/` between its parts, and its text.
export async function fixture(name: string): Promise<Record<string, string>> {
  const folder = join(fixtures, name)
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  })
  const files: Record<string, string> = {}
  for (const entry of entries) {
    if (!entry.isFile()) continue
    const path = join(entry.parentPath, entry.name)
    files[relative(folder, path).split(sep).join('/')] = await readFile(
      path,
      'utf8',
    )
  }
  return files satisfies DefinitionFiles
}
