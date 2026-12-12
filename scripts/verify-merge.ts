import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

try {
  const { repository, number, head, target, landed, tree } = JSON.parse(
    readFileSync(0, 'utf8'),
  )
  if (
    typeof repository !== 'string' ||
    !/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repository) ||
    !Number.isSafeInteger(number) ||
    number < 1 ||
    typeof target !== 'string' ||
    !target.trim() ||
    ![head, landed, tree].every(
      (id) => typeof id === 'string' && /^[0-9a-f]{40}$/.test(id),
    )
  )
    throw Error(
      'Expected repository, pull request number, target and full head, landed and tree IDs',
    )

  const pull = JSON.parse(
    execFileSync('gh', ['api', `repos/${repository}/pulls/${number}`], {
      encoding: 'utf8',
    }),
  )
  if (
    pull.merged !== true ||
    pull.state !== 'closed' ||
    pull.number !== number ||
    pull.base?.repo?.full_name?.toLowerCase() !== repository.toLowerCase() ||
    pull.head?.sha !== head ||
    pull.base?.ref !== target ||
    pull.merge_commit_sha !== landed
  )
    throw Error(
      'GitHub merge disagrees with the recorded pull request, head, target or landed revision',
    )

  const actual = execFileSync(
    'git',
    [
      '--no-replace-objects',
      'cat-file',
      '--batch-check=%(objectname) %(objecttype)',
    ],
    {
      input: `${landed}\n${landed}^{tree}\n`,
      encoding: 'utf8',
      env: { ...process.env, GIT_NO_LAZY_FETCH: '1' },
    },
  ).trim()
  if (actual !== `${landed} commit\n${tree} tree`)
    throw Error(
      'Missing landed commit or tree, or tree differs from the checked integration tree',
    )
  console.log(
    JSON.stringify({
      verified: true,
      repository,
      number,
      head,
      target,
      landed,
      tree,
    }),
  )
} catch (error) {
  const reason = error instanceof Error ? error.message : String(error)
  console.log(JSON.stringify({ verified: false, reason }))
  process.exitCode = 1
}
