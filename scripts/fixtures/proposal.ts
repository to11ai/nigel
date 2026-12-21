export const url = 'https://github.com/acme/api/pull/7'
export const revision = {
  url,
  updatedAt: '2026-12-13T00:00:00Z',
  branch: 'main',
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  merge: 'c'.repeat(40),
  tree: 'd'.repeat(40),
}

export const evidence = {
  revision,
  dependencies: 'passed',
  checks: 'passed',
  confirmations: 'passed',
  reviews: 'passed',
} as const
export function connection(...nodes: unknown[]) {
  return { nodes, totalCount: nodes.length }
}
export const attempt = {
  id: 'new',
  name: 'check',
  conclusion: 'SUCCESS',
  url: `${url}/checks/2`,
}
export const check = {
  id: attempt.id,
  checkSuite: { checkRuns: connection(attempt) },
  name: 'check',
  isRequired: true,
  status: 'COMPLETED',
  conclusion: 'SUCCESS',
}
export const merge = {
  oid: revision.merge,
  tree: { oid: revision.tree },
  parents: connection({ oid: revision.base }, { oid: revision.head }),
}
export const issue = {
  url: 'https://github.com/acme/api/issues/2',
  parent: null,
  blockedBy: connection(),
}
export function page(
  overrides: Record<string, unknown> = {},
  contexts = connection(check),
) {
  return {
    data: {
      repository: {
        nameWithOwner: 'acme/api',
        defaultBranchRef: { name: 'main' },
        viewerPermission: 'ADMIN',
        pullRequest: {
          url,
          number: 7,
          updatedAt: revision.updatedAt,
          headRef: {
            target: {
              oid: revision.head,
              checkSuites: connection(check.checkSuite),
              statusCheckRollup: { contexts },
            },
          },
          baseRef: { target: { oid: revision.base } },
          state: 'OPEN',
          isDraft: false,
          labels: connection(),
          mergeStateStatus: 'CLEAN',
          baseRefName: 'main',
          baseRefOid: revision.base,
          headRefOid: revision.head,
          potentialMergeCommit: merge,
          closingIssuesReferences: connection(issue),
          reviewDecision: null,
          dismissals: { filteredCount: 0, nodes: [] },
          reviews: connection(),
          reviewThreads: connection(),
          reviewRequests: connection(),
          ...overrides,
        },
      },
    },
  }
}
export const approved = {
  url: `${url}#pullrequestreview-1`,
  author: { __typename: 'User', id: 'alice' },
  state: 'APPROVED',
  submittedAt: revision.updatedAt,
  commit: { oid: revision.head },
}

export function proposal(overrides = {}, contexts = connection(check)) {
  const snapshot = page(
    {
      headRepository: { nameWithOwner: 'acme/api' },
      reviews: connection(approved),
      ...overrides,
    },
    contexts,
  )
  snapshot.data.repository.viewerPermission = 'READ'
  return snapshot
}
