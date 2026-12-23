type Workflow =
  | { event: 'push'; repository: string; ref: string }
  | {
      event: 'pull_request'
      repository: string
      ref: string
      headRepository: string
      base: string
    }

export function fakeTaskCache(
  repository: string,
  maintainers: readonly symbol[],
) {
  const permissions = new Map<unknown, 'read' | 'write'>()
  const index = new Map<string, number>()
  const artifacts = new Map<number, string>()

  function issue(permission: 'read' | 'write') {
    const credential = Symbol()
    permissions.set(credential, permission)
    return credential
  }

  function authorize(credential: unknown, operation: 'read' | 'write') {
    const permission = permissions.get(credential)
    if (!permission || (operation === 'write' && permission !== 'write'))
      throw new Error('cache access denied')
  }

  return {
    // Only the trusted driver sees these issuers. Requests to the cache
    // carry an opaque handle, never the claims that determined its rights.
    workflow(run: Workflow) {
      if (run.repository !== repository) return
      if (run.event === 'push') {
        if (run.ref === 'refs/heads/main') return issue('write')
        return
      }
      if (
        run.event !== 'pull_request' ||
        run.headRepository !== repository ||
        !/^refs\/pull\/[1-9]\d*\/merge$/.test(run.ref) ||
        !run.base.trim()
      )
        return
      return issue(run.base === 'main' ? 'write' : 'read')
    },
    maintainer(identity: symbol) {
      if (maintainers.includes(identity)) return issue('write')
    },
    remote: {
      lookup(credential: unknown, key: string) {
        authorize(credential, 'read')
        return index.get(key)
      },
      download(credential: unknown, id: number) {
        authorize(credential, 'read')
        return artifacts.get(id)
      },
      upload(credential: unknown, key: string, value: string) {
        authorize(credential, 'write')
        const id = artifacts.size + 1
        artifacts.set(id, value)
        index.set(key, id)
        return id
      },
    },
  }
}

export function restore(
  remote: ReturnType<typeof fakeTaskCache>['remote'],
  credential: symbol | undefined,
  key: string,
) {
  if (!credential) return { cache: 'disabled' } as const
  try {
    const id = remote.lookup(credential, key)
    if (id !== undefined) {
      const value = remote.download(credential, id)
      if (value !== undefined) return { cache: 'hit', id, value } as const
    }
  } catch {
    return { cache: 'unavailable' } as const
  }
  return { cache: 'miss' } as const
}

export function restoreOrRun(
  remote: ReturnType<typeof fakeTaskCache>['remote'],
  credential: symbol | undefined,
  key: string,
  execute: () => string,
) {
  const entry = restore(remote, credential, key)
  return {
    cache: entry.cache,
    value: entry.cache === 'hit' ? entry.value : execute(),
  }
}
