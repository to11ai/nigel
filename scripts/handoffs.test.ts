import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

function native(number: number, repo = 'acme/api') {
  return { number, repository_url: `https://api.github.com/repos/${repo}` }
}

function sample() {
  return {
    reserved: ['storage'],
    decisions: { storage: 'Keep the existing database' },
    parent: {
      ...native(10),
      body: `## Problem Statement
Lost changes
## Solution
Record changes
## User Stories
1. As an owner I can recover changes.
## Implementation Decisions
Keep the existing database
## Testing Decisions
Replay a change
## Out of Scope
Backups
## Further Notes
See the recovery guide`,
    },
    approved: [
      { number: 11, blockedBy: [] },
      { number: 12, blockedBy: [11] },
    ],
    subIssues: [
      { ...native(12), blockedBy: [native(11)] },
      { ...native(11), blockedBy: [] },
    ],
    pr: {
      ticket: 12,
      changesDesign: false,
      body: `## Summary
Closes #12. Part of #10.
\`\`\`text
write → replay
\`\`\`
## Evidence
- **Before:** Replay lost the change.
  **After:** Replay restored the change.
## Merge Danger
**Door:** two-way
**Blast Radius:** replay`,
    },
  }
}

function check(input: unknown, status = 1, ...args: string[]) {
  const result = spawnSync(process.execPath, ['scripts/handoffs.ts', ...args], {
    input: JSON.stringify(input),
    encoding: 'utf8',
    env: {},
  })
  assert.equal(result.status, status, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('a draft checks decisions and sections without published issues', () => {
  const { reserved, decisions, parent } = sample()
  const draft = (answers: object, body: string) => {
    const result = spawnSync(
      process.execPath,
      ['scripts/handoffs.ts', '--draft'],
      {
        env: {
          INTERVIEW: JSON.stringify({ reserved, decisions: answers }),
          SPEC: body,
        },
        encoding: 'utf8',
      },
    )
    return { status: result.status, ...JSON.parse(result.stdout) }
  }
  assert.deepEqual(draft(decisions, parent.body), {
    status: 0,
    structural: 'pass',
    semanticReview: 'required',
    findings: [],
  })
  const incomplete = parent.body.slice(
    0,
    parent.body.indexOf('## Further Notes'),
  )
  assert.deepEqual(draft({}, incomplete), {
    status: 1,
    structural: 'fail',
    semanticReview: 'required',
    findings: [
      '/grill-with-docs: record the decision for storage',
      '/to-spec: fill in Further Notes',
    ],
  })
})

function ticket(id: string, blockedBy: string[] = [], kind = 'implementation') {
  return {
    id,
    kind,
    blockedBy,
    pullRequests: 1,
    title: `Build ${id}`,
    body: `## What to build\nDeliver ${id}\n## Acceptance criteria\n- [ ] Verify ${id}`,
  }
}

function proposal() {
  return {
    version: 1,
    parent: { blockedBy: [] as string[] },
    existing: [{ id: '#9', kind: 'release', blockedBy: [] as string[] }],
    tickets: [
      ticket('read'),
      ticket('write'),
      ticket('test', ['read', 'write'], 'acceptance'),
      ticket('ship', ['test', '#9'], 'release'),
    ],
  }
}

test('the proposed split leaves implementations independent until acceptance and release', () => {
  assert.deepEqual(check(proposal(), 0, '--proposal'), {
    structural: 'pass',
    semanticReview: 'required',
    findings: [],
    summary: {
      parentBlockers: [],
      tickets: [
        {
          id: 'read',
          title: 'Build read',
          kind: 'implementation',
          blockedBy: [],
        },
        {
          id: 'write',
          title: 'Build write',
          kind: 'implementation',
          blockedBy: [],
        },
        {
          id: 'test',
          title: 'Build test',
          kind: 'acceptance',
          blockedBy: ['read', 'write'],
        },
        {
          id: 'ship',
          title: 'Build ship',
          kind: 'release',
          blockedBy: ['test', '#9'],
        },
      ],
    },
  })
})

function reject(input: unknown, problem: RegExp) {
  const report = check(input, 1, '--proposal')
  assert.equal(report.summary, undefined)
  assert.match(report.findings.join('\n'), problem)
}

test('a proposed ticket needs a stable identity and a verifiable one-PR handoff', () => {
  const input = proposal()
  reject({ ...input, version: 2 }, /version/)
  reject({ ...input, tickets: [] }, /tickets/)
  reject({ ...input, tickets: [ticket('parent')] }, /parent/)
  reject({ ...input, tickets: [ticket('a'), ticket('a')] }, /repeated.*a/)
  reject(
    { ...input, tickets: [{ ...ticket('a'), pullRequests: 2 }] },
    /a:.*one pull request/,
  )
  reject(
    { ...input, tickets: [{ ...ticket('a'), body: '## What to build\nRead' }] },
    /a:.*Acceptance criteria/,
  )
  reject({ ...input, tickets: [ticket('a', ['missing'])] }, /a:.*missing/)
  reject({ ...input, tickets: [ticket('a', ['#9', '#9'])] }, /a:.*repeated/)
  reject({ ...input, tickets: [ticket('a', ['#9'])] }, /a:.*release.*#9/)
  reject(
    {
      ...input,
      tickets: [ticket('a', ['test']), ticket('test', [], 'acceptance')],
    },
    /a:.*acceptance.*test/,
  )
})

test('proposed cycles include textual prerequisites, inherited blockers and parent completion', () => {
  const input = proposal()
  const read = ticket('read')
  input.tickets = [read, ticket('write', ['read'])]
  read.blockedBy.push('write')
  reject(input, /cycle: read, write/)
  read.blockedBy = []
  read.body += '\nBlocked by: write'
  reject(input, /cycle: read, write/)
  read.body = ticket('read').body + '\n## Blocked by\n- write'
  reject(input, /cycle: read, write/)
  read.body = ticket('read').body + '\n```\nBlocked by: write\n```'
  check(input, 0, '--proposal')
  input.existing = [{ id: '#7', kind: 'implementation', blockedBy: ['read'] }]
  input.parent.blockedBy = ['#7']
  reject(input, /cycle: #7, .*read/)
  input.existing = [{ id: '#7', kind: 'implementation', blockedBy: [] }]
  read.blockedBy = ['#7']
  reject(input, /parent.*#7.*write/)
  input.tickets = [read, ticket('write', ['#7'])]
  check(input, 0, '--proposal')
  input.parent.blockedBy = []
  input.existing = [{ id: '#7', kind: 'implementation', blockedBy: ['parent'] }]
  reject(input, /cycle: #7, parent, read, write/)
})

test('a proposed parent takes the latest requirement kind among its children', () => {
  const input = proposal()
  const issue = { id: '#8', kind: 'implementation', blockedBy: ['parent'] }
  input.existing.push(issue)
  reject(input, /#8: release requirement parent cannot block implementation/)
  issue.kind = 'acceptance'
  reject(input, /#8: release requirement parent cannot block acceptance/)
  input.tickets.pop()
  check(input, 0, '--proposal')
  issue.kind = 'implementation'
  reject(input, /#8: acceptance requirement parent cannot block implementation/)
  input.tickets.pop()
  check(input, 0, '--proposal')
})

test('proposed text cannot contradict or silently add blockers', () => {
  const write = ticket('write', ['read'])
  const input = { ...proposal(), tickets: [ticket('read'), write] }
  write.body += '\nBlocked by: None'
  reject(input, /write:.*None/)
  write.body = ticket('write').body + '\n## Prerequisites\n- read'
  check(input, 0, '--proposal')
  write.blockedBy = []
  reject(input, /write:.*read.*blockedBy/)
  write.blockedBy = ['write']
  reject(input, /cycle: write/)
})

test('doubling comment blocks with fence-like text keeps checker work linear', (t) => {
  function work(size: number) {
    const dir = mkdtempSync(join(tmpdir(), 'handoffs-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const input = sample()
    input.parent.body += '\nOverview\n<!--\n~~~text\n-->\n'.repeat(size)
    input.parent.body += '\n- Overview\n  <!--\n  ~~~text\n  -->\n'.repeat(size)
    const result = spawnSync(process.execPath, ['scripts/handoffs.ts'], {
      input: JSON.stringify(input),
      encoding: 'utf8',
      env: { NODE_V8_COVERAGE: dir },
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    // Count executed ranges across the command, independent of host speed.
    let count = 0
    for (const file of readdirSync(dir)) {
      const coverage = JSON.parse(readFileSync(join(dir, file), 'utf8'))
      for (const script of coverage.result) {
        if (!script.url.endsWith('/scripts/handoffs.ts')) continue
        for (const fn of script.functions)
          for (const range of fn.ranges) count += range.count
      }
    }
    assert.ok(count > 0)
    return count
  }
  const small = work(128)
  const large = work(256)
  t.diagnostic(`Executed ranges: ${small} → ${large}`)
  assert.ok(large < 3 * small, `${small} → ${large}`)
})

test('only reports structure and names each missing reserved decision despite a ready label', () => {
  assert.deepEqual(check(sample(), 0), {
    structural: 'pass',
    semanticReview: 'required',
    findings: [],
  })
  const report = check({
    ...sample(),
    decisions: {},
    labels: ['ready-for-agent'],
  })
  assert.deepEqual(report.findings, [
    '/grill-with-docs: record the decision for storage',
  ])
})

test('a null GitHub body reports each absent section', () => {
  const input = sample()
  const report = check({ ...input, parent: { ...input.parent, body: null } })
  assert.equal(report.findings.length, 7)
  assert.equal(report.findings[0], '/to-spec #10: fill in Problem Statement')
})

test('only raw headings start sections and inline comments end at block boundaries', () => {
  const input = sample()
  input.parent.body = input.parent.body.replace(
    '## Solution',
    '<!-- note -->## Solution',
  )
  assert.deepEqual(check(input).findings, ['/to-spec #10: fill in Solution'])
  input.parent.body = sample().parent.body.replace(
    'Lost changes',
    'Lost changes <!--',
  )
  input.pr.body = input.pr.body.replace(
    'Closes #12. Part of #10.',
    'Example <!--\n~~~\n-->\nCloses #12. Part of #10.\n~~~',
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
  input.pr.body = sample().pr.body.replace('Closes', 'Example <!--\n\nCloses')
  check(input, 0)
  input.pr.body = sample()
    .pr.body.replace('Closes', 'Example <!--\nCloses')
    .replace('lost the change.', 'lost the change. <!--')
  assert.equal(check(input, 0).semanticReview, 'required')
  input.pr.body = input.pr.body
    .replace('Part of #10.', 'Part of #10. -->')
    .replace('restored the change.', 'restored the change. -->')
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
    '/pr: fill in After',
  ])
  input.pr.body = sample().pr.body.replace(
    'Closes #12. Part of #10.',
    'Overview\n<!--\n\n## Example\nCloses #12. Part of #10.\n-->',
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
})

test('indented lines continue paragraphs but cannot start declarations after a blank', () => {
  const input = sample()
  for (const indent of ['    ', '\t']) {
    input.pr.body = sample().pr.body.replace(
      'Closes',
      `Overview\n${indent}Closes`,
    )
    check(input, 0)
    for (const example of [
      `Overview\n\n${indent}Closes #12. Part of #10.`,
      `Overview\n${indent}Show \`example\nCloses #12. Part of #10.\nend\`.`,
    ]) {
      input.pr.body = sample().pr.body.replace(
        'Closes #12. Part of #10.',
        example,
      )
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
    }
  }
})

test('after a blank, indented code starts four columns past the item content', () => {
  const refs = 'Closes #12. Part of #10.'
  for (const [item, width] of [
    ['- Overview', 2],
    ['10. Overview', 4],
    ['Overview', 0],
  ] as const) {
    for (const extra of [0, 3, 4]) {
      const input = sample()
      const indent = ' '.repeat(width + extra)
      input.pr.body = input.pr.body
        .replace(refs, `${item}\n\n${indent}${refs}`)
        .replace('  **After:', `\n${item}\n\n${indent}**After:`)
      if (extra < 4) check(input, 0)
      else
        assert.deepEqual(check(input).findings, [
          '/pr: declare Closes #12',
          '/pr: declare Part of #10',
          '/pr: fill in After',
        ])
    }
  }
})

test('continuation headings put fields in the right section at list-relative columns', () => {
  for (const prefix of ['- ', '10. ']) {
    const indent = ' '.repeat(prefix.length)
    const input = sample()
    const body = (heading: string) =>
      sample().pr.body.replace('## Evidence', `\n${prefix}Overview\n${heading}`)
    for (const extra of ['', '   ']) {
      const at = indent + extra
      input.pr.body = body(`${at}## Evidence`)
      check(input, 0)
      input.pr.body = body(
        `${at}## Evidence\n${indent}**Before:** lost\n${at}## Notes`,
      )
      assert.deepEqual(check(input).findings, ['/pr: fill in After'])
    }
    for (const example of [
      `\n${indent}    ## Evidence`,
      `${indent}> ## Evidence`,
      `${indent}<!--\n${indent}## Evidence\n${indent}-->`,
      `${indent}~~~\n${indent}## Evidence\n${indent}~~~`,
    ]) {
      input.pr.body = body(example)
      assert.deepEqual(check(input).findings, [
        '/pr: fill in Before',
        '/pr: fill in After',
      ])
    }
  }
})

test('list block comments stop at their item and keep visible tails', () => {
  const refs = 'Closes #12. Part of #10.'
  const input = sample()
  const body = (text: string) => sample().pr.body.replace(refs, text)
  for (const [prefix, sibling] of [
    ['- ', '- '],
    ['10. ', '11. '],
  ] as const) {
    const indent = ' '.repeat(prefix.length)
    for (const start of [
      prefix,
      `${prefix}Overview\n${indent}`,
      `${prefix}Overview\n\n${indent}   `,
    ]) {
      input.pr.body = body(
        `Overview\n\n${start}<!--\n\n${indent}${refs}\n${indent}-->`,
      )
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
      input.pr.body = sample().pr.body.replace(
        '  **After:** Replay restored the change.',
        `\n${start}<!--\n\n${indent}**After:** hidden\n${indent}## Summary\n${indent}-->`,
      )
      assert.deepEqual(check(input).findings, ['/pr: fill in After'])
      for (const end of [
        ` note --> ${refs}`,
        `\n${indent}--> ${refs}`,
        `\n${refs}`,
        `\n${sibling}Overview\n${indent}${refs}`,
      ]) {
        input.pr.body = body(`Overview\n\n${start}<!--${end}`)
        check(input, 0)
      }
    }
    input.pr.body = body(`Overview\n\n<!--\n${prefix}Example\n${refs}\n-->`)
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
    input.pr.body = body(
      `\n${prefix}Show \`literal\n${indent}<!-- note \`\n${indent}${refs}\n${indent}- sample\n${indent}-->`,
    )
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
    input.pr.body = body(
      `\n${prefix}Show \`a literal\n${indent}<!--\n${indent}end\` here.\n${indent}${refs}\n${indent}~~~\n${indent}-->\n${indent}~~~`,
    )
    check(input, 0)
    input.pr.body = body(
      `${prefix}Show \`a literal\n${indent}<!--\n${indent}end\` here.\n${indent}${refs}\n-->`,
    )
    check(input, 0)
  }
})

test('tabs separate template headings but a missing separator does not', () => {
  const input = sample()
  input.pr.body = input.pr.body.replaceAll('## ', '##\t')
  input.parent.body = input.parent.body.replaceAll('## ', '##\t')
  check(input, 0)
  input.pr.body = input.pr.body.replace('##\tSummary', '##Summary')
  assert.deepEqual(check(input).findings, ['/pr: fill in Summary'])
})

test('only visible subheadings fill the current parent and PR sections', () => {
  const input = sample()
  const body = sample().pr.body.replace(
    '## Summary\nCloses #12. Part of #10.\n```text\nwrite → replay\n```',
    'Closes #12. Part of #10.\n## Summary\nTitle',
  )
  function setTitle(heading: string) {
    input.parent.body = sample().parent.body.replace('Record changes', heading)
    input.pr.body = body.replace('Title', heading)
  }
  for (const heading of [
    '### Details',
    '#### <!-- note --> Details ###',
    '##### `<!-- -->`',
    '###### Details',
    '> ### Details',
    '> ~~~\n> ### <!-- hidden -->\n> ~~~',
  ]) {
    setTitle(heading)
    check(input, 0)
  }
  for (const heading of [
    '###',
    '####   ',
    '##### ###',
    '###### <!-- hidden -->',
    '### <!-- note --> ###',
    '> ### <!-- hidden -->',
    '- ### ###',
  ]) {
    setTitle(heading)
    assert.deepEqual(check(input).findings, [
      '/to-spec #10: fill in Solution',
      '/pr: fill in Summary',
    ])
  }
})

test('subheadings cannot supply template headings, declarations or fields', () => {
  const input = sample()
  input.parent.body = input.parent.body.replace('## Solution', '### Solution')
  input.pr.body = input.pr.body
    .replace('## Summary', '#### Summary')
    .replace('Closes', '### Details. Closes')
    .replace('- **Before:', '##### **Before:')
    .replace('  **After:', '###### **After:')
    .replace(
      '## Merge Danger',
      '- ### Details. Closes #12. Part of #10.\n## Merge Danger',
    )
  assert.deepEqual(check(input).findings, [
    '/to-spec #10: fill in Solution',
    '/pr: fill in Summary',
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
    '/pr: fill in Before',
    '/pr: fill in After',
  ])
})

test('lazy quote continuations cannot supply references or evidence', () => {
  const input = sample()
  input.pr.body = input.pr.body
    .replace('Closes', '> Example\nCloses')
    .replace('  **After:', '> More\n  **After:')
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
    '/pr: fill in After',
  ])
  input.pr.body = input.pr.body
    .replace('Example\n', 'Example\n\n')
    .replace('More\n', 'More\n\n')
  check(input, 0)
  input.pr.body = sample().pr.body.replace(
    'Closes',
    '> Example\ncontinued\n>     more\nCloses',
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
  input.pr.body = sample().pr.body.replace(
    'Closes',
    '10. Overview\n\n    > Example\n    Closes',
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
  for (const block of [
    '> <!-- example -->',
    '> <!--\n> note -->',
    '>     code',
    '> ---',
    '> ## Title',
  ]) {
    input.pr.body = sample().pr.body.replace('Closes', `${block}\nCloses`)
    check(input, 0)
  }
})

test('only backtick fences forbid backticks in their info string', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  const invalid = '```example `name`'
  input.pr.body = sample().pr.body.replace(refs, `${invalid}\n\n${refs}`)
  check(input, 0)
  for (const example of [
    [invalid, '```', refs, '```'],
    ['~~~example `name`', refs, '~~~'],
    [`> ${invalid}`, refs],
  ]) {
    input.pr.body = sample().pr.body.replace(refs, example.join('\n'))
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
})

test('list fences hide declarations and evidence until the fence or item ends', () => {
  const refs = 'Closes #12. Part of #10.'
  const evidence = '**Before:** lost\n**After:** restored'
  for (const fence of ['~~~', '```']) {
    for (const start of [
      '- Example\n    ',
      '10. Example\n\n    ',
      '1) ',
      '- Example\n\t',
      '-\tExample\n      ',
    ]) {
      const input = sample()
      const indent = start.endsWith('\t') ? '\t' : '    '
      const example = `${start}${fence}text\n${indent}${refs}\n${indent}**Before:** lost\n${indent}**After:** restored`
      const body = (content: string) =>
        `## Summary\nOverview\n## Evidence\n${content}\n## Merge Danger\n**Door:** two-way\n**Blast Radius:** replay`
      input.pr.body = body(`${example}\n${indent}${fence}`)
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
        '/pr: fill in Before',
        '/pr: fill in After',
      ])
      for (const end of [`${indent}${fence}\n`, '']) {
        input.pr.body = body(`${example}\n${end}${refs}\n${evidence}`)
        assert.equal(check(input, 0).semanticReview, 'required')
      }
    }
  }
  const input = sample()
  input.pr.body = input.pr.body.replace(
    refs,
    `Overview\n    ~~~\n    ${refs}\n    ~~~`,
  )
  check(input, 0)
})

test('a thematic break cannot start a list before an ordinary fence', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  input.pr.body = input.pr.body.replace(
    refs,
    `Overview\n- - -\n  ~~~\n${refs}\n  ~~~`,
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
})

test('indented code after a quote depth change starts a new block even after lazy prose', () => {
  const refs = 'Closes #12. Part of #10.'
  const input = sample()
  for (const [first, second, prose] of [
    ['>', '>>', ''],
    ['>>', '>', ''],
    ['>', '>>', 'continued\n'],
    ['>>', '>', 'continued\nagain\n'],
  ]) {
    input.pr.body = sample().pr.body.replace(
      refs,
      `${first} Example\n${prose}${second}     code\n${refs}`,
    )
    check(input, 0)
    input.pr.body = sample().pr.body.replace(
      refs,
      `${first} Example\n${prose}${first}     more\n${refs}`,
    )
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
})

test('a depth change inside a quoted comment cannot fill Summary', () => {
  const input = sample()
  const comment = '> <!--\n> > hidden\n> -->'
  input.pr.body = input.pr.body.replace(
    '## Summary\nCloses #12. Part of #10.\n```text\nwrite → replay\n```',
    `Closes #12. Part of #10.\n## Summary\n${comment}`,
  )
  assert.deepEqual(check(input).findings, ['/pr: fill in Summary'])
  input.pr.body = input.pr.body.replace('> -->', '> --> Visible')
  check(input, 0)
})

test('real declarations after a depth-changing quoted comment count', () => {
  const input = sample()
  input.pr.body = input.pr.body.replace(
    'Closes',
    '> <!--\n> > hidden\n> -->\nCloses',
  )
  check(input, 0)
  input.pr.body = input.pr.body.replace('\nCloses', '\n> Closes')
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
})

test('a quoted fence ends at the quote boundary or its matching delimiter', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  for (const block of [
    '> ```text\n> example',
    '> ~~~~\n> ~~~\n> example',
    '> ```\n> <!--\n> ```',
  ]) {
    input.pr.body = sample().pr.body.replace(refs, `${block}\n${refs}`)
    check(input, 0)
  }
  for (const block of [
    `> ~~~\n> ${refs}`,
    `> ~~~\n> example\n> ~~~\n> Commentary\n${refs}`,
  ]) {
    input.pr.body = sample().pr.body.replace(refs, block)
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
})

test('empty and example-only parent sections do not count', () => {
  const input = sample()
  input.parent.body = input.parent.body
    .replace('Replay a change', '<!-- pending -->')
    .replace('## Solution\nRecord changes', '~~~\n## Solution\nExample\n~~~')
  assert.deepEqual(check(input).findings, [
    '/to-spec #10: fill in Solution',
    '/to-spec #10: fill in Testing Decisions',
  ])
})

test('a foreign issue with the approved number cannot stand in for a local blocker', () => {
  const input = sample()
  input.subIssues = [
    { ...native(12), blockedBy: [native(11, 'acme/web')] },
    { ...native(11), blockedBy: [] },
  ]
  assert.match(check(input).findings[0], /#11.*repository/)
})

test('compare the approved split with native membership and directed blockers, not prose', () => {
  const input = sample()
  const split = { ...input, approvedParentBlockers: [9] }
  const parent = { ...input.parent, blockedBy: [native(9)] }
  check({ ...split, parent }, 0)
  for (const incomplete of [split, { ...input, parent }]) {
    assert.deepEqual(check(incomplete).findings, [
      '/to-tickets: supply both approvedParentBlockers and parent.blockedBy',
    ])
  }
  assert.deepEqual(
    check({ ...split, parent: { ...parent, blockedBy: [] } }).findings,
    ['/to-tickets: #10 missing native blocker #9'],
  )
  const subIssues = [
    { ...native(12), blockedBy: [native(13)], body: 'Blocked by: #11' },
    { ...native(13), blockedBy: [] },
  ]
  assert.deepEqual(check({ ...sample(), subIssues }).findings, [
    '/to-tickets: missing sub-issue #11 of #10',
    '/to-tickets: #12 missing native blocker #11',
    '/to-tickets: #12 unexpected native blocker #13',
    '/to-tickets: unexpected sub-issue #13 of #10',
  ])
  assert.match(
    check({ ...sample(), approved: undefined }).findings[0],
    /approved/,
  )
  assert.match(
    check({ ...sample(), subIssues: [native(12)] }).findings[0],
    /blockedBy/,
  )
})

test('PR references, evidence, design and impact must be present in the right places', () => {
  const input = sample()
  input.pr.changesDesign = true
  input.pr.body = `## Summary
Mentions #12. Part of #100.
\`\`\`
Closes #12. Part of #10.
\`\`\`
## Evidence
- **Before:**
  **After:** <!-- missing -->
## Merge Danger
**Door:** <one-way or two-way>
**Blast Radius:**`
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
    '/pr: fill in Before',
    '/pr: fill in After',
    '/pr: fill in Design',
    '/pr: specify a one-way or two-way Door',
    '/pr: fill in Blast Radius',
  ])
  assert.match(
    check({ ...sample(), pr: { ...sample().pr, ticket: 99 } }).findings[0],
    /#99.*approved/,
  )
})

test('a fenced summary counts as content when references precede the template', () => {
  const input = sample()
  input.pr.body = input.pr.body.replace(
    '## Summary\nCloses #12. Part of #10.',
    'Fixes #12. Part of #10.\n## Summary',
  )
  check(input, 0)
  const placeholder = '<diagram, diff-sketch, or tree>'
  const diagram = '```text\nwrite → replay\n```'
  for (const content of [diagram, '> Replay restores the saved change.']) {
    for (const parts of [
      [placeholder, content],
      [content, placeholder],
    ]) {
      const body = input.pr.body.replace(diagram, parts.join('\n\n'))
      check({ ...input, pr: { ...input.pr, body } }, 0)
    }
  }
  for (const instruction of [
    placeholder,
    '<diagram,\ndiff-sketch, or tree>',
    '<diagram, diff-sketch, or tree> <!-- pending -->',
    '<!-- pending --> <diagram, diff-sketch, or tree>',
  ]) {
    const body = input.pr.body.replace(diagram, instruction)
    assert.deepEqual(check({ ...input, pr: { ...input.pr, body } }).findings, [
      '/pr: fill in Summary',
    ])
  }
  input.pr.body = input.pr.body.replace(
    diagram,
    'The diagram, diff-sketch, or tree now shows replay errors.',
  )
  assert.equal(check(input, 0).semanticReview, 'required')
})

test('visible text after a block comment fills a section without starting a heading', () => {
  for (const prefix of ['', '> ']) {
    for (const note of ['<!-- note -->', `<!-- note\n${prefix}end -->`]) {
      const input = sample()
      input.parent.body = input.parent.body.replace(
        'Lost changes',
        `${prefix}${note} Lost changes`,
      )
      assert.equal(check(input, 0).semanticReview, 'required')
      input.parent.body = input.parent.body.replace(
        'Lost changes',
        '<!-- hidden -->',
      )
      assert.deepEqual(check(input).findings, [
        '/to-spec #10: fill in Problem Statement',
      ])
    }
  }
})

test('an inline comment after a block closer can hide later lines of the paragraph', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  for (const note of ['<!-- note -->', '<!-- note\nend -->']) {
    input.pr.body = sample().pr.body.replace(
      refs,
      `${note} Overview <!-- hidden\n${refs}\n-->`,
    )
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
    input.pr.body = sample().pr.body.replace(
      refs,
      `${note} Overview <!-- hidden\n-->\n${refs}`,
    )
    assert.equal(check(input, 0).semanticReview, 'required')
  }
})

test('indented code and quotes populate sections without supplying template syntax', () => {
  for (const prefix of ['    ', '\t', '> ']) {
    const input = sample()
    input.parent.body = input.parent.body.replace(
      'Lost changes',
      `${prefix}Lost changes`,
    )
    input.pr.body = input.pr.body.replace(
      '## Summary\nCloses #12. Part of #10.\n```text\nwrite → replay\n```',
      `Closes #12. Part of #10.\n## Summary\n${prefix}Replay`,
    )
    assert.equal(check(input, 0).semanticReview, 'required')
    input.parent.body = input.parent.body.replace(
      '## Solution',
      `${prefix}## Solution`,
    )
    input.pr.body = input.pr.body
      .replace('Closes', `${prefix}Closes`)
      .replace('- **Before:', `${prefix}**Before:`)
      .replace('  **After:', '\n  **After:')
    assert.deepEqual(check(input).findings, [
      '/to-spec #10: fill in Solution',
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
      '/pr: fill in Before',
    ])
  }
  for (const empty of [
    '    ',
    '>',
    '>   ',
    '> >',
    '>> <!-- example -->',
    '> <!-- note -->',
    '> <!--\n> hidden\n> -->',
  ]) {
    const input = sample()
    input.parent.body = input.parent.body.replace('Lost changes', empty)
    assert.deepEqual(check(input).findings, [
      '/to-spec #10: fill in Problem Statement',
    ])
  }
})

test('Markdown evidence links are content but the untouched Design instruction is not', () => {
  const input = sample()
  input.pr.body = input.pr.body
    .replace('Replay lost the change.', '<https://example.org/red>')
    .replace('Replay restored the change.', '<https://example.org/green>')
  input.pr.changesDesign = true
  input.pr.body +=
    '\n## Design\n<only when the PR changes `docs/design`: each departure from what the design said, with who confirmed it, and each choice where the design left a case open>'
  assert.deepEqual(check(input).findings, ['/pr: fill in Design'])
  input.pr.body = input.pr.body
    .replace('PR changes', 'PR\nchanges')
    .replace('with who', 'with\nwho')
  assert.deepEqual(check(input).findings, ['/pr: fill in Design'])
  input.pr.body = input.pr.body.replace(
    /<only when.*>/s,
    '<choices, confirmed departures or changes to constraints>',
  )
  assert.deepEqual(check(input).findings, ['/pr: fill in Design'])
  input.pr.body = input.pr.body.replace(
    /<choices,.*>/,
    'No departures. Replay in insertion order.',
  )
  check(input, 0)
})

test('references can introduce explanations but must match the whole issue number', () => {
  const input = sample()
  input.pr.body = input.pr.body.replace(
    'Closes #12. Part of #10.',
    'Closes #12 to restore replay. Part of #10 for recovery.',
  )
  check(input, 0)
  input.pr.body = input.pr.body.replace('#12', '#120').replace('#10', '#101')
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
})

test('unmatched backticks and indented span endings leave later references visible', () => {
  for (const prefix of [
    'Use a literal ` here.',
    'Show `a literal\n    <!--` here.',
  ]) {
    const input = sample()
    input.pr.body = input.pr.body.replace('Closes', `${prefix}\nCloses`)
    check(input, 0)
  }
})

test('a quote interrupts a paragraph even without a blank line', () => {
  const input = sample()
  input.pr.body = input.pr.body.replace(
    'Closes #12. Part of #10.',
    'Show a literal ` here.\nCloses #12. Part of #10.\n> An example ` here.',
  )
  check(input, 0)
  input.pr.body = input.pr.body.replace('\n>', '\n   >')
  check(input, 0)
  input.pr.body = input.pr.body.replace('\n   >', '\n    >')
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
})

test('successive ordered items separate spans but a number in prose does not', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  for (const delimiter of ['.', ')']) {
    const body = `Show \`one\n2${delimiter} Next\n${refs}\nend\` here.`
    input.pr.body = sample().pr.body.replace(refs, `1${delimiter} ${body}`)
    check(input, 0)
    input.pr.body = sample().pr.body.replace(
      refs,
      `1${delimiter} ${body.replace('\n2', '\n   2')}`,
    )
    check(input, 0)
    for (const prose of [
      body,
      `1${delimiter} ${body.replaceAll('\n', '\n   ')}`,
    ]) {
      input.pr.body = sample().pr.body.replace(refs, prose)
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
    }
  }
})

test('five columns after a list marker start code instead of template text', () => {
  const refs = 'Closes #12. Part of #10.'
  for (const marker of ['-', '1.', '1)']) {
    const input = sample()
    for (const padding of [' ', '    ', '\t ']) {
      input.pr.body = sample().pr.body.replace(refs, marker + padding + refs)
      check(input, 0)
    }
    for (const padding of ['     ', '\t   ']) {
      input.pr.body = sample()
        .pr.body.replace(refs, marker + padding + refs)
        .replace('- **Before:', `${marker}${padding}**Before:`)
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
        '/pr: fill in Before',
      ])
    }
  }
})

test('only actual ordered item starts introduce declarations', () => {
  const refs = 'Closes #12. Part of #10.'
  const input = sample()
  for (const mark of ['.', ')']) {
    const items = `1${mark} Closes #12\n2${mark} Part of #10`
    input.pr.body = sample().pr.body.replace(refs, items)
    check(input, 0)
    for (const example of [
      `Prose\n2${mark} Closes #12\n3${mark} Part of #10`,
      `> Example\n2${mark} ${refs}`,
      `1${mark} Example\n   2${mark} Closes #12\n   3${mark} Part of #10`,
      `~~~\n${items}\n~~~`,
      `<!--\n${items}\n-->`,
    ]) {
      input.pr.body = sample().pr.body.replace(refs, example)
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
    }
  }
})

test('dedenting ends item-local quotes, spans and inline comments', () => {
  const refs = 'Closes #12. Part of #10.'
  const input = sample()
  for (const prefix of ['- ', '10. ']) {
    for (const [start, end] of [
      ['> Example', ''],
      ['Show `one', 'end`'],
      ['Note <!--', '-->'],
    ] as const) {
      input.pr.body = sample().pr.body.replace(
        refs,
        `${prefix}${start}\n${refs}\n${end}`,
      )
      check(input, 0)
    }
  }
})

test('list thematic breaks interrupt code spans at item-relative indentation', () => {
  const refs = 'Closes #12. Part of #10.'
  for (const prefix of ['- ', '10. ']) {
    const indent = ' '.repeat(prefix.length)
    for (const extra of [0, 3, 4]) {
      const input = sample()
      input.pr.body = input.pr.body.replace(
        refs,
        `${prefix}Show \`one\n${indent}${' '.repeat(extra)}---\n${indent}${refs}\n${indent}end\``,
      )
      if (extra < 4) check(input, 0)
      else
        assert.deepEqual(check(input).findings, [
          '/pr: declare Closes #12',
          '/pr: declare Part of #10',
        ])
    }
  }
})

test('escaped backticks are literal but paired backslashes still allow code examples', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  input.pr.body = sample().pr.body.replace(
    refs,
    'Show \\` in docs.\nCloses #12. Part of #10.\nShow \\` again.',
  )
  check(input, 0)
  input.pr.body = sample().pr.body.replace(
    refs,
    'Use `C:\\` here.\nCloses #12. Part of #10.\nThen run `check`.',
  )
  check(input, 0)
  for (const example of [
    'Show \\``code\nCloses #12. Part of #10.\nend` here.',
    'Show `code\\``\nCloses #12. Part of #10.\nend` here.',
    'Show `code\nCloses #12. Part of #10.\nend\\` here.',
    'Show \\\\`code\nCloses #12. Part of #10.\nend` here.',
    'Show `code\nCloses #12. Part of #10.\nend` here.\n> A quoted ` example.',
    'Show a literal ` here.\n> Closes #12. Part of #10.\n> End ` here.',
  ]) {
    input.pr.body = sample().pr.body.replace(refs, example)
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
})

test('a complete block comment cannot close a span around real references', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  for (const note of ['<!-- note ` -->', '   <!-- note -->\nMore ` text']) {
    input.pr.body = sample().pr.body.replace(
      refs,
      `Show \`a literal\n${refs}\n${note}`,
    )
    assert.equal(check(input, 0).semanticReview, 'required')
  }
})

test('a fence inside a closed comment cannot hide a later item comment tail', () => {
  const refs = 'Closes #12. Part of #10.'
  for (const fence of ['~~~', '```']) {
    const input = sample()
    for (const start of ['<!--\n', 'Overview\n<!--\n']) {
      const prefix = `${start}${fence}\n-->\n10. Example\n    <!-- note `
      input.pr.body = sample().pr.body.replace(refs, `${prefix}--> ${refs}`)
      check(input, 0)
      input.pr.body = sample().pr.body.replace(refs, `${prefix}${refs} -->`)
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
    }
  }
})

test('fence markers inside a comment do not hide its first terminator', () => {
  const input = sample()
  for (const end of ['~~~ -->', '~~~\n-->']) {
    input.pr.body = sample().pr.body.replace(
      'Closes #12. Part of #10.',
      `Overview\n<!--\n${end}\nCloses #12. Part of #10.\n~~~\n-->\n~~~`,
    )
    assert.equal(check(input, 0).semanticReview, 'required')
  }
})

test('later arrows outside a fenced example cannot change an earlier span', () => {
  const refs = 'Closes #12. Part of #10.'
  const input = sample()
  const body =
    input.pr.body.replace(refs, 'Overview') + '\nShow `a literal\n<!--\n'
  for (const fence of ['~~~', '```']) {
    for (const later of ['<!-- later -->', '-->', '~~~\n-->\n~~~']) {
      const example = `${fence}\n-->\n${fence}\n${later}`
      input.pr.body = `${body}end\` here.\n${refs}\n${example}`
      check(input, 0)
      input.pr.body = `${body}${refs}\nend\` here.\n${example}`
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
    }
    input.pr.body = `${body}end\` here.\n${refs}\n${fence}\n-->\n-->\n${fence}`
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
})

test('independent fence pairs after the terminator favor the complete comment', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  const start = 'Show `a literal\n<!--\nend` here.'
  for (const fence of ['~~~', '```']) {
    const wide = fence + fence[0]
    for (const inner of [fence, `${fence}text`, `${wide}text`]) {
      const before = `${start}\n${refs}\n${wide}`
      input.pr.body = sample().pr.body.replace(
        refs,
        `${before}\n-->\n${inner}\n${wide}`,
      )
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
      input.pr.body = sample().pr.body.replace(
        refs,
        `${before}\n${inner}\n-->\n${wide}`,
      )
      check(input, 0)
    }
    const example = `${fence}\n${refs}\n${fence}`
    input.pr.body =
      sample().pr.body.replace(refs, 'Overview') +
      `\n${start}\n${refs}\n${fence}\n--> -->\n${fence}`
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
    input.pr.body = sample().pr.body.replace(
      refs,
      `${start}\n${refs}\n${fence}\n-->\n${example}`,
    )
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
    input.pr.body = sample().pr.body.replace(
      refs,
      `${start}\n${fence}\n-->\n${refs}\n${example}`,
    )
    assert.equal(check(input, 0).semanticReview, 'required')
  }
})

test('a complete fence includes its info string in the matched-span tie-break', () => {
  const refs = 'Closes #12. Part of #10.'
  const start = `Show \`a literal\n<!--\nend\` here.\n${refs}`
  for (const fence of ['~~~', '```']) {
    const input = sample()
    const body = (text: string) =>
      sample().pr.body.replace(refs, 'Overview') + `\n${text}`
    const opener = `${fence} a --> b`
    input.pr.body = body(`${start}\n${opener}\nexample\n${fence}`)
    assert.equal(check(input, 0).semanticReview, 'required')
    for (const text of [
      `${start}\n${opener}`,
      `${start}\n${opener} --> c\n${fence}`,
      `${start}\n${opener}\n${fence}\n${fence}`,
      `<!--\n${refs}\n${opener}\n${fence}`,
    ]) {
      input.pr.body = body(text)
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
    }
    input.pr.body = body(`<!--\n${opener}\n${refs}\n${fence}`)
    check(input, 0)
  }
})

test('only a fence pair in the same quotation protects a sole terminator', () => {
  const refs = 'Closes #12. Part of #10.'
  const start = `Show \`a literal\n<!--\nend\` here.\n${refs}`
  const input = sample()
  for (const fence of ['~~~', '```']) {
    const body = (example: string) =>
      sample().pr.body.replace(refs, `${start}\n${example}`)
    for (const example of [
      `> ${fence}\n> -->\n> ${fence}`,
      `> > ${fence}\n> > -->\n> > ${fence}`,
      `>> ${fence}\n> > -->\n>> ${fence}`,
      `> ${fence} -->\n> ${fence}`,
      `${fence}\n-->\n> ${fence}\n${fence}`,
    ]) {
      input.pr.body = body(example)
      check(input, 0)
    }
    for (const example of [
      `> ${fence}\n> -->\n\n> ${fence}`,
      `> ${fence}\n> -->\nunmarked\n> ${fence}`,
      `> > ${fence}\n> > -->\n> ${fence}`,
      `> > ${fence}\n> > -->\n> text\n> > ${fence}`,
      `> ${fence}\n> > -->\n> ${fence}`,
      `> ${fence}\n> -->\n> ${fence}\n> ${fence}`,
      `> ${fence}\n> -->\n> ${refs}`,
    ]) {
      input.pr.body = body(example)
      assert.deepEqual(check(input).findings, [
        '/pr: declare Closes #12',
        '/pr: declare Part of #10',
      ])
    }
    input.pr.body = sample()
      .pr.body.replace(refs, `> ${fence}\n> ${refs}\n> ${fence}`)
      .replace('## Evidence', '> ## Evidence')
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
      '/pr: fill in Before',
      '/pr: fill in After',
    ])
  }
})

test('a sole comment terminator in a list example stays literal', () => {
  const refs = 'Closes #12. Part of #10.'
  for (const fence of ['~~~', '```']) {
    for (const start of [
      '- ',
      '1. Example\n    ',
      '> ## Title\n2. ',
      '\n    code\n2. ',
    ]) {
      const input = sample()
      input.pr.body = input.pr.body.replace(
        refs,
        `Show \`a literal\n<!--\nend\` here.\n${refs}\n${start}${fence}\n    -->\n    ${fence}`,
      )
      assert.equal(check(input, 0).semanticReview, 'required')
    }
  }
})

test('an ordinary fence owns bullet text inside it', () => {
  const refs = 'Closes #12. Part of #10.'
  const input = sample()
  // The sample's three-tick diagram cannot close a four-tick fence.
  for (const fence of ['~~~', '````']) {
    for (const content of ['- example\n  -->', '-->\n- example']) {
      input.pr.body = sample().pr.body.replace(
        refs,
        `Show \`a literal\n<!--\nend\` here.\n${refs}\n${fence}\n${content}\n  ${fence}`,
      )
      check(input, 0)
    }
  }
})

test('a noninitial number cannot interrupt prose to hide a comment end', () => {
  const refs = 'Closes #12. Part of #10.'
  for (const start of ['2.', '> Example\n2.', '> Example\n2)']) {
    const input = sample()
    input.pr.body = input.pr.body.replace(
      refs,
      `Show \`a literal\n<!--\nend\` here.\n${refs}\n${start} ~~~\n    -->\n    ~~~`,
    )
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
})

test('a backtick inside a block comment cannot expose its references', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  input.pr.body = sample().pr.body.replace(
    refs,
    `Show \`a literal\n<!-- note \`\n${refs}\n<!-- another marker\n-->`,
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
  input.pr.body = input.pr.body.replace('-->', `--> ${refs}`)
  check(input, 0)
  for (const end of ['-->', '> end -->', '~~~ -->', '~~~\n-->']) {
    input.pr.body = sample().pr.body.replace(
      refs,
      `Show \`a literal\n<!-- note \`\n${refs}\n${end}`,
    )
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
  input.pr.body = sample().pr.body.replace(
    refs,
    `Show \`a literal\n<!--\nend\` here.\n${refs}\n~~~\n-->\n~~~`,
  )
  assert.equal(check(input, 0).semanticReview, 'required')
  input.pr.body = sample().pr.body.replace(
    refs,
    `Overview\n<!--\n~~~\n-->\n~~~\n${refs}\n-->\n~~~`,
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
})

test('the whole paragraph determines whether a line starts a block comment', () => {
  const input = sample()
  const refs = 'Closes #12. Part of #10.'
  input.pr.body = sample().pr.body.replace(
    refs,
    `Show \`a literal\n<!--\nend\` here.\n${refs}`,
  )
  check(input, 0)
  for (const example of [
    `Show \`a literal\n<!--\nend\` here.\n${refs}\n-->`,
    `Show \`a literal\n<!--\n${refs}\nend\` here.`,
    `Unmatched \` here\n<!--\n${refs}\n\nend\` here.\n-->`,
    `Overview\n<!-- note -->\n    ${refs}`,
    `Overview\n<!-- note\n-->\n\t${refs}`,
  ]) {
    input.pr.body = sample().pr.body.replace(refs, example)
    assert.deepEqual(check(input).findings, [
      '/pr: declare Closes #12',
      '/pr: declare Part of #10',
    ])
  }
})

test('literal comment delimiters cannot hide real sections or expose fenced references', () => {
  const input = sample()
  input.pr.body = input.pr.body.replace('write → replay', '<!--')
  check(input, 0)
  input.pr.body = sample().pr.body.replace(
    '## Evidence',
    'Show `a literal\n<!--` here.\n## Evidence',
  )
  check(input, 0)
  input.pr.body = sample().pr.body.replace(
    'Closes #12. Part of #10.',
    'Show `an example\nCloses #12. Part of #10.\nend` here.',
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
  input.pr.body = sample().pr.body.replace(
    '## Evidence',
    '\n    <!--\n\n## Evidence',
  )
  check(input, 0)
  input.pr.body = sample()
    .pr.body.replace('Closes #12. Part of #10.', 'Use `<!--` here.')
    .replace('write → replay', '-->\nCloses #12. Part of #10.')
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
  input.pr.body = sample().pr.body.replace(
    'Closes #12. Part of #10.',
    '<!--\n~~~\nCloses #12. Part of #10.\n-->',
  )
  assert.deepEqual(check(input).findings, [
    '/pr: declare Closes #12',
    '/pr: declare Part of #10',
  ])
})
