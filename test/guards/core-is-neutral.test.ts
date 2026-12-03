import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))
const core = ['src/definition', 'src/store', 'src/engine', 'src/runs']
const forbidden = /\b(git|github|repositor(y|ies)|pull request|pr_url)\b/i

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

test('the core does not mention git, GitHub, repositories or pull requests', async () => {
  const found: string[] = []
  for (const folder of core) {
    for (const file of await filesUnder(join(root, folder))) {
      const lines = (await readFile(file, 'utf8')).split('\n')
      for (const [index, line] of lines.entries()) {
        if (forbidden.test(line)) {
          found.push(`${relative(root, file)}:${index + 1}: ${line.trim()}`)
        }
      }
    }
  }
  expect(found).toEqual([])
})
