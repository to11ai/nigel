import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { parse } from 'yaml'
import { observe } from '../../../../scripts/eligibility.ts'
import {
  connection,
  evidence,
  page,
  url,
} from '../../../../scripts/fixtures/proposal.ts'
import { repositoryRoot } from './source.ts'

// Continuous integration installs exactly what the lock file names, adds or
// updates no package, and takes actions pinned to full commit hashes: see
// "Installs" in docs/operations/dependencies.md.

interface Line {
  readonly number: number
  readonly text: string
  // Inside a block scalar (`run: |`), where the text is a script, not YAML.
  readonly inBlock: boolean
}

// The install guard reads a workflow line by line. It tells YAML lines
// from the lines of a block scalar. The checks
// refuse a line that they cannot read with confidence rather than pass it.
const readLines = (text: string): ReadonlyArray<Line> => {
  const lines: Array<Line> = []
  let blockColumn: number | undefined
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.replace(/\r$/, '')
    const indent = line.length - line.trimStart().length
    if (
      blockColumn !== undefined &&
      (line.trim() === '' || indent > blockColumn)
    ) {
      lines.push({ number: index + 1, text: line, inBlock: true })
      continue
    }
    blockColumn = undefined
    lines.push({ number: index + 1, text: line, inBlock: false })
    const block =
      /^(\s*)(-\s+)?([^\s#'"][^:#]*:\s+)?[|>][-+0-9]*\s*(?:#.*)?$/.exec(line)
    if (block !== null) {
      const [, spaces = '', dash = '', key] = block
      blockColumn = spaces.length + (key === undefined ? 0 : dash.length)
    }
  }
  return lines
}

const pinnedAction = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/

const frozenRule = 'pnpm install must have --frozen-lockfile'
const addsRule = 'no step adds or updates a package'
const settingsRule =
  'no step changes the settings of pnpm; they stand in pnpm-workspace.yaml'

// The options that an install may take. Any other option can change what is
// installed or run, such as --allow-build or --config.<setting>.
const installOptions = ['--frozen-lockfile', '--prefer-offline', '--offline']

// Commands that add, update or fetch a package that the lock file does not
// fix. Only `pnpm install --frozen-lockfile` installs.
const pnpmAdds = ['add', 'update', 'up', 'upgrade', 'dlx']
const pnpmInstalls = ['install', 'i']
const npmInstalls = [
  ...['install', 'i', 'in', 'ins', 'inst', 'insta', 'instal', 'isntall'],
  ...['add', 'ci', 'install-test', 'it', 'install-ci-test', 'cit'],
  ...['update', 'up', 'upgrade', 'udpate', 'exec', 'x'],
]
const bunInstalls = ['add', 'a', 'install', 'i', 'update', 'upgrade', 'x']
const runners = ['npx', 'pnpx', 'bunx', 'yarn']
// Options of pnpm that take a value, so that the value is not a command.
const pnpmValueOptions = ['--filter', '-F', '-C', '--dir']

const nonOptions = (words: ReadonlyArray<string>): ReadonlyArray<string> =>
  words.filter(
    (word, index) =>
      !word.startsWith('-') &&
      !pnpmValueOptions.includes(words[index - 1] ?? ''),
  )

// The words that can be the command of a program: the first word that is no
// option and no value of one. An option that the guard does not know can take
// the next word as its value, as `--loglevel error` does, so the word after
// that one can be the command too. `rest` holds the words behind the command.
const commandsOf = (
  args: ReadonlyArray<string>,
): ReadonlyArray<{
  readonly command: string
  readonly rest: ReadonlyArray<string>
}> => {
  const found: Array<{ command: string; rest: ReadonlyArray<string> }> = []
  for (const [index, word] of args.entries()) {
    const before = args[index - 1] ?? ''
    if (word.startsWith('-') || pnpmValueOptions.includes(before)) continue
    found.push({ command: word, rest: nonOptions(args.slice(index + 1)) })
    const canBeValue =
      before.startsWith('-') &&
      !before.includes('=') &&
      !installOptions.includes(before)
    if (!canBeValue) break
  }
  return found
}

// The rules that one command breaks. `script` is the command as written;
// `code` is the same command without its shell comment.
const commandViolations = (written: string): ReadonlyArray<string> => {
  const found = new Set<string>()
  // Quotes of YAML or of the shell do not change the words of a command, so
  // they are read as spaces.
  const script = written.replace(/['"]/g, ' ')
  const code = script.replace(/(^|\s)#.*$/, '')
  const segments = (text: string) =>
    text.split(/&&|\|\||\$\(|[;|&()`]/).map((segment) =>
      segment
        .trim()
        .split(/\s+/)
        // `--filter=x` is read as `--filter x`. A quoted value leaves
        // `--filter=` with the value as the next word.
        .flatMap((word) => {
          const option = /^(--filter|--dir)=(.*)$/.exec(word)
          return option === null
            ? [word]
            : [option[1] ?? '', option[2] ?? ''].filter((part) => part !== '')
        }),
    )
  // Each program in the command, by its name, with the words after it.
  const programs = (text: string) =>
    segments(text).flatMap((words) =>
      words.flatMap((word, index) => {
        const name = word.replace(/^.*\//, '')
        return ['pnpm', 'npm', 'bun', ...runners].includes(name)
          ? [{ name, args: words.slice(index + 1) }]
          : []
      }),
    )
  // pnpm reads its settings from these variables too.
  if (/\b(?:pnpm|npm)_config_/i.test(code)) found.add(settingsRule)
  for (const { name, args } of programs(script)) {
    if (name === 'pnpm' && args.some((arg) => arg.startsWith('--config.'))) {
      found.add(settingsRule)
    }
    const isOneOf = (list: ReadonlyArray<string>) =>
      commandsOf(args).some(({ command }) => list.includes(command))
    // `config` and `set` write the settings of pnpm, also to the workspace.
    if (
      (name === 'pnpm' || name === 'npm') &&
      isOneOf(['config', 'c', 'set'])
    ) {
      found.add(settingsRule)
    }
    if (
      runners.includes(name) ||
      (name === 'pnpm' && isOneOf(pnpmAdds)) ||
      (name === 'npm' && isOneOf(npmInstalls)) ||
      (name === 'bun' && isOneOf(bunInstalls))
    ) {
      found.add(addsRule)
    }
  }
  for (const { name, args } of programs(code)) {
    const install =
      name === 'pnpm'
        ? commandsOf(args).find(({ command }) => pnpmInstalls.includes(command))
        : undefined
    if (install === undefined) continue
    if (install.rest.length > 0) found.add(addsRule)
    // The options of the install, without a word that an option before it
    // takes as its value, as --filter takes the next word.
    const options = args.filter(
      (arg, index) =>
        arg.startsWith('-') &&
        !pnpmValueOptions.includes(args[index - 1] ?? ''),
    )
    const frozenForms = /^--(?:no-)?frozen-lockfile(?:=.*)?$/
    if (
      options.some(
        (option) =>
          !frozenForms.test(option) &&
          !installOptions.includes(option) &&
          !pnpmValueOptions.includes(option),
      )
    ) {
      found.add(settingsRule)
    }
    if (
      !options.includes('--frozen-lockfile') ||
      options.some(
        (option) => frozenForms.test(option) && option !== '--frozen-lockfile',
      )
    ) {
      found.add(frozenRule)
    }
  }
  return [...found]
}

// A command that a backslash continues on the next line is read as one.
// The shell ends a comment at the end of its line, so a backslash in a
// comment continues nothing. A `#` after a space can also stand inside
// quotes, where it starts no comment. `afterComment` says which of the two
// such a line is read as, and the guard checks both readings.
const commands = (
  lines: ReadonlyArray<Line>,
  afterComment: boolean,
): ReadonlyArray<{ readonly number: number; readonly text: string }> => {
  const result: Array<{ number: number; text: string }> = []
  let open: { number: number; text: string } | undefined
  for (const { number, text } of lines) {
    const current = open ?? { number, text: '' }
    current.text = `${current.text} ${text.replace(/\\$/, '')}`
    if (text.endsWith('\\') && (afterComment || !/(^|\s)#/.test(text))) {
      open = current
    } else {
      result.push(current)
      open = undefined
    }
  }
  if (open !== undefined) result.push(open)
  return result
}

// The lines of each list item: its `- ` line and the lines below it that are
// indented deeper. A step of a job is such an item.
const items = (
  lines: ReadonlyArray<Line>,
): ReadonlyArray<ReadonlyArray<Line>> => {
  const result: Array<Array<Line>> = []
  let open: { readonly column: number; readonly lines: Array<Line> } | undefined
  for (const line of lines) {
    const indent = line.text.length - line.text.trimStart().length
    const inside =
      open !== undefined &&
      (line.inBlock || line.text.trim() === '' || indent > open.column)
    if (inside) {
      open?.lines.push(line)
    } else if (/^\s*-(\s|$)/.test(line.text)) {
      open = { column: indent, lines: [line] }
      result.push(open.lines)
    } else {
      open = undefined
    }
  }
  return result
}

// The inputs of pnpm/action-setup that choose another pnpm than the one that
// `packageManager` in the root package.json names. GitHub turns the name of
// an input into capitals, so `Version` names the same input.
const pnpmSetupInputs = /(?<![\w-])(version|package_json_file)['"]?\s*:/i

const workflowViolations = (text: string): ReadonlyArray<string> => {
  const violations: Array<string> = []
  const lines = readLines(text)
  for (const item of items(lines)) {
    const yaml = item
      .filter(({ inBlock }) => !inBlock)
      .map(({ number, text }) => ({ number, text: text.replace(/\s#.*$/, '') }))
    if (!yaml.some(({ text }) => /pnpm\/action-setup/i.test(text))) continue
    for (const { number, text: line } of yaml) {
      const input = pnpmSetupInputs.exec(line)?.[1]
      if (input !== undefined) {
        violations.push(
          `line ${number}: pnpm/action-setup must not take the input ${input.toLowerCase()}: packageManager in the root package.json names the version of pnpm`,
        )
      }
    }
  }
  const found = new Set<string>()
  for (const reading of [commands(lines, true), commands(lines, false)]) {
    for (const { number, text: command } of reading) {
      for (const rule of commandViolations(command)) {
        found.add(`line ${number}: ${rule}`)
      }
    }
  }
  violations.push(...found)
  for (const { number, text: line, inBlock } of lines) {
    if (
      !inBlock &&
      /\brun_install\b/.test(line) &&
      !/^\s*run_install:\s+false(?:\s+#.*)?$/.test(line)
    ) {
      violations.push(
        `line ${number}: pnpm/action-setup must not install (run_install); the install is a step with --frozen-lockfile`,
      )
    }
    if (inBlock || !/\buses['"]?\s*:/.test(line)) continue
    const uses =
      /^\s*(?:-\s+)?uses:\s+(?:'([^']*)'|"([^"]*)"|([^\s'"#]+))(?:\s+#.*)?$/.exec(
        line,
      )
    if (uses === null) {
      violations.push(`line ${number}: cannot read this "uses" with confidence`)
      continue
    }
    const action = uses[1] ?? uses[2] ?? uses[3] ?? ''
    if (!pinnedAction.test(action)) {
      violations.push(
        `line ${number}: an action must be named by a full 40-character commit hash: ${action}`,
      )
    }
  }
  return violations
}

const hash = '3d3c42e5aac5ba805825da76410c181273ba90b1'

const valid = `name: check

on:
  pull_request:
  push:
    branches: [main]

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@${hash} # v7.0.1
        with:
          persist-credentials: false
      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115
      - name: Set up Node.js
        uses: 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1'
        with:
          node-version: 24
      - run: pnpm install --frozen-lockfile
      - run: pnpm check
`

describe('the matcher for workflows', () => {
  test('lets the workflow of nigel pass', () => {
    expect(workflowViolations(valid)).toEqual([])
  })

  test.each([
    ['a tag', 'actions/checkout@v7'],
    ['a branch', 'actions/checkout@main'],
    ['a short hash', 'actions/checkout@3d3c42e'],
    ['a hash in capitals', `actions/checkout@${hash.toUpperCase()}`],
    ['no version', 'actions/checkout'],
    ['a container', 'docker://alpine:3.22'],
    ['a local action', './.github/actions/setup'],
  ])('refuses an action named by %s', (_, action) => {
    const text = valid.replace(`actions/checkout@${hash}`, action)
    expect(workflowViolations(text)).toEqual([
      `line 12: an action must be named by a full 40-character commit hash: ${action}`,
    ])
  })

  const frozen = 'pnpm install must have --frozen-lockfile'
  const adds = 'no step adds or updates a package'
  const settings =
    'no step changes the settings of pnpm; they stand in pnpm-workspace.yaml'

  test.each([
    "'pnpm install --frozen-lockfile'",
    '"pnpm install --frozen-lockfile"',
    'pnpm i --frozen-lockfile',
    'pnpm --frozen-lockfile install',
    'CI=1 pnpm install --frozen-lockfile --prefer-offline',
    'pnpm install --frozen-lockfile && pnpm check',
    'pnpm check',
    'pnpm --filter @nigel/engine test',
    'pnpm install --frozen-lockfile --filter=@nigel/engine',
    'pnpm install --frozen-lockfile --filter="@nigel/engine"',
    'pnpm install --frozen-lockfile --dir=packages/engine',
  ])('lets "%s" pass', (command) => {
    const text = valid.replace('pnpm install --frozen-lockfile', command)
    expect(workflowViolations(text)).toEqual([])
  })

  test.each([
    ['pnpm install', frozen],
    ["'pnpm install'", frozen],
    ['"pnpm install"', frozen],
    ["'pnpm' install", frozen],
    ["'pnpm add left-pad'", adds],
    ['"pnpm add" left-pad', adds],
    ['pnpm i', frozen],
    ['pnpm install --no-frozen-lockfile', frozen],
    ['pnpm install --frozen-lockfile=false', frozen],
    ['pnpm install # --frozen-lockfile', frozen],
    ['pnpm check && pnpm install', frozen],
    ['pnpm add left-pad', adds],
    ['pnpm add -D left-pad', adds],
    ['pnpm --filter @nigel/engine add left-pad', adds],
    ['pnpm update', adds],
    ['pnpm up --latest', adds],
    ['pnpm upgrade', adds],
    ['pnpm dlx create-acme', adds],
    ['pnpx create-acme', adds],
    ['pnpm install --frozen-lockfile left-pad', adds],
    ['npm install', adds],
    ['npm i left-pad', adds],
    ['npm ci', adds],
    ['npm update', adds],
    ['npx create-acme', adds],
    ['yarn', adds],
    ['yarn add left-pad', adds],
    ['bun add left-pad', adds],
    ['bun install', adds],
    ['bunx create-acme', adds],
    ['echo " #" && pnpm add left-pad', adds],
    ['pnpm install --frozen-lockfile --allow-build=esbuild', settings],
    ['pnpm install --frozen-lockfile --no-ignore-scripts', settings],
    ['pnpm install --frozen-lockfile --ignore-scripts=false', settings],
    ['pnpm install --frozen-lockfile --dangerously-allow-all-builds', settings],
    ['pnpm install --frozen-lockfile --config.minimumReleaseAge=0', settings],
    ['pnpm --config.strictDepBuilds=false check', settings],
    [
      'PNPM_CONFIG_MINIMUM_RELEASE_AGE=0 pnpm install --frozen-lockfile',
      settings,
    ],
    [
      'npm_config_ignore_scripts=false pnpm install --frozen-lockfile',
      settings,
    ],
    ['pnpm install --filter --frozen-lockfile', frozen],
    ['pnpm install -C --frozen-lockfile', frozen],
    ['pnpm install --frozen-lockfile --frozen-lockfile-off', settings],
    ['pnpm config set minimumReleaseAge 0', settings],
    ['pnpm config set --location project strictDepBuilds false', settings],
    ['pnpm c set trustPolicy off', settings],
    ['npm config set ignore-scripts false', settings],
    ['npm set ignore-scripts false', settings],
    ['pnpm --loglevel error add left-pad', adds],
    ['pnpm --reporter silent add left-pad', adds],
    ['npm --loglevel error install left-pad', adds],
    ['pnpm --loglevel error config set strictDepBuilds false', settings],
  ])('refuses "%s"', (command, rule) => {
    const text = valid.replace('pnpm install --frozen-lockfile', command)
    expect(workflowViolations(text)).toEqual([`line 20: ${rule}`])
  })

  test('reads the command behind an option that can take a value', () => {
    const text = valid.replace(
      'pnpm install --frozen-lockfile',
      'pnpm --loglevel error install',
    )
    expect(workflowViolations(text)).toEqual([
      `line 20: ${settings}`,
      `line 20: ${frozen}`,
    ])
  })

  test.each(['pnpm --silent check', 'pnpm --silent run check'])(
    'lets "%s" pass, whose option takes no command away',
    (command) => {
      const text = valid.replace('pnpm install --frozen-lockfile', command)
      expect(workflowViolations(text)).toEqual([])
    },
  )

  test('refuses a variable that changes the settings of pnpm', () => {
    const text = valid.replace(
      '      - run: pnpm check\n',
      "      - run: pnpm check\n        env:\n          PNPM_CONFIG_STRICT_DEP_BUILDS: 'false'\n",
    )
    expect(workflowViolations(text)).toEqual([`line 23: ${settings}`])
  })

  test('reads the commands of a script in a block', () => {
    const script = `      - run: |
          pnpm install \\
            --frozen-lockfile
          pnpm add left-pad
        env:
          CI: 'true'
`
    const text = valid.replace('      - run: pnpm check\n', script)
    expect(workflowViolations(text)).toEqual([`line 24: ${adds}`])
  })

  // The shell ends a comment at the end of its line, backslash or not.
  test.each([
    ['after a command', 'echo done # a note \\'],
    ['on a line of its own', '# a note \\'],
  ])(
    'reads the line below a comment %s that ends in a backslash',
    (_, line) => {
      const script = `      - run: |
          ${line}
          pnpm install
`
      const text = valid.replace('      - run: pnpm check\n', script)
      expect(workflowViolations(text)).toEqual([`line 23: ${frozen}`])
    },
  )

  test('reads a line with a # in quotes as continued, too', () => {
    const script = `      - run: |
          echo "a # b" && pnpm \\
            add left-pad
`
    const text = valid.replace('      - run: pnpm check\n', script)
    expect(workflowViolations(text)).toEqual([`line 22: ${adds}`])
  })

  const setup =
    '      - uses: pnpm/action-setup@73e46992e05b19abd31f2f3c20e0e7370d762115\n'
  const runInstall =
    'line 17: pnpm/action-setup must not install (run_install); the install is a step with --frozen-lockfile'

  test('lets pnpm/action-setup leave the install to a step', () => {
    const text = valid.replace(
      setup,
      `${setup}        with:\n          run_install: false\n`,
    )
    expect(workflowViolations(text)).toEqual([])
  })

  test.each([
    ['true', '          run_install: true\n'],
    [
      'a list of installs',
      '          run_install: |\n            - args: [--frozen-lockfile]\n',
    ],
    ['a flow map', '          { run_install: true }\n'],
  ])('refuses pnpm/action-setup that installs with %s', (_, input) => {
    const text = valid.replace(setup, `${setup}        with:\n${input}`)
    expect(workflowViolations(text)).toEqual([runInstall])
  })

  test.each([
    ['a flow map', `      - { uses: actions/checkout@${hash} }`],
    ['a quoted key', `      - "uses": actions/checkout@${hash}`],
    ['a value on the next line', '      - uses:'],
  ])(
    'refuses a "uses" in %s, which it cannot read with confidence',
    (_, line) => {
      const text = valid.replace(
        `      - uses: actions/checkout@${hash} # v7.0.1`,
        line,
      )
      expect(workflowViolations(text)).toEqual([
        'line 12: cannot read this "uses" with confidence',
      ])
    },
  )

  const input = (name: string) =>
    `pnpm/action-setup must not take the input ${name}: packageManager in the root package.json names the version of pnpm`

  test.each([
    ['a version', '        with:\n          version: 9\n', 'version', 17],
    [
      'a quoted version',
      "        with:\n          'version': 9\n",
      'version',
      17,
    ],
    [
      'a version in capitals',
      '        with:\n          Version: 9\n',
      'version',
      17,
    ],
    [
      'a version in a flow map',
      '        with: { version: 9 }\n',
      'version',
      16,
    ],
    [
      'another manifest',
      '        with:\n          package_json_file: tools/package.json\n',
      'package_json_file',
      17,
    ],
  ])('refuses %s for pnpm/action-setup', (_, inputs, name, line) => {
    const text = valid.replace(setup, `${setup}${inputs}`)
    expect(workflowViolations(text)).toEqual([`line ${line}: ${input(name)}`])
  })

  test('refuses a version for pnpm/action-setup that stands before "uses"', () => {
    const step = `      - with:\n          version: 9\n${setup.replace('- ', '  ')}`
    expect(workflowViolations(valid.replace(setup, step))).toEqual([
      `line 16: ${input('version')}`,
    ])
  })

  test('lets another action take a version', () => {
    const step = `      - uses: acme/tool@${hash}\n        with:\n          version: 9\n`
    expect(workflowViolations(valid.replace(setup, `${setup}${step}`))).toEqual(
      [],
    )
  })

  test('lets a script mention "uses:"', () => {
    const script =
      '      - run: |\n          echo "uses: actions/checkout@v7"\n'
    expect(
      workflowViolations(valid.replace('      - run: pnpm check\n', script)),
    ).toEqual([])
  })
})

test('only the attempt report uploads and a failed upload cannot change the check', () => {
  const workflow = parse(
    readFileSync(join(repositoryRoot, '.github/workflows/check.yml'), 'utf8'),
  )
  expect(workflow.permissions).toEqual({ contents: 'read' })
  const job = workflow.jobs.ordinary
  expect(job.permissions).toBeUndefined()
  expect(job.steps[0].with['persist-credentials']).toBe(false)
  const [verify, upload] = job.steps.slice(-2)
  expect(verify.id).toBe('verify')
  // Why: the CI baseline uses this step's completion time for successful feedback.
  expect(verify.name).toBe('Run ordinary checks')
  expect(verify.if).toBeUndefined()
  expect(verify['continue-on-error']).toBeUndefined()
  expect(verify.run).toContain(
    'node scripts/check-report.ts --actions=ordinary',
  )
  expect(upload.uses).toMatch(/^actions\/upload-artifact@/)
  expect(upload.if).toBe("!cancelled() && steps.verify.outputs.report != ''")
  expect(upload['continue-on-error']).toBe(true)
  expect(upload.with).toEqual({
    name: `check-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    path: `\${{ steps.verify.outputs.report }}`,
    'if-no-files-found': 'error',
    'retention-days': `\${{ steps.verify.outcome == 'success' && 7 || 30 }}`,
  })
})

test('root checks gate the verdict separately and only engine comparisons remain advisory', () => {
  const { jobs, on } = parse(
    readFileSync(join(repositoryRoot, '.github/workflows/check.yml'), 'utf8'),
  )
  expect(on).toEqual({
    pull_request: {
      types: ['opened', 'synchronize', 'reopened', 'labeled', 'unlabeled'],
    },
    push: { branches: ['main'] },
  })
  expect(jobs.ordinary.needs).toBeUndefined()
  expect(jobs.ordinary.if).toBeUndefined()
  expect(jobs.root.needs).toBeUndefined()
  expect(jobs.root.if).toBeUndefined()
  expect(jobs.root['timeout-minutes']).toBe(10)
  expect(jobs.ordinary['timeout-minutes']).toBe(10)
  expect(jobs.root.outputs.commit).toBe(`\${{ steps.checkout.outputs.commit }}`)
  expect(jobs.root.steps[0].id).toBe('checkout')
  expect(jobs.root.steps[0].with['persist-credentials']).toBe(false)
  const root = jobs.root.steps.find(
    (step: { id?: string }) => step.id === 'verify',
  )
  expect(root).toMatchObject({
    name: 'Verify root and definitions',
    run: 'pnpm test',
  })
  expect(jobs.selection.needs).toBeUndefined()
  expect(jobs.selection.if).toBeUndefined()
  expect(jobs.selection.outputs).toMatchObject({
    plan: `\${{ steps.select.outputs.plan }}`,
    run: `\${{ steps.select.outputs.run }}`,
  })
  const select = jobs.selection.steps.at(-1)
  expect(select).toMatchObject({
    id: 'select',
    run: 'node scripts/extended.ts select >> "$GITHUB_OUTPUT"',
  })
  expect(jobs.extended.needs).toBe('selection')
  expect(jobs.check.needs).toEqual([
    'ordinary',
    'root',
    'selection',
    'extended',
  ])
  expect(jobs.check.if).toBe('always()')
  const gate = jobs.check.steps.at(-1)
  for (const name of jobs.check.needs) {
    expect(jobs[name], `missing dependency ${name}`).toBeDefined()
    expect(jobs[name]['continue-on-error']).toBeUndefined()
    expect(gate.env[name.toUpperCase()]).toBe(`\${{ needs.${name}.result }}`)
  }
  expect(jobs.extended.if).toBe("needs.selection.outputs.run == 'true'")
  expect(jobs.extended.outputs.receipt).toBe(
    `\${{ steps.run.outputs.receipt }}`,
  )
  const extended = jobs.extended.steps.at(-1)
  expect(extended).toMatchObject({
    id: 'run',
    env: { PLAN: `\${{ needs.selection.outputs.plan }}` },
    run: 'node scripts/extended.ts run',
  })
  for (const step of [root, select, extended, gate]) {
    expect(step.if).toBeUndefined()
    expect(step['continue-on-error']).toBeUndefined()
  }
  expect(gate).toMatchObject({
    shell: 'bash',
    run: 'node scripts/extended.ts check | tee -a "$GITHUB_STEP_SUMMARY"',
    env: {
      ORDINARY_SHA: `\${{ needs.ordinary.outputs.commit }}`,
      ROOT_SHA: `\${{ needs.root.outputs.commit }}`,
      PLAN: `\${{ needs.selection.outputs.plan }}`,
      RECEIPT: `\${{ needs.extended.outputs.receipt }}`,
      CURRENT: `\${{ steps.current.outputs.pr }}`,
    },
  })
  expect(jobs.check['continue-on-error']).toBeUndefined()
  const comparison = jobs.compare
  expect(comparison.if).toBeUndefined()
  expect(comparison['continue-on-error']).toBe(true)
  expect(comparison['timeout-minutes']).toBe(10)
  expect(comparison.strategy['fail-fast']).toBe(false)
  expect(comparison.steps[0].with).toEqual({
    'persist-credentials': false,
    'fetch-depth': 2,
  })
  expect(comparison.strategy.matrix).toEqual({
    part: ['static', 'pure', 'database', 'smoke'],
  })
  const media = jobs.ordinary.steps.slice(2, 5)
  const home = `\${{ runner.temp }}/factory-cache`
  const plan = `\${{ steps.plan.outputs.path }}`
  expect(media).toMatchObject([
    {
      id: 'plan',
      run: 'bash scripts/media-tools.test.sh\nbash scripts/media-tools.sh plan\n',
    },
    {
      id: 'media',
      uses: expect.stringMatching(/^actions\/setup-node@/),
      env: { PNPM_HOME: home },
      with: { cache: 'pnpm', 'cache-dependency-path': plan },
    },
    {
      run: 'bash scripts/media-tools.sh install',
      env: {
        PNPM_HOME: home,
        PLAN: plan,
        HIT: `\${{ steps.media.outputs.cache-hit }}`,
      },
    },
  ])
  expect(jobs.affected.steps.slice(2, 5)).toEqual(media)
  expect(comparison.steps[2]).toEqual({
    ...media[0],
    if: "matrix.part == 'database'",
  })
  expect(comparison.steps[3]).toEqual({
    ...media[1],
    with: {
      ...media[1].with,
      cache: `\${{ matrix.part == 'database' && 'pnpm' || '' }}`,
    },
  })
  expect(comparison.steps[4]).toEqual({
    ...media[2],
    if: "matrix.part == 'database'",
  })
  expect(comparison.steps.slice(6)).toMatchObject([
    {
      if: "matrix.part == 'static'",
      run: 'pnpm exec turbo run lint typecheck --continue --force',
    },
    {
      if: "matrix.part == 'pure' || matrix.part == 'database'",
      run: `pnpm --filter @nigel/engine test --project "\${{ matrix.part }}"`,
    },
    {
      name: 'Verify CLI publication',
      id: 'smoke',
      if: "matrix.part == 'smoke'",
      run: expect.stringContaining(
        '--project database test/cli/journey.test.ts',
      ),
    },
    {
      id: 'record',
      if: 'always()',
      env: {
        OUTCOME: expect.stringContaining(
          "matrix.part == 'smoke' && steps.smoke.outcome",
        ),
      },
      run: expect.stringContaining('ci-verdict.ts'),
    },
  ])
  expect(comparison.outputs.smoke).toBe(`\${{ steps.record.outputs.smoke }}`)
  expect(Object.keys(comparison.outputs)).toEqual(
    comparison.strategy.matrix.part,
  )
  expect(jobs.affected.if).toBe("github.event_name == 'pull_request'")
  expect(jobs.affected['continue-on-error']).toBe(true)
  expect(jobs.affected.steps.at(-2)).toMatchObject({
    shell: 'bash',
    env: { HEAD_SHA: `\${{ github.event.pull_request.head.sha }}` },
    run: expect.stringContaining(
      'BASE=$(node scripts/ci-verdict.ts --affected-base)\npnpm --silent test:affected "$BASE" --early',
    ),
  })
  expect(jobs.affected.steps.at(-1)).toMatchObject({
    if: 'always()',
    env: { OUTCOME: `\${{ steps.early.outcome }}` },
  })
  expect(jobs.verdict.permissions).toBeUndefined()
  expect(jobs.verdict).toMatchObject({
    name: 'Compare verdict',
    needs: ['check', 'root', 'compare', 'affected'],
    if: 'always()',
    'continue-on-error': true,
    'timeout-minutes': 10,
  })
  expect(jobs.verdict.steps.at(-1).run).toContain(
    'ci-verdict.ts | tee -a "$GITHUB_STEP_SUMMARY"',
  )
  expect(jobs.verdict.steps.at(-1).env.ROOT).toBe(
    `\${{ needs.root.outputs.root }}`,
  )
})

test('advisory clearance matches every job name in the actual check workflow', () => {
  const { jobs } = parse(
    readFileSync(join(repositoryRoot, '.github/workflows/check.yml'), 'utf8'),
  )
  // Why: the matcher also accepts legacy Compare root, and a name swap preserves the set.
  for (const id of ['check', 'crash', ...jobs.check.needs])
    expect(jobs[id].name ?? id).toBe(id)
  const names = Object.entries<{
    name?: string
    strategy?: { matrix: { part: string[] } }
  }>(jobs).flatMap(([id, job]) =>
    job.strategy
      ? job.strategy.matrix.part.map((part) =>
          job.name?.replace('${{ matrix.part }}', part),
        )
      : [job.name ?? id],
  )
  const repo = 'https://github.com/acme/api'
  const runs = names.map((name, i) => ({
    id: `job${i}`,
    name,
    conclusion:
      name === 'Compare database' || name === 'Compare verdict'
        ? 'FAILURE'
        : 'SUCCESS',
    url: `${repo}/runs/${i + 1}`,
  }))
  const suite = {
    id: 'ci',
    app: { databaseId: 15368 },
    workflowRun: {
      url: `${repo}/actions/runs/41`,
      event: 'pull_request',
      runAttempt: 1,
      workflow: { databaseId: 42, url: `${repo}/actions/workflows/check.yml` },
    },
    checkRuns: connection(...runs),
  }
  const snapshot = page(
    { mergeStateStatus: 'UNSTABLE' },
    connection(
      ...runs.map((run) => ({
        ...run,
        status: 'COMPLETED',
        isRequired: run.name === 'check',
        checkSuite: suite,
      })),
    ),
  )
  snapshot.data.repository.pullRequest.headRef.target.checkSuites =
    connection(suite)
  function failure(name: string) {
    const run = runs.find((run) => run.name === name)
    expect(run, `missing matcher job ${name}`).toBeDefined()
    return { id: run?.id ?? '', name, conclusion: 'FAILURE' }
  }
  const advisory = {
    workflowId: 42,
    run: suite.workflowRun.url,
    infrastructure: failure('Compare database'),
    aggregate: failure('Compare verdict'),
    attribution: `${repo}/issues/3#issuecomment-1`,
    clearance: `${url}#issuecomment-2`,
  }
  const observation = observe(
    JSON.parse(JSON.stringify(snapshot)),
    7,
    'eligibility',
    { ...evidence, advisory },
  )
  expect(observation.reasons).toEqual([])
  expect(observation.advisory).toEqual(advisory)
})

test('only PR events and manual refresh run the read-only observer on trusted code', () => {
  const signal = parse(
    readFileSync(join(repositoryRoot, '.github/workflows/signal.yml'), 'utf8'),
  )
  const workflow = parse(
    readFileSync(join(repositoryRoot, '.github/workflows/observe.yml'), 'utf8'),
  )
  expect(signal.on).toEqual({
    pull_request: {
      types: [
        'opened',
        'reopened',
        'synchronize',
        'edited',
        'ready_for_review',
        'converted_to_draft',
        'labeled',
        'unlabeled',
      ],
    },
  })
  expect(signal).toEqual({
    name: 'Advisory signal',
    on: signal.on,
    permissions: {},
    jobs: {
      signal: {
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 1,
        steps: [{ run: 'echo "Request a current PR snapshot"' }],
      },
    },
  })
  expect(workflow.on).toEqual({
    workflow_run: { workflows: [signal.name], types: ['completed'] },
    workflow_dispatch: { inputs: { pr: { type: 'number', required: true } } },
  })
  expect(workflow.permissions).toEqual({
    contents: 'read',
    issues: 'read',
    'pull-requests': 'read',
    checks: 'read',
    statuses: 'read',
  })
  expect(workflow.concurrency).toBeUndefined()
  expect(workflow.jobs.observe.concurrency).toEqual({
    group: [
      `observe-pr-\${{ inputs.pr && format('manual-{0}', inputs.pr) ||`,
      `(!github.event.workflow_run.pull_requests[1] && github.event.workflow_run.pull_requests[0].number &&`,
      `format('{0}-{1}-{2}-{3}', github.event.workflow_run.pull_requests[0].number,`,
      `github.event.workflow_run.pull_requests[0].base.sha, github.event.workflow_run.pull_requests[0].head.sha,`,
      `github.event.workflow_run.head_sha)) || format('unknown-{0}', github.run_id) }}`,
    ].join(' '),
    'cancel-in-progress': true,
  })
  expect(Object.keys(workflow.jobs)).toEqual(['observe'])
  const job = workflow.jobs.observe
  expect(job.permissions).toBeUndefined()
  expect(job.if).toBe(
    "github.ref == 'refs/heads/main' && (github.event_name == 'workflow_dispatch' || (github.event.workflow_run.event == 'pull_request' && github.event.workflow_run.path == '.github/workflows/signal.yml'))",
  )
  expect(job['timeout-minutes']).toBe(3)
  const check = parse(
    readFileSync(join(repositoryRoot, '.github/workflows/check.yml'), 'utf8'),
  )
  const actions = check.jobs.ordinary.steps.map(
    (step: { uses?: string }) => step.uses,
  )
  const action = (name: string) =>
    actions.find((uses?: string) => uses?.startsWith(`actions/${name}@`))
  expect(job.steps).toEqual([
    {
      uses: action('checkout'),
      id: 'trusted',
      with: { ref: 'refs/heads/main', 'persist-credentials': false },
    },
    {
      uses: action('setup-node'),
      with: { 'node-version': 24, 'package-manager-cache': false },
    },
    {
      id: 'report',
      run: 'node scripts/observe.ts',
      env: {
        GH_TOKEN: `\${{ github.token }}`,
        TRUSTED_SHA: `\${{ steps.trusted.outputs.commit }}`,
      },
    },
  ])
  expect(job.outputs.report).toBe(`\${{ steps.report.outputs.report }}`)
})

// Every file under .github/workflows, at any depth.
const workflowFiles = (): ReadonlyArray<string> =>
  readdirSync(join(repositoryRoot, '.github/workflows'), {
    recursive: true,
    withFileTypes: true,
  })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name).slice(repositoryRoot.length + 1),
    )
    .sort()

test('hosted workflows have no live credentials or qualification steps', () => {
  for (const file of workflowFiles()) {
    const workflow = parse(readFileSync(join(repositoryRoot, file), 'utf8'))
    expect(JSON.stringify(workflow), file).not.toMatch(
      /\bsecrets\b|"environment":|NIGEL_LIVE_|ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN|test:live|test\/live\//i,
    )
  }
})

test('every workflow installs with the frozen lock file and pins its actions', () => {
  const files = workflowFiles()
  expect(
    files.length,
    'the guard finds workflow files to read',
  ).toBeGreaterThan(0)
  const violations = files.flatMap((file) =>
    workflowViolations(readFileSync(join(repositoryRoot, file), 'utf8')).map(
      (rule) => `${file}: ${rule}`,
    ),
  )
  expect(violations).toEqual([])
})
