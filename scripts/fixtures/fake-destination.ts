import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type Evidence, revisionFields } from '../merge-decision.ts'
import { approved, connection, evidence, proposal } from './proposal.ts'

const scripts = resolve(import.meta.dirname, '..')

export function fakeDestination() {
  const cwd = mkdtempSync(join(tmpdir(), 'fake-destination-'))
  const env = {
    PATH: `${cwd}:${process.env.PATH}`,
    HOME: cwd,
    GIT_CONFIG_NOSYSTEM: '1',
  }
  function git(...args: string[]) {
    return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim()
  }
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Alice')
  git('config', 'user.email', 'alice@example.org')
  function commit(text: string) {
    writeFileSync(join(cwd, 'README.md'), text)
    git('add', 'README.md')
    git('commit', '-qm', text)
    return git('rev-parse', 'HEAD')
  }
  const base = commit('Use aproval in the example.')
  git('switch', '-qc', 'topic')
  commit('Use approval.')
  const head = commit('Use approval in the example.')
  const tree = git('merge-tree', '--write-tree', base, head)
  const merge = git(
    'commit-tree',
    tree,
    '-p',
    base,
    '-p',
    head,
    '-m',
    'Integration',
  )
  const revision = Object.freeze({
    ...evidence.revision,
    base,
    head,
    tree,
    merge,
  })
  const tip = () => git('rev-parse', 'main')
  const page = proposal()
  const pr = page.data.repository.pullRequest
  pr.baseRefOid = pr.baseRef.target.oid = base
  pr.headRefOid = pr.headRef.target.oid = head
  pr.reviews = connection({ ...approved, commit: { oid: head } })
  pr.potentialMergeCommit = {
    oid: merge,
    tree: { oid: tree },
    parents: connection({ oid: base }, { oid: head }),
  }
  const results: Evidence = { ...evidence, revision: { ...revision } }
  function observe() {
    return JSON.parse(
      execFileSync(process.execPath, [join(scripts, 'observe-merge.ts'), '7'], {
        input: JSON.stringify({ page, evidence: results }),
        encoding: 'utf8',
        env: { PATH: '' },
      }),
    ).status
  }

  const repository = 'acme/api'
  const pull = {
    number: 7,
    merged: false,
    state: 'open',
    merge_commit_sha: '',
    head: { sha: head },
    base: { ref: 'main', repo: { full_name: repository } },
  }
  writeFileSync(
    join(cwd, 'gh'),
    `#!/bin/sh
[ "$*" = 'api repos/acme/api/pulls/7' ] || exit 1
printf '%s\\n' "$PULL"
`,
    { mode: 0o755 },
  )
  let writes = 0
  function reconcile() {
    const report = {
      number: 7,
      target: 'main',
      head,
      landed: pull.merge_commit_sha,
    }
    const result = spawnSync(
      process.execPath,
      [join(scripts, 'verify-merge.ts')],
      {
        cwd,
        encoding: 'utf8',
        env: { ...env, PULL: JSON.stringify(pull) },
        input: JSON.stringify({ repository, ...report, tree }),
      },
    )
    if (result.status !== 0 && result.status !== 1) throw Error(result.stderr)
    return {
      report,
      verification: {
        exit_code: result.status,
        result: JSON.parse(result.stdout),
      },
    }
  }
  return {
    revision,
    tip,
    observe,
    reconcile,
    writes: () => writes,
    pr,
    results,
    pull,
    guarded: true,
    advanceBase() {
      git(
        'update-ref',
        'refs/heads/main',
        git('commit-tree', tree, '-p', base, '-m', 'Other change'),
        base,
      )
    },
    close: () => rmSync(cwd, { recursive: true, force: true }),
    merge(response?: 'interrupt') {
      if (pull.merged) return reconcile()
      // Why: only this synchronous fake owns the PR state. Git guards both refs at the write.
      if (
        !this.guarded ||
        observe() !== 'would-merge' ||
        revisionFields.some((key) => revision[key] !== results.revision[key])
      )
        return 'refused'
      const landed = git('commit-tree', tree, '-p', base, '-m', 'Squash')
      const update = spawnSync('git', ['update-ref', '--stdin'], {
        cwd,
        env,
        input: `verify refs/heads/topic ${head}\nupdate refs/heads/main ${landed} ${base}\n`,
      })
      if (update.status !== 0) return 'refused'
      writes++
      Object.assign(pull, {
        merged: true,
        state: 'closed',
        merge_commit_sha: landed,
      })
      return response === 'interrupt' ? 'interrupted' : reconcile()
    },
  }
}
