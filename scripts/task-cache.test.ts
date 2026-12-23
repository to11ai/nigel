import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fakeTaskCache, restoreOrRun } from './fixtures/task-cache.ts'

const repository = 'acme/api'
const push = { event: 'push', repository, ref: 'refs/heads/main' } as const
const pull = {
  event: 'pull_request',
  repository,
  headRepository: repository,
  ref: 'refs/pull/7/merge',
  base: 'main',
} as const

test('main pushes, PRs to main and trusted maintainers share uploads with every reader', () => {
  const alice = Symbol('alice')
  const { workflow, maintainer, remote } = fakeTaskCache(repository, [alice])
  const writers = [workflow(push), workflow(pull), maintainer(alice)]
  const reader = workflow({ ...pull, base: 'release' })
  for (const [i, writer] of writers.entries()) {
    const value = `output ${i}`
    const id = remote.upload(writer, 'build', value)
    assert.throws(() => remote.upload(reader, 'build', 'replacement'), /denied/)
    for (const credential of [...writers, reader]) {
      assert.equal(remote.lookup(credential, 'build'), id)
      assert.equal(remote.download(credential, id), value)
    }
  }
})

test('invalid workflow and maintainer identities receive no credential', () => {
  const { workflow, maintainer } = fakeTaskCache(repository, [Symbol('alice')])
  assert.equal(maintainer(Symbol('alice')), undefined)
  assert.equal(workflow({ ...push, repository: 'other/api' }), undefined)
  assert.equal(workflow({ ...push, ref: 'refs/tags/main' }), undefined)
  assert.equal(workflow({ ...pull, ref: 'refs/heads/main' }), undefined)
  assert.equal(workflow({ ...pull, base: '' }), undefined)
})

test('neither a known blob ID nor self-asserted claims grant cache access', () => {
  const { workflow, remote } = fakeTaskCache(repository, [])
  const writer = workflow(push)
  const id = remote.upload(writer, 'build', 'original')
  const foreign = fakeTaskCache(repository, []).workflow(push)
  for (const credential of [
    undefined,
    foreign,
    { ...pull, permission: 'write' },
  ]) {
    assert.throws(() => remote.lookup(credential, 'build'), /denied/)
    assert.throws(() => remote.download(credential, id), /denied/)
    assert.throws(() => remote.upload(credential, 'build', 'forged'), /denied/)
  }
  assert.equal(remote.lookup(writer, 'build'), id)
  assert.equal(remote.download(writer, id), 'original')
})

test('a fork targeting main executes without a credential or any remote request', (t) => {
  const { workflow, remote } = fakeTaskCache(repository, [])
  const fork = workflow({ ...pull, headRepository: 'other/api' })
  assert.equal(fork, undefined)
  const requests = [
    t.mock.method(remote, 'lookup'),
    t.mock.method(remote, 'download'),
    t.mock.method(remote, 'upload'),
  ]
  assert.deepEqual(
    restoreOrRun(remote, fork, 'build', () => 'local'),
    { cache: 'disabled', value: 'local' },
  )
  for (const request of requests) assert.equal(request.mock.callCount(), 0)
})

test('a missing or unavailable artifact runs fresh without exposing cache diagnostics or hiding task failure', (t) => {
  const { workflow, remote } = fakeTaskCache(repository, [])
  const reader = workflow({ ...pull, base: 'release' })
  const key = 'private-key'
  const execute = t.mock.fn(() => 'fresh')
  const miss = { cache: 'miss', value: 'fresh' }
  assert.deepEqual(restoreOrRun(remote, reader, key, execute), miss)
  assert.equal(execute.mock.callCount(), 1)

  remote.upload(workflow(push), key, 'cached')
  assert.deepEqual(restoreOrRun(remote, reader, key, execute), {
    cache: 'hit',
    value: 'cached',
  })
  assert.equal(execute.mock.callCount(), 1)
  const evicted = { ...remote, download: () => undefined }
  assert.deepEqual(restoreOrRun(evicted, reader, key, execute), miss)
  assert.equal(execute.mock.callCount(), 2)

  const offline = {
    ...remote,
    download() {
      throw new Error('private endpoint and authentication details')
    },
  }
  assert.deepEqual(restoreOrRun(offline, reader, key, execute), {
    cache: 'unavailable',
    value: 'fresh',
  })
  assert.equal(execute.mock.callCount(), 3)
  assert.throws(
    () =>
      restoreOrRun(offline, reader, key, () => {
        throw new Error('task failed')
      }),
    /task failed/,
  )
})
