import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))
const core = ['src/definition', 'src/store', 'src/engine', 'src/runs']
const forbidden =
  /\b(git|github|repos?|repositor(y|ies)|pull ?requests?|prs?)\b/i

// Why the line is split into words first: a name such as `prUrl` or
// `repository_id` has no word boundary where the pattern needs one.
function mentions(line: string): boolean {
  const words = line
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
  return forbidden.test(words)
}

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
        if (mentions(line)) {
          found.push(`${relative(root, file)}:${index + 1}: ${line.trim()}`)
        }
      }
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its pattern, so the pattern has tests too.
test('the guard refuses each form of a forbidden name', () => {
  const names = [
    'git',
    'Git',
    'gitUrl',
    'git_url',
    'GitHub',
    'github',
    'githubToken',
    'GITHUB_TOKEN',
    'repo',
    'repos',
    'repoPath',
    'REPO_ROOT',
    'repository',
    'repositories',
    'repository_id',
    'repositoryId',
    'pull request',
    'pull requests',
    'pullRequest',
    'PullRequests',
    'pull_request',
    'pull-request',
    'pullrequest',
    'pr',
    'PR',
    'prs',
    'PRs',
    'prUrl',
    'pr_url',
    'PR_NUMBER',
    'openPr',
  ]
  const missed = names.filter((name) => !mentions(`const value = ${name}`))
  expect(missed).toEqual([])
})

test('the guard allows a word that only contains a forbidden one', () => {
  const names = [
    'digit',
    'digits',
    'legitimate',
    'agitate',
    'report',
    'reporter',
    'reportUrl',
    'repeat',
    'repose',
    'reposition',
    'prefix',
    'prepare',
    'process',
    'priority',
    'express',
    'sprint',
    'uprs',
    'pullResult',
    'requestId',
    'gitignore',
  ]
  const refused = names.filter((name) => mentions(`const value = ${name}`))
  expect(refused).toEqual([])
})
