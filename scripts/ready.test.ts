import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const repository = { nameWithOwner: 'acme/api' }
const external = { nameWithOwner: 'acme/web' }

function connection<T>(...nodes: T[]) {
  return { nodes, totalCount: nodes.length }
}

function ticket(number: number) {
  return {
    number,
    title: `Ticket ${number}`,
    body: '',
    parent: null,
    subIssues: { totalCount: 0 },
    assignees: { totalCount: 0 },
    labels: connection({ name: 'ready-for-agent' }),
    blockedBy: connection(),
    closedByPullRequestsReferences: connection(),
  }
}

function page(
  nodes: unknown[],
  totalCount = nodes.length,
  next: string | null = null,
) {
  return {
    data: {
      repository: {
        ...repository,
        defaultBranchRef: { name: 'main' },
        pullRequests: connection<unknown>(),
        issues: {
          nodes,
          totalCount,
          pageInfo: { hasNextPage: next !== null, endCursor: next },
        },
      },
    },
  }
}

test('attention separates completed children from the parent decision and flags conflicting blockers even on claims', () => {
  const title = 'Ticket \u202e4\u2069\u0085\u2028\u2029'
  const child = {
    url: 'https://github.com/acme/api/issues/2',
    state: 'CLOSED',
    stateReason: 'COMPLETED',
  }
  const pages = [
    page([
      { ...ticket(1), subIssues: connection(child) },
      {
        ...ticket(3),
        body: 'Blocked by: #4',
        blockedBy: connection(blocker(5)),
        assignees: { totalCount: 1 },
      },
      { ...ticket(4), title },
      ticket(5),
      { ...ticket(6), subIssues: { totalCount: 1, nodes: [] } },
      { ...ticket(7), body: 'Decision: choose a base' },
    ]),
  ]
  const refresh = () =>
    spawnSync(
      process.execPath,
      ['scripts/attention.ts', '--replay', '--json'],
      {
        encoding: 'utf8',
        input: JSON.stringify({ pages, pulls: {} }),
        env: {},
      },
    )
  const result = refresh()
  assert.equal(result.status, 0, result.stderr)
  assert.equal(refresh().stdout, result.stdout)
  assert.doesNotMatch(result.stdout, /[\u202e\u2069\u0085\u2028\u2029]/u)
  const queue = JSON.parse(result.stdout)
  assert.ok(queue.ready[0].reason.startsWith(title))
  assert.deepEqual(
    queue.completed.map((r: { url: string }) => r.url),
    [child.url],
  )
  assert.match(
    queue.human.find((r: { url: string }) => r.url.endsWith('/1')).reason,
    /all children completed/i,
  )
  assert.match(
    queue.human.find((r: { url: string }) => r.url.endsWith('/3')).reason,
    /#4.*#5/,
  )
  assert.match(JSON.stringify(queue.human), /outstanding decision/)
  assert.match(JSON.stringify(queue.work), /assigned/)
  assert.match(JSON.stringify(queue.unknown), /issues\/6/)
})

test('attention distinguishes explicit no blockers from missing or matching prose on assigned tickets', () => {
  const templates = [
    '## Blocked by\n\n- None (can start immediately)',
    '## Blocked by\n\n- None',
  ]
  const pages = [
    page([
      ticket(1),
      ...[
        'Blocked by: None',
        '## Blocked by\n\nNone.',
        ...templates,
        '## Blocked by\n\nNone of these are optional.',
        '',
        'Blocked by: #1',
      ].map((body, i) => ({
        ...ticket(i + 2),
        body,
        assignees: { totalCount: 1 },
        blockedBy: connection(blocker(1)),
      })),
      ...templates.map((body, i) => ({
        ...ticket(9 + i),
        body,
        assignees: { totalCount: 1 },
      })),
    ]),
  ]
  const result = spawnSync(
    process.execPath,
    ['scripts/attention.ts', '--replay', '--json'],
    { encoding: 'utf8', input: JSON.stringify({ pages, pulls: {} }) },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(
    JSON.parse(result.stdout).human,
    [2, 3, 4, 5].map((n) => ({
      url: `https://github.com/acme/api/issues/${n}`,
      reason: 'Blocker conflict: prose none; GitHub #1',
    })),
  )
})

test('attention counts a recent completion once and rejects contradictory or abandoned children', () => {
  const closed = (n: number, stateReason = 'COMPLETED') => ({
    url: `https://github.com/acme/api/issues/${n}`,
    state: 'CLOSED',
    stateReason,
  })
  const first = page([
    { ...ticket(1), subIssues: connection(closed(2)) },
    ticket(2),
    {
      ...ticket(3),
      subIssues: connection(closed(4), closed(5, 'NOT_PLANNED')),
    },
    { ...ticket(8), subIssues: connection(closed(7)) },
  ])
  const repo = first.data.repository
  const pages = [
    {
      data: {
        repository: {
          ...repo,
          recent: connection(closed(4), closed(6), closed(7, 'NOT_PLANNED')),
        },
      },
    },
  ]
  const result = spawnSync(
    process.execPath,
    ['scripts/attention.ts', '--replay'],
    { encoding: 'utf8', input: JSON.stringify({ pages, pulls: {} }) },
  )
  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /All children completed/)
  assert.match(result.stdout, /unknown: .*issues\/1/)
  assert.deepEqual(
    result.stdout
      .split('\n')
      .filter((line) => line.startsWith('completed:'))
      .map((line) => line.split('/').at(-1)),
    ['4', '6'],
  )
})

function run(pages: unknown[], ...args: string[]) {
  return spawnSync(
    process.execPath,
    ['scripts/ready.ts', '--replay', ...args],
    { encoding: 'utf8', input: JSON.stringify(pages) },
  )
}

test('native dependencies and membership across pages: parent, available child and blocked successor', () => {
  const pages = [
    page([{ ...ticket(390), subIssues: { totalCount: 50 } }], 3, 'more'),
    page(
      [
        { ...ticket(401), parent: { number: 390, repository } },
        {
          ...ticket(402),
          parent: { number: 390, repository },
          blockedBy: connection(blocker(401)),
        },
      ],
      3,
    ),
  ]
  const result = run(pages, '--json')
  assert.equal(result.status, 0, result.stderr)
  const rows = JSON.parse(result.stdout)
  assert.deepEqual(
    rows.map((r: { status: string }) => r.status),
    ['blocked', 'ready', 'blocked'],
  )
  assert.match(rows[0].reason, /parent/)
  assert.match(rows[2].reason, /#401/)
  assert.match(run(pages).stdout, /#401 .*ready.*main/)
})

function blocker(number: number, state = 'OPEN') {
  return { number, state, repository }
}

function afterMerge() {
  const child = {
    ...blocker(2, 'CLOSED'),
    url: 'https://github.com/acme/api/issues/2',
    stateReason: 'COMPLETED',
    assignees: { totalCount: 1 },
    closedByPullRequestsReferences: connection(
      { url: 'https://github.com/acme/api/pull/10', state: 'MERGED' },
      { url: 'https://github.com/acme/web/pull/12', state: 'OPEN' },
    ),
  }
  const first = page([
    { ...ticket(1), subIssues: connection(child) },
    { ...ticket(3), blockedBy: connection(child) },
    { ...ticket(4), blockedBy: connection(child, blocker(5)) },
    ticket(5),
    ticket(6),
  ])
  Object.assign(first.data.repository, { recent: connection(child) })
  const pullRequest = {
    number: 10,
    state: 'MERGED',
    body: 'Also see #5',
    baseRefName: 'main',
    headRefName: 'topic',
    headRefOid: 'a'.repeat(40),
    isCrossRepository: false,
    headRef: { target: { oid: 'a'.repeat(40) } },
    closingIssuesReferences: connection(child),
  }
  return {
    pages: [first],
    pulls: {},
    merged: { data: { repository: { ...repository, pullRequest } } },
  }
}

function reconcile(input: ReturnType<typeof afterMerge>) {
  return spawnSync(
    process.execPath,
    ['scripts/attention.ts', '--merged', '10', '--replay', '--json'],
    {
      encoding: 'utf8',
      input: JSON.stringify(input),
      env: {},
    },
  )
}

test('manual, repeated and delayed refresh use current closing links and readiness', () => {
  const snapshot = afterMerge()
  const manual = reconcile(snapshot)
  assert.equal(manual.status, 0, manual.stdout)
  assert.equal(reconcile(snapshot).stdout, manual.stdout)
  const queue = JSON.parse(manual.stdout)
  assert.equal(queue.completed.length, 1)
  assert.match(queue.completed[0].reason, /#10/)
  assert.match(JSON.stringify(queue.human), /All children completed/)
  assert.deepEqual(
    queue.available.map((a: { url: string }) => a.url),
    ['https://github.com/acme/api/issues/3'],
  )
  assert.match(queue.stale[0].url, /issues\/2$/)
  assert.equal(queue.stale[0].reason, 'Current assignees on completed #2: 1')
  assert.deepEqual(queue.stale.slice(1), [
    {
      url: 'https://github.com/acme/web/pull/12',
      reason: 'Open claim on completed #2',
    },
  ])
  assert.match(queue.cleanup[0].reason, /topic/)
  snapshot.pages[0]?.data.repository.issues.nodes.splice(1, 1, {
    ...ticket(3),
    assignees: { totalCount: 1 },
  })
  const delayed = reconcile(snapshot)
  assert.deepEqual(JSON.parse(delayed.stdout).available, [])
  assert.equal(reconcile(snapshot).stdout, delayed.stdout)
})

test('cleanup accepts a full SHA-256 head but not an abbreviation', () => {
  const snapshot = afterMerge()
  const pr = snapshot.merged.data.repository.pullRequest
  for (const length of [63, 64]) {
    pr.headRefOid = 'b'.repeat(length)
    pr.headRef.target.oid = pr.headRefOid
    const result = reconcile(snapshot)
    assert.equal(result.status, 0, result.stdout)
    const queue = JSON.parse(result.stdout)
    if (length === 64) assert.equal(queue.cleanup[0]?.head, pr.headRefOid)
    else assert.deepEqual(queue.cleanup, [])
  }
})

test('preserve changed tips, open heads, dependent bases and declared stacks', () => {
  for (const kind of ['tip', 'head', 'base', 'marker', 'fork', 'default']) {
    const snapshot = afterMerge()
    const pr = snapshot.merged.data.repository.pullRequest
    const repo = snapshot.pages[0]?.data.repository
    assert.ok(repo)
    if (kind === 'tip') pr.headRef.target.oid = 'b'.repeat(40)
    if (kind === 'fork') pr.isCrossRepository = true
    if (kind === 'default') {
      pr.headRefName = 'main'
      pr.baseRefName = 'release'
    }
    if (kind === 'marker')
      repo.issues.nodes.splice(4, 1, {
        ...ticket(6),
        blockedBy: connection(blocker(2, 'CLOSED')),
        body: 'Stack base: #2',
      })
    if (kind === 'head' || kind === 'base' || kind === 'default')
      repo.pullRequests = connection({
        ...blocker(11),
        body: 'Closes #2',
        isCrossRepository: false,
        headRef: { name: kind === 'head' ? 'topic' : 'next' },
        baseRefName: kind === 'base' ? 'topic' : 'main',
      })
    const result = reconcile(snapshot)
    assert.equal(result.status, 0, result.stdout)
    const queue = JSON.parse(result.stdout)
    assert.deepEqual(queue.cleanup, [], kind)
    assert.equal(queue.keep.length, 1)
    if (kind === 'default') assert.deepEqual(queue.stack, [])
    if (kind === 'marker') assert.match(queue.stack[0].url, /issues\/6$/)
    if (kind === 'base') {
      assert.match(queue.stack[0].url, /pull\/11$/)
      assert.match(queue.stale[2].url, /pull\/11$/)
    }
  }
})

test('both stack reviews name the merge target even off the default branch', () => {
  const snapshot = afterMerge()
  snapshot.merged.data.repository.pullRequest.baseRefName = 'release'
  const repo = snapshot.pages[0]?.data.repository
  assert.ok(repo)
  repo.issues.nodes[4] = {
    ...ticket(6),
    blockedBy: connection(blocker(2, 'CLOSED')),
    body: 'Stack base: #2',
  }
  repo.pullRequests = connection({
    ...blocker(11),
    body: '',
    isCrossRepository: false,
    headRef: { name: 'next' },
    baseRefName: 'topic',
  })
  const result = reconcile(snapshot)
  assert.equal(result.status, 0, result.stdout)
  const queue = JSON.parse(result.stdout)
  assert.equal(queue.stack.length, 2)
  for (const action of queue.stack)
    assert.match(action.reason, /against release/)
  assert.deepEqual(queue.cleanup, [])
})

test('a mention cannot explain a completion, even when it unblocks a ticket', () => {
  const snapshot = afterMerge()
  const pr = snapshot.merged.data.repository.pullRequest
  pr.body = 'See #2'
  pr.closingIssuesReferences = connection()
  const result = reconcile(snapshot)
  assert.equal(result.status, 0, result.stdout)
  const queue = JSON.parse(result.stdout)
  assert.doesNotMatch(queue.completed[0].reason, /#10/)
  assert.deepEqual(queue.available, [])
  assert.deepEqual(queue.stale, [])
})

test('a conflicting child observation cannot release work after a merge', () => {
  const snapshot = afterMerge()
  const repo = snapshot.pages[0]?.data.repository
  assert.ok(repo)
  repo.issues.nodes[0] = {
    ...ticket(1),
    subIssues: connection({
      url: 'https://github.com/acme/api/issues/2',
      state: 'OPEN',
      stateReason: null,
    }),
  }
  const result = reconcile(snapshot)
  assert.equal(result.status, 1, result.stdout)
  assert.equal(JSON.parse(result.stdout).status, 'unknown')
})

for (const state of ['OPEN', 'NOT_PLANNED']) {
  test(`closing issues still require complete claims when ${state}`, () => {
    const snapshot = afterMerge()
    const links =
      snapshot.merged.data.repository.pullRequest.closingIssuesReferences
    const issue = links.nodes[0]
    assert.ok(issue)
    if (state === 'OPEN') {
      Object.assign(issue, {
        number: 5,
        url: 'https://github.com/acme/api/issues/5',
        state,
        stateReason: null,
      })
    } else issue.stateReason = 'NOT_PLANNED'
    const complete = reconcile(snapshot)
    assert.equal(complete.status, 0, complete.stdout)
    assert.match(
      JSON.stringify(JSON.parse(complete.stdout).human),
      /without completion/,
    )
    issue.closedByPullRequestsReferences.totalCount = 101
    const partial = reconcile(snapshot)
    assert.equal(partial.status, 1, partial.stdout)
    assert.equal(JSON.parse(partial.stdout).status, 'unknown')
    assert.match(JSON.parse(partial.stdout).reason, /Incomplete claims/)
  })
}

test('missing, repeated or contradictory evidence yields no candidates', () => {
  const snapshot = afterMerge()
  const pr = snapshot.merged.data.repository.pullRequest
  const links = pr.closingIssuesReferences
  for (const change of [
    { number: 12 },
    { state: 'OPEN' },
    { baseRefName: '' },
    { closingIssuesReferences: { ...links, totalCount: 2 } },
    { closingIssuesReferences: connection(...links.nodes, ...links.nodes) },
    {
      closingIssuesReferences: connection({ ...links.nodes[0], state: 'OPEN' }),
    },
  ]) {
    const input = afterMerge()
    Object.assign(input.merged.data.repository.pullRequest, change)
    const result = reconcile(input)
    assert.equal(result.status, 1, result.stdout)
    assert.equal(JSON.parse(result.stdout).status, 'unknown')
  }
})

test('reject the whole observation before printing any candidates', () => {
  const first = page([ticket(1)], 3, 'a')
  for (const [pages, reason] of [
    [[first, first], /repeat/i],
    [[first, page([ticket(2)], 3, 'a')], /cursor/i],
    [[page([ticket(1)], 2)], /incomplete/i],
    [
      [
        page([
          { ...ticket(1), labels: connection({ name: 'ready-for-agent' }, {}) },
        ]),
      ],
      /label/i,
    ],
    [
      [
        page([
          {
            ...ticket(1),
            subIssues: { totalCount: 1 },
            blockedBy: connection(blocker(2)),
          },
          { ...ticket(2), parent: { number: 1, repository } },
        ]),
      ],
      /cycle/i,
    ],
    [
      [{ ...page([ticket(1)]), errors: [{ message: 'not accessible' }] }],
      /partial/i,
    ],
    [
      [page([{ ...ticket(1), blockedBy: { nodes: [], totalCount: 1 } }])],
      /blockedBy/,
    ],
    [
      [
        page([
          { ...ticket(1), blockedBy: connection(blocker(2)) },
          { ...ticket(2), blockedBy: connection(blocker(1)) },
        ]),
      ],
      /cycle.*#1.*#2/i,
    ],
  ] as const) {
    const result = run([...pages], '--json')
    assert.equal(result.status, 1, result.stdout)
    assert.match(JSON.parse(result.stdout).reason, reason)
    assert.doesNotMatch(result.stdout, /"ready"/)
  }
})

test('triage cannot settle a decision, claim, missing parent or unsplit spec', () => {
  const pages = [
    page([
      {
        ...ticket(1),
        body: '## Decisions to settle\n\nChoose transport.',
        subIssues: { totalCount: 1 },
      },
      { ...ticket(2), parent: { number: 1, repository } },
      { ...ticket(3), labels: connection() },
      { ...ticket(4), assignees: { totalCount: 1 } },
      { ...ticket(5), labels: connection({ name: 'needs-info' }) },
      { ...ticket(6), body: 'Parent spec for the next release.' },
      { ...ticket(7), parent: { number: 99, repository } },
      { ...ticket(8), body: '  - [ ] Decision: choose a dependency' },
      { ...ticket(9), blockedBy: connection(blocker(10, 'CLOSED')) },
    ]),
  ]
  const result = run(pages, '--json')
  assert.equal(result.status, 0, result.stdout)
  assert.deepEqual(
    JSON.parse(result.stdout).map((r: { status: string }) => r.status),
    [
      'blocked',
      'human',
      'unknown',
      'claimed',
      'human',
      'blocked',
      'unknown',
      'human',
      'ready',
    ],
  )
  assert.match(run(pages).stdout, /#2 human: .*#1/)
})

test('only an explicit stack on a live local PR can satisfy that one prerequisite', () => {
  const pr = {
    number: 90,
    repository,
    state: 'OPEN',
    headRef: { name: 'first' },
    baseRefName: 'main',
    isCrossRepository: false,
  }
  const stack = { body: 'Stack base: #1', blockedBy: connection(blocker(1)) }
  const pages = [
    page([
      { ...ticket(1), closedByPullRequestsReferences: connection(pr) },
      { ...ticket(2), ...stack },
      { ...ticket(3), ...stack, blockedBy: connection(blocker(1), blocker(2)) },
      {
        ...ticket(4),
        body: 'Stack base: #5',
        blockedBy: connection(blocker(5)),
      },
      {
        ...ticket(5),
        closedByPullRequestsReferences: connection({
          ...pr,
          number: 91,
          headRef: null,
        }),
      },
      { ...ticket(6), body: 'Stack base: feature' },
      { ...ticket(7), parent: { number: 1, repository: external } },
      {
        ...ticket(8),
        closedByPullRequestsReferences: connection({
          ...pr,
          repository: external,
        }),
      },
      {
        ...ticket(9),
        body: 'Stack base: #8',
        blockedBy: connection(blocker(8)),
      },
    ]),
  ]
  const result = run(pages, '--json')
  assert.equal(result.status, 0, result.stdout)
  const rows = JSON.parse(result.stdout)
  assert.deepEqual(
    rows.map((r: { status: string }) => r.status),
    [
      'claimed',
      'ready',
      'blocked',
      'unknown',
      'claimed',
      'unknown',
      'unknown',
      'claimed',
      'unknown',
    ],
  )
  assert.equal(rows[1].base, 'first')
  assert.match(rows[1].reason, /#90/)
  assert.match(rows[2].reason, /#2/)
  assert.equal(rows[6].parent, 'acme/web#1')
  assert.match(run(pages).stdout, /#7 unknown: .*; parent acme\/web#1 /)
})

test('a stacked PR claims its explicit ticket and supplies the next branch, never a mere mention', () => {
  const observation = page([
    ticket(1),
    { ...ticket(2), body: 'Stack base: #1', blockedBy: connection(blocker(1)) },
    ticket(3),
    ticket(4),
    ticket(5),
    ticket(6),
    ticket(7),
    ticket(8),
  ])
  observation.data.repository.pullRequests = connection({
    number: 90,
    repository,
    state: 'OPEN',
    baseRefName: 'previous',
    headRef: { name: 'next' },
    isCrossRepository: false,
    body: `Closes #1, resolves #4. Part of #3.
This PR fixes #5. Closes https://github.com/acme/api/issues/6
Fixes GH-7
+ Closes #8
Fixes acme/web#3. Resolves https://github.com/acme/web/issues/3
In a separate PR, fix #3. Out of scope; resolve #3 later.
Does not fix #3. This PR does not yet fix #3.`,
  })
  const result = run([observation], '--json')
  assert.equal(result.status, 0, result.stdout)
  const rows = JSON.parse(result.stdout)
  assert.equal(rows[0].status, 'claimed')
  assert.match(rows[0].reason, /#90/)
  assert.equal(rows[1].base, 'next')
  assert.equal(rows[2].status, 'ready')
  assert.equal(rows[3].status, 'claimed')
  assert.equal(rows[4].status, 'claimed')
  assert.equal(rows[5].status, 'claimed')
  assert.equal(rows[6].status, 'claimed')
  assert.equal(rows[7].status, 'claimed')
  observation.data.repository.pullRequests.totalCount = 2
  assert.equal(run([observation]).status, 1)
})

test('an open blocker on the spec also holds its nested descendants', () => {
  const result = run([
    page([
      ticket(1),
      {
        ...ticket(2),
        subIssues: { totalCount: 1 },
        blockedBy: connection(blocker(1)),
      },
      {
        ...ticket(3),
        parent: { number: 2, repository },
        subIssues: { totalCount: 1 },
      },
      { ...ticket(4), parent: { number: 3, repository } },
    ]),
  ])
  assert.match(result.stdout, /#4 blocked: .*#2.*#1/)
})

test('fallback relationships alone cannot establish availability', () => {
  const result = run([
    page([
      ticket(1),
      { ...ticket(2), body: 'Part of #1\n\nWork' },
      { ...ticket(3), body: 'Blocked by: #2, #4' },
      { ...ticket(4), body: 'A note about part of #1.' },
      {
        ...ticket(5),
        body: 'Blocked by: #6, #4',
        blockedBy: connection(blocker(6, 'CLOSED')),
      },
      { ...ticket(7), body: '## Parent\r\n\r\n#8 holds the spec.' },
      ticket(8),
      {
        ...ticket(9),
        body: '## Blocked by\n\n- #6\n- [#4](https://github.com/acme/api/issues/4)',
        blockedBy: connection(blocker(6, 'CLOSED')),
      },
      {
        ...ticket(10),
        body: '## Blocked by\n\nNone (can start immediately).\n## References\n- #1',
      },
      { ...ticket(11), body: 'Part of #12\n## Parent\n1. #13\n2) #14' },
      ticket(12),
      ticket(13),
      ticket(14),
      {
        ...ticket(15),
        body: 'Blocked by: #6\nBlocked by: #7',
        blockedBy: connection(blocker(6, 'CLOSED')),
      },
      { ...ticket(16), body: '## Blocked by\n1. #8' },
    ]),
  ])
  assert.equal(result.status, 0)
  assert.match(result.stdout, /#1 unknown: .*#2/)
  assert.match(result.stdout, /#2 unknown: .*#1/)
  assert.match(result.stdout, /#3 unknown: .*#2/)
  assert.match(result.stdout, /#4 ready:/)
  assert.match(result.stdout, /#5 unknown: .*#4/)
  assert.match(result.stdout, /#7 unknown: .*#8/)
  assert.match(result.stdout, /#8 unknown: .*#7/)
  assert.match(result.stdout, /#9 unknown: unverified blockers #4/)
  assert.match(result.stdout, /#10 ready:/)
  assert.match(result.stdout, /#11 unknown: .*#12, #13, #14/)
  for (const id of [12, 13, 14])
    assert.match(result.stdout, new RegExp(`#${id} unknown: .*#11`))
  assert.match(result.stdout, /#15 unknown: unverified blockers #7/)
  assert.match(result.stdout, /#16 unknown: unverified blockers #8/)
})

test('text keeps one printable line per issue while JSON preserves the original fields', () => {
  const title = 'Résumé\npart two\u001b\u2028end'
  const observation = page([{ ...ticket(1), title }])
  observation.data.repository.defaultBranchRef.name = 'topic\rbranch'
  const pages = [observation]
  const result = run(pages)
  assert.equal(result.status, 0)
  assert.match(
    result.stdout,
    /^#1 ready: .*; base topic branch \| Résumé part two {2}end\n$/,
  )
  assert.equal(JSON.parse(run(pages, '--json').stdout)[0].title, title)
})
