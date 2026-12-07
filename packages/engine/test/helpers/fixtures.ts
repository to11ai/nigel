import { readdir, readFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DefinitionFiles } from '../../src/definition/parse.ts'

// The folder that holds the fixtures.
export const fixtures = fileURLToPath(new URL('../fixtures/', import.meta.url))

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
