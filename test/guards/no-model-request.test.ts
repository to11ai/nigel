import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))
const forbidden =
  /api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com|\/v1\/messages|\/v1\/responses|\/chat\/completions/i

// A folder that does not exist yet has no files.
async function filesUnder(folder: string): Promise<string[]> {
  const entries = await readdir(folder, {
    recursive: true,
    withFileTypes: true,
  }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
}

test('no code in src builds a request to a model', async () => {
  const found: string[] = []
  for (const file of await filesUnder(join(root, 'src'))) {
    const lines = (await readFile(file, 'utf8')).split('\n')
    for (const [index, line] of lines.entries()) {
      if (forbidden.test(line)) {
        found.push(`${relative(root, file)}:${index + 1}: ${line.trim()}`)
      }
    }
  }
  expect(found).toEqual([])
})
