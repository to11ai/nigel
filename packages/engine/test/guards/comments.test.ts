import { hash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { workMarkers } from '../helpers/docs.ts'
import { type Comment, commentsOf } from './comments.ts'
import baseline from './comments-baseline.json' with { type: 'json' }
import {
  engineRoot,
  filesUnder,
  repositoryRoot,
  type SourceFile,
} from './source.ts'

// Why: a comment that names an issue, marks work for another day or points to
// another place is true on the day it is written. It goes stale when the
// code moves on, and no test fails. See "Code" in AGENTS.md.

const numberRule = 'a comment holds the number of an issue or a pull request'
const linkRule = 'a comment holds a link to an issue or a pull request'
const markerRule = 'a comment holds a marker for later work'
const positionRule = 'a comment points by position and names nothing'
const lengthRule = 'a comment exceeds four lines'

// Why: the licence supplies the exact notice. A copyright line alone must
// not exempt the rest of a comment.
const notice = readFileSync(join(repositoryRoot, 'LICENSE'), 'utf8')
  .split('Copyright [yyyy] [name of copyright owner]')[1]
  ?.trim()
  .replace(/\s+/g, ' ')

// Why the first pattern asks what stands before the `#`: `api#12` is the
// reference to a task, which is nigel's own form, and a link can end in
// `#12-some-heading`.
const rules: ReadonlyArray<{
  readonly rule: string
  readonly patterns?: ReadonlyArray<RegExp>
  readonly check?: (
    run: readonly Comment[],
    lines: readonly string[],
  ) => boolean
  // What the author writes instead. The failure says it, so the fix is in
  // front of whoever reads the failure, a person or an agent.
  readonly fix: string
}> = [
  {
    rule: numberRule,
    fix: 'say what the code does, or name the section of the design that says why; the issue keeps the plan',
    patterns: [
      /(?<![\w&])#\d+(?![\w-])/g,
      /[\w.-]+\/[\w.-]+#\d+(?![\w-])/g,
      /\b(?:issues?|pull\s+requests?|prs?)\s+#?\d+\b/gi,
    ],
  },
  {
    rule: linkRule,
    fix: 'say what the code does, or name the section of the design that says why; the issue keeps the plan',
    patterns: [/\/(?:issues|pulls?|merge_requests)\/\d+/gi],
  },
  {
    rule: markerRule,
    fix: 'do the work now, or open an issue for it and let the comment say what the code does today',
    patterns: workMarkers,
  },
  {
    rule: lengthRule,
    fix: 'shorten the comment or have the exact longer explanation reviewed',
    check: (run, lines) => {
      if (run.length <= 4) return false
      const last = run.at(-1)
      if (
        run.length === 5 &&
        last &&
        last.block === undefined &&
        /^\s*\/\/\s*(?:@ts-expect-error(?:\s|$)|biome-ignore lint\/[\w/]+:\s+\S)/.test(
          lines[last.line - 1] ?? '',
        )
      )
        return false
      return (
        !/^Copyright \d{4}(?:[-–]\d{4})? \S/.test(run[0]?.text ?? '') ||
        run
          .slice(1)
          .map(({ text }) => text)
          .join(' ') !== notice
      )
    },
  },
  {
    rule: 'a comment repeats the declaration name',
    fix: 'remove the comment or explain the local constraint',
    check: ([first, second], lines) => {
      if (!first || second) return false
      let next = first.block?.lastLine ?? first.line
      let code = first.block?.after ?? ''
      if (first.trailing && !code.trim()) return false
      while (!code.trim() && next < lines.length) code = lines[next++] ?? ''
      const name =
        /^\s*(?:export\s+)?(?:async\s+)?(?:function|const|let|class|interface|type)\s+([\w$]+)/.exec(
          code,
        )?.[1]
      return name === first.text
    },
  },
  {
    // Why the pattern looks at the next word: "above the limit" and "below
    // a key" say where a value lies and point to no other comment.
    rule: positionRule,
    fix: 'name what the comment means: the function, the statement or the section',
    patterns: [
      /\b(?:as|see|described|mentioned|noted|explained|listed|shown|stated|defined|discussed)\s+(?:above|below)\b(?!\s+(?:(?:the|an?|its?|this|that|these|those|every|each|any|all)\b|\d))/gi,
    ],
  },
]

interface Fault {
  readonly line: number
  readonly rule: string
  readonly text: string
}

// Why: comments after separate statements are not a single explanation.
// The phrase rules still scan adjacent lines together, even after code.
function* groups(
  comments: readonly Comment[],
  mode: 'phrases' | { explanation: readonly string[] },
) {
  let run: Comment[] = []
  for (const comment of comments) {
    const last = run.at(-1)
    if (last) {
      let together = comment.line <= last.line + 1
      if (mode !== 'phrases') {
        together =
          comment.block !== undefined || last.block !== undefined
            ? last.block === comment.block
            : mode.explanation
                .slice(last.line - 1, comment.line)
                .every((line) => /^\s*(?:\/\/|--|#)/.test(line))
      }
      if (!together) {
        yield run
        run = []
      }
    }
    run.push(comment)
  }
  if (run.length) yield run
}

// The faults of the comments of one file. Comments on lines that follow each
// other are read as one text. Why: a comment that is wrapped can split a
// phrase of several words over two lines.
function faultsIn(
  comments: ReadonlyArray<Comment>,
  lines: string[],
  path: string,
  allowed?: Set<string>,
): Fault[] {
  const faults = new Map<string, Fault>()
  for (const run of groups(comments, { explanation: lines })) {
    const first = run[0]
    if (!first) continue
    for (const { rule, check } of rules) {
      if (!check?.(run, lines)) continue
      // Why: merged migrations cannot change. Each existing explanation gets
      // one length allowance for its file and text, not for an edit or copy.
      if (rule === lengthRule && allowed) {
        const contents = run.map(({ text }) => text).join('\n')
        const digest = hash('sha256', contents).slice(0, 24)
        if (allowed.delete(`${path} ${digest} ${first.text.slice(0, 40)}`))
          continue
      }
      faults.set(`${first.line}: ${rule}`, { ...first, rule })
    }
  }
  for (const run of groups(comments, 'phrases')) {
    const text = run.map((comment) => comment.text).join(' ')
    for (const { rule, patterns = [] } of rules) {
      for (const pattern of patterns) {
        for (const match of text.matchAll(pattern)) {
          // The comment in which the match begins.
          let end = 0
          const comment = run.find((comment) => {
            end += comment.text.length + 1
            return end > match.index
          })
          if (comment === undefined) continue
          faults.set(`${comment.line}: ${rule}`, { ...comment, rule })
        }
      }
    }
  }
  return [...faults.values()].sort((a, b) => a.line - b.line)
}

// The line of a failure: where the fault is, the rule, the text and the
// fix.
const failureOf = (path: string, { line, rule, text }: Fault): string =>
  `${path}:${line}: ${rule}: ${text} Fix: ${rules.find((entry) => entry.rule === rule)?.fix}.`

// Nothing when the guard does not know how this kind of file writes a
// comment.
function faultsOf(
  path: string,
  text: string,
  allowed?: Set<string>,
): Fault[] | undefined {
  const comments = commentsOf(path, text)
  return comments === undefined
    ? undefined
    : faultsIn(comments, text.split(/\r?\n/), path, allowed)
}

// A kind of file that the rule leaves out: JSON takes no comment, and a
// Markdown file is a document.
const withoutComments = /\.(?:json|mdx?)$/

const fromRoot = (path: string): SourceFile => ({
  path,
  text: readFileSync(join(repositoryRoot, path), 'utf8'),
})

// The code and the configuration: the source and the tests of the engine,
// with their fixtures and migrations, and the settings of the tools.
async function files(): Promise<SourceFile[]> {
  return [
    ...(await filesUnder(['src', 'test'])),
    {
      path: 'vitest.config.ts',
      text: readFileSync(join(engineRoot, 'vitest.config.ts'), 'utf8'),
    },
    fromRoot('pnpm-workspace.yaml'),
    ...readdirSync(join(repositoryRoot, '.github/workflows')).map((name) =>
      fromRoot(`.github/workflows/${name}`),
    ),
  ].filter((file) => !withoutComments.test(file.path))
}

test('no comment holds a number, a link, a marker or a bare pointer', async () => {
  const found: string[] = []
  const allowed = new Set(baseline)
  const read = await files()
  for (const file of read) {
    const faults = faultsOf(file.path, file.text, allowed)
    if (faults === undefined) {
      found.push(`${file.path}: the guard cannot read this kind of file`)
      continue
    }
    for (const fault of faults) found.push(failureOf(file.path, fault))
  }
  expect(found).toEqual([])
  expect(
    [...allowed],
    'Remove unused entries from comments-baseline.json',
  ).toEqual([])
  // Why: a folder that is not there has no files, and a guard that reads no
  // file passes.
  expect(read.map((file) => file.path)).toEqual(
    expect.arrayContaining([
      'src/store/migrations/0001_migrations.sql',
      'test/guards/comments.test.ts',
      'test/fixtures/issue-to-pr/project.yaml',
      '.github/workflows/check.yml',
    ]),
  )
})

// The guard is only as good as its reader and its patterns, so both have
// tests too.

const read = (path: string, text: string) =>
  commentsOf(path, text)?.map((comment) => [comment.line, comment.text])

describe('the guard reads the comments of TypeScript', () => {
  test.each<[string, string, Array<[number, string]>]>([
    ['a comment on its own line', '// one\nconst a = 1\n', [[1, 'one']]],
    ['a comment behind code', 'const a = 1 // one\n', [[1, 'one']]],
    [
      'a comment of several lines',
      '/**\n * one\n * two\n */\nconst a = 1\n',
      [
        [2, 'one'],
        [3, 'two'],
      ],
    ],
    [
      'two comments in one line',
      'f(/* one */ a, /* two */ b)\n',
      [
        [1, 'one'],
        [1, 'two'],
      ],
    ],
    ['a line without text', '//\n// one\n//\n', [[2, 'one']]],
    [
      'a comment inside a comment',
      '/* // one */ // two\n',
      [
        [1, '// one'],
        [1, 'two'],
      ],
    ],
    [
      'a string that holds the mark of a comment',
      'const a = \'http://a\' // one\nconst b = "/* no */"\n',
      [[1, 'one']],
    ],
    [
      'a quote inside a string',
      'const a = \'it\\\'s // no\' // one\nconst b = "\\" // no" // two\n',
      [
        [1, 'one'],
        [2, 'two'],
      ],
    ],
    [
      'a template',
      `const a = \`// no\n/* no */ \${b /* one */} // no\`\n// two\n`,
      [
        [2, 'one'],
        [3, 'two'],
      ],
    ],
    [
      'a template inside a template',
      `const a = \`\${b ? \`// no \${c}\` : \`}\`} // no\` // one\n`,
      [[1, 'one']],
    ],
    [
      'braces inside a template',
      `const a = \`\${f({ b: { c } })} // no\` // one\n`,
      [[1, 'one']],
    ],
    [
      'a pattern that holds the mark of a comment',
      'const a = /\\/\\// // one\nconst b = /[/*]/ // two\nconst c = /["\']/g // three\n',
      [
        [1, 'one'],
        [2, 'two'],
        [3, 'three'],
      ],
    ],
    [
      'a pattern after a keyword',
      'if (a) return /"/.test(b) // one\n',
      [[1, 'one']],
    ],
    [
      'a division',
      'const a = b / c // one\nconst d = (b + c) / 2 / e // two\nconst f = g[0] / 2 // three\n',
      [
        [1, 'one'],
        [2, 'two'],
        [3, 'three'],
      ],
    ],
  ])('%s', (_name, text, expected) => {
    expect(read('example.ts', text)).toEqual(expected)
  })
})

describe('the guard reads the comments of SQL', () => {
  test.each<[string, string, Array<[number, string]>]>([
    [
      'a comment on its own line and behind a statement',
      '-- one\nselect 1; -- two\n',
      [
        [1, 'one'],
        [2, 'two'],
      ],
    ],
    [
      'a text that holds the mark of a comment',
      "select '-- no', 'it''s -- no', '/* no */' -- one\n",
      [[1, 'one']],
    ],
    ['a quoted name', 'select 1 as "a -- no" -- one\n', [[1, 'one']]],
    [
      'a comment of several lines with one inside it',
      '/* one\n   /* two */\n   three */\nselect 1 -- four\n',
      [
        [1, 'one'],
        [2, '/* two */'],
        [3, 'three'],
        [4, 'four'],
      ],
    ],
    [
      'the body of a function',
      'create function f() returns int as $$\n  -- one\n  select 1 -- two\n$$ language sql;\n',
      [
        [2, 'one'],
        [3, 'two'],
      ],
    ],
    [
      'an escape string that holds an escaped quote',
      "select E'can\\'t -- no', e'\\\\' -- one\n",
      [[1, 'one']],
    ],
    [
      'a text in dollar quotes, and the body of a block',
      'select $$-- no$$, $t$/* no */$t$; -- one\ndo $$ begin -- two\nend $$;\n',
      [
        [1, 'one'],
        [2, 'two'],
      ],
    ],
    [
      'a comment between `as` and the body of a function',
      'create function f() returns int as /* one */ $$\n  -- two\n  select 1\n$$ language sql;\n',
      [
        [1, 'one'],
        [2, 'two'],
      ],
    ],
    [
      'a text in dollar quotes that holds an apostrophe',
      "comment on table t is $note$it's -- no$note$;\n-- one\nselect $1 -- two\n",
      [
        [2, 'one'],
        [3, 'two'],
      ],
    ],
  ])('%s', (_name, text, expected) => {
    expect(read('example.sql', text)).toEqual(expected)
  })
})

describe('the guard reads the comments of YAML', () => {
  test.each<[string, string, Array<[number, string]>]>([
    [
      'a comment on its own line and behind a value',
      '# one\nname: api # two\n',
      [
        [1, 'one'],
        [2, 'two'],
      ],
    ],
    [
      'a value that holds the mark of a comment',
      'url: https://example.com/#top\nname: \'a # no\' # one\ntitle: "b \\" # no" # two\n',
      [
        [2, 'one'],
        [3, 'two'],
      ],
    ],
    [
      'an apostrophe inside a word',
      "run: echo it's done # one\n",
      [[1, 'one']],
    ],
    [
      'a value of several lines',
      'prompt: |\n  # Steps\n  Read the issue. # no\n\n  # TODO: no\nname: api # one\n',
      [[6, 'one']],
    ],
    [
      'a folded value in a list, with a comment behind its first line',
      'stages:\n  - prompt: >- # one\n      # no\n    agent: planner # two\n',
      [
        [2, 'one'],
        [4, 'two'],
      ],
    ],
    [
      'the script of a workflow',
      '      - run: |\n          # one\n          pnpm check # two\n      - run: pnpm test # three\n',
      [
        [2, 'one'],
        [3, 'two'],
        [4, 'three'],
      ],
    ],
    [
      'a comment behind a value of several lines, deeper than its key',
      'prompt: |\n    text\n  # one\nname: api\n',
      [[3, 'one']],
    ],
    [
      'a value of several lines that sets its own indentation',
      'prompt: |2\n    # no\n  text\n# one\n',
      [[4, 'one']],
    ],
    [
      'a script whose key has a space before the colon',
      '      - run : |\n          # one\n          pnpm check\n',
      [[2, 'one']],
    ],
    [
      'a script with quoted texts side by side',
      "steps:\n  - run: |\n      echo 'a'' # no' # one\n      echo it's # no'\n      echo \\# no # two\n",
      [
        [3, 'one'],
        [5, 'two'],
      ],
    ],
    [
      'a comment after an operator of a script',
      'run: |\n  pnpm check;# one\n  ls |# two\n  (true)# three\n  echo a#no\n  echo \\;#no \\ #no\n',
      [
        [2, 'one'],
        [3, 'two'],
        [4, 'three'],
      ],
    ],
    [
      'the script of a quoted key',
      '- \'run\': |\n    # one\n- "run": |\n    # two\n',
      [
        [2, 'one'],
        [4, 'two'],
      ],
    ],
    [
      'a script with a quoted text of several lines',
      'run: |\n  echo "a\n  # no" # one\n  pnpm check # two\n',
      [
        [3, 'one'],
        [4, 'two'],
      ],
    ],
    [
      'a heredoc whose word stands with a space after it, and one with tabs before it',
      'steps:\n  - run: |\n      cat <<EOF\n      EOF \n      # no\n      EOF\n      cat <<-END\n      \t\tEND\n      pnpm check # one\n',
      [[9, 'one']],
    ],
    [
      'a heredoc whose command goes on after a backslash',
      'run: |\n  cat <<EOF \\\n    > a.md # one\n  # no\n  EOF\n  pnpm check # two\n',
      [
        [3, 'one'],
        [6, 'two'],
      ],
    ],
    [
      'a heredoc whose command goes on in a quote',
      'run: |\n  cat <<EOF "a\n  b # no" # one\n  # no\n  EOF\n  pnpm check # two\n',
      [
        [3, 'one'],
        [6, 'two'],
      ],
    ],
    [
      'a heredoc inside a command substitution, and one before it',
      'run: |\n  x=$(cat <<EOF\n  # no\n  EOF\n  )\n  cat <<EOF $(echo\n  ) # one\n  # no\n  EOF\n  pnpm check # two\n',
      [
        [7, 'one'],
        [10, 'two'],
      ],
    ],
    [
      'a heredoc inside a command substitution while another one waits',
      'run: |\n  cat <<OUTER $(cat <<INNER\n  # no\n  INNER\n  ) # one\n  # no\n  OUTER\n  pnpm check # two\n',
      [
        [5, 'one'],
        [8, 'two'],
      ],
    ],
    [
      'a heredoc whose word holds a dot',
      'run: |\n  cat <<EOF.json\n  # no\n  EOF.json\n  pnpm check # one\n',
      [[5, 'one']],
    ],
    [
      'a word that goes on after a backslash at the end of a line',
      'steps:\n  - run: |\n      echo a\\\n      # no\n      echo b \\\n        # one\n',
      [[6, 'one']],
    ],
    [
      'a script with heredocs',
      "run: |\n  cat <<'EOF' > a.md # one\n  # no\n  EOF\n  cat <<-END\n  # no\n  END\n  echo $((1<<2)) $((n<<x)) # two\n  cat <<< b\n  pnpm check # three\n",
      [
        [2, 'one'],
        [8, 'two'],
        [10, 'three'],
      ],
    ],
    [
      'a quoted value of several lines',
      'description: "a\n  # no"\nname: api # one\n',
      [[3, 'one']],
    ],
    [
      'a comment inside a map in braces',
      'budget: { tokens: 5, # one\n  duration: 6h }\n',
      [[1, 'one']],
    ],
    [
      'an action with its version',
      '      - uses: actions/checkout@3d3c42e # v7.0.1\n',
      [[1, 'v7.0.1']],
    ],
  ])('%s', (_name, text, expected) => {
    expect(read('example.yaml', text)).toEqual(expected)
    expect(read('example.yml', text)).toEqual(expected)
  })
})

test('the guard does not guess how an unknown kind of file writes a comment', () => {
  expect(commentsOf('agents/builder.md', '# Builder\n')).toBeUndefined()
  expect(faultsOf('script.sh', '# see #12\n')).toBeUndefined()
})

// A text as a comment of TypeScript, line by line.
const comment = (text: string): string =>
  `${text
    .split('\n')
    .map((line) => `// ${line}`)
    .join('\n')}\n`

const broken = (text: string): ReadonlyArray<string> =>
  faultsOf('example.ts', comment(text))?.map((fault) => fault.rule) ?? []

test('the guard refuses each form of the number of an issue or a pull request', () => {
  const texts = [
    'The checks of names and types (#65) read it.',
    'see #12',
    '#7: the two writers',
    'Closes acme/api#12.',
    'a fault of the library: effect-ts/effect#5123',
    'see issue 12',
    'Issue #12 has the reason.',
    'the issues 12 and 13',
    'fixed in PR 34',
    'pull request 34 changed the order',
    'the reason stands in pull\nrequest 34',
  ]
  const missed = texts.filter((text) => !broken(text).includes(numberRule))
  expect(missed).toEqual([])
})

test('the guard refuses each form of a link to an issue or a pull request', () => {
  const texts = [
    'https://github.com/acme/api/issues/12',
    'see github.com/acme/api/pull/34',
    'https://github.com/acme/api/pull/34#discussion_r1',
    'https://gitlab.com/acme/api/-/merge_requests/5',
    'https://gitlab.com/acme/api/-/issues/5',
  ]
  const missed = texts.filter((text) => !broken(text).includes(linkRule))
  expect(missed).toEqual([])
})

test('the guard refuses each marker for later work', () => {
  const texts = [
    'TODO: take the empty list',
    'TODO(alice): take the empty list',
    'FIXME this leaks a connection',
    'HACK: the library reads the wrong field',
    'XXX',
    '@todo take the empty list',
  ]
  const missed = texts.filter((text) => !broken(text).includes(markerRule))
  expect(missed).toEqual([])
})

test('the guard refuses each pointer that names nothing', () => {
  const texts = [
    'Live time, as above.',
    'Live time, as above. The pool holds 10 connections.',
    'See above.',
    'see below',
    'The same as above, with one more connection',
    'As described above, the pool is small.',
    'as mentioned below:',
    'Live time, as\nabove.',
    'It works as shown above then.',
    'as noted below anyway',
  ]
  const missed = texts.filter((text) => !broken(text).includes(positionRule))
  expect(missed).toEqual([])
})

test('a comment cannot just repeat the next declaration', () => {
  const text = [
    '// Why: a retry must reuse the original request.',
    'const request = read()',
    '// sendRequest',
    'export async function sendRequest() {}',
    '/**',
    ' * readReply',
    ' */',
    'function readReply() {}',
    '// message',
    '',
    'const message = readReply()',
    '/* Result */ export type Result = string',
    '/* other */ log(message)',
    'const other = read()',
    'log(message) // reply',
    'const reply = read()',
    'log(reply) /* response */',
    '',
    'const response = read()',
  ].join('\n')
  const faults = faultsOf('example.ts', text) ?? []
  expect(faults.map((fault) => failureOf('example.ts', fault))).toEqual([
    'example.ts:3: a comment repeats the declaration name: sendRequest Fix: remove the comment or explain the local constraint.',
    'example.ts:6: a comment repeats the declaration name: readReply Fix: remove the comment or explain the local constraint.',
    'example.ts:9: a comment repeats the declaration name: message Fix: remove the comment or explain the local constraint.',
    'example.ts:12: a comment repeats the declaration name: Result Fix: remove the comment or explain the local constraint.',
  ])
})

test('a fifth line needs an exception, not just a Why prefix', () => {
  const four =
    'Why: an empty reply\ndoes not prove\nthe request failed\nbefore delivery.'
  expect(broken(four)).toEqual([])
  const five = `${four}\nNever retry automatically.`
  expect(broken(`${four}\n\nNever retry automatically.`)).toEqual([lengthRule])
  const text = `const id = 1\n${comment(five)}`
  const faults = faultsOf('example.ts', text) ?? []
  expect(faults.map((fault) => failureOf('example.ts', fault))).toEqual([
    'example.ts:2: a comment exceeds four lines: Why: an empty reply Fix: shorten the comment or have the exact longer explanation reviewed.',
  ])
  expect(faultsOf('example.sql', `/*\n${five}\n*/`)).toHaveLength(1)
  expect(faultsOf('example.ts', 'f() // separate call\n'.repeat(5))).toEqual([])
  const allowed = new Set([
    'example.ts 25c57e7b99045ec72814d16e Why: an empty reply',
  ])
  expect(faultsOf('other.ts', text, allowed)).toHaveLength(1)
  expect(
    faultsOf('example.ts', text.replace('Never', 'Always'), allowed),
  ).toHaveLength(1)
  expect(faultsOf('example.ts', text, allowed)).toEqual([])
  expect(faultsOf('example.ts', text, allowed)).toHaveLength(1)
})

test('only the legal notice or directive itself is exempt from length', () => {
  const notice = [
    'Copyright 2026 Acme',
    'Licensed under the Apache License, Version 2.0 (the "License");',
    'you may not use this file except in compliance with the License.',
    'You may obtain a copy of the License at',
    'http://www.apache.org/licenses/LICENSE-2.0',
    'Unless required by applicable law or agreed to in writing, software',
    'distributed under the License is distributed on an "AS IS" BASIS,',
    'WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.',
    'See the License for the specific language governing permissions and',
    'limitations under the License.',
  ].join('\n')
  const reason =
    'Why: check callers\nthat pass a name\nthe schema does\nnot permit.'
  const directive = '@ts-expect-error Invalid field'
  expect.soft(broken(notice)).toEqual([])
  expect.soft(broken(notice.replace('\nUnless', '\n\nUnless'))).toEqual([])
  const range = notice.replace('2026', '2024-2026')
  expect.soft(broken(range)).toEqual([])
  expect(broken(range.replace('Version 2.0', 'Version 1.0'))).toEqual([
    lengthRule,
  ])
  expect(broken(`${notice}\nExtra commentary.`)).toEqual([lengthRule])
  expect.soft(broken(`${reason}\n${directive}`)).toEqual([])
  const block = `/*\n${reason}\n// ${directive}\n*/`
  expect(faultsOf('example.ts', block)).toMatchObject([
    { line: 2, rule: lengthRule },
  ])
  expect
    .soft(
      broken(
        `${reason}\nbiome-ignore lint/suspicious/noExplicitAny: accepts any function`,
      ),
    )
    .toEqual([])
  expect(broken(`${reason}\nbiome-ignore the next line`)).toEqual([lengthRule])
  expect(broken(`${reason}\nOne more line.\n${directive}`)).toEqual([
    lengthRule,
  ])
  expect(broken(`Copyright 2026 Acme\n${reason}`)).toEqual([lengthRule])
  expect(broken(`${reason}\n${directive} TODO`)).toEqual([markerRule])
})

test('the guard allows a comment that only looks like a forbidden one', () => {
  const texts = [
    'the task api#12',
    '`issue-to-pr#1` is the first task of the project',
    'see docs/design/implementation.md#the-database-in-01',
    'see implementation.md#01-the-database',
    'the 12 issues of a file',
    'an issue of the definition, 12 lines long',
    'the folder issues/ of the fixture',
    'see https://www.postgresql.org/docs/current/explicit-locking.html',
    'https://example.com/acme/api/changes/1',
    'the todo list of the agent',
    'a hacked value',
    'the nearest key above it that the file holds',
    'Stops counting above the limit.',
    'It is the same as above the limit.',
    'Why: another run can apply the file between the read above and the write',
    'an install takes without touching the rules above.',
    'Nothing is known below a key that is not written as a name.',
    'It has no function above, and so it reads none.',
  ]
  const refused = texts.filter((text) => broken(text).length > 0)
  expect(refused).toEqual([])
})

test('the guard reads comments only', () => {
  const code = [
    "const title = 'closes #12'\n",
    'const body = `see #12, as above. TODO`\n',
    'const pattern = /TODO #12/\n',
  ]
  expect(code.flatMap((text) => faultsOf('example.ts', text))).toEqual([])
  expect(
    faultsOf('example.sql', "insert into notes values ('see #12');\n"),
  ).toEqual([])
  expect(faultsOf('example.yaml', "title: 'TODO #12'\n")).toEqual([])
})

test('a failure names the line in which the fault begins, and the fix', () => {
  const text =
    'const a = 1\n// fine\n\n// the reason stands in pull\n// request 34\n'
  const faults = faultsOf('example.ts', text) ?? []
  expect(faults).toEqual([
    { line: 4, rule: numberRule, text: 'the reason stands in pull' },
  ])
  expect(faults.map((fault) => failureOf('example.ts', fault))).toEqual([
    `example.ts:4: ${numberRule}: the reason stands in pull Fix: say what the code does, or name the section of the design that says why; the issue keeps the plan.`,
  ])
})
