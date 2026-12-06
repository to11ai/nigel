import { expect, test } from 'vitest'
import { filesUnder, linesOf } from './source.ts'

const rule = 'the core mentions git, GitHub, repositories or pull requests'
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

test('the core does not mention git, GitHub, repositories or pull requests', async () => {
  const found: string[] = []
  for (const file of await filesUnder(core)) {
    for (const { line, text } of linesOf(file)) {
      if (mentions(text)) found.push(`${file.path}:${line}: ${rule}: ${text}`)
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
