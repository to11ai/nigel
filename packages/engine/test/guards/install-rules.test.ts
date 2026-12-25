import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import { repositoryRoot } from './source.ts'

// The settings of the workspace hold the rules for installs: see "Installs"
// in docs/operations/dependencies.md. This guard reads pnpm-workspace.yaml as
// text and refuses a change that weakens them.

// A value as written (`raw`, so that `true` and `'true'` differ) and as read.
interface Scalar {
  readonly raw: string
  readonly value: string
}

type Setting =
  | { readonly kind: 'scalar'; readonly scalar: Scalar }
  | { readonly kind: 'list'; readonly items: ReadonlyArray<Scalar> }
  | { readonly kind: 'map'; readonly entries: ReadonlyMap<string, Scalar> }

interface Settings {
  readonly settings: ReadonlyMap<string, Setting>
  readonly unreadable: ReadonlyArray<string>
}

// No YAML library is a dependency, so the reader knows a small part of YAML:
// top-level keys with a scalar, `{}` or `[]`, or one level of `- item` or
// `name: value` below them. It refuses every other line rather than guess.
const scalarPattern =
  /^(?:'([^']*)'|"([^"\\]*)"|([^\s'"#{}[\],&*!|>%@`-](?:[^#]*[^\s#])?))(?:\s+#.*)?$/

const readScalar = (text: string): Scalar | undefined => {
  const match = scalarPattern.exec(text)
  if (match === null) return undefined
  const [, single, double, plain] = match
  if (plain !== undefined) {
    if (/:(\s|$)/.test(plain)) return undefined
    return { raw: plain, value: plain }
  }
  const value = single ?? double ?? ''
  return { raw: match[0].replace(/\s+#.*$/, ''), value }
}

const readSettings = (text: string): Settings => {
  const settings = new Map<string, Setting>()
  const unreadable: Array<string> = []
  let open:
    | {
        readonly key: string
        indent: number
        items: Array<Scalar>
        entries: Map<string, Scalar>
      }
    | undefined
  const close = () => {
    if (open === undefined) return
    if (open.items.length > 0) {
      settings.set(open.key, { kind: 'list', items: open.items })
    } else if (open.entries.size > 0) {
      settings.set(open.key, { kind: 'map', entries: open.entries })
    } else {
      unreadable.push(`${open.key} has no value`)
    }
    open = undefined
  }
  // Reads one line into `settings`; false when it cannot read the line.
  const readLine = (line: string): boolean => {
    if (/^\s*(#.*)?$/.test(line)) return true
    if (line.includes('\t')) return false
    const top = /^([A-Za-z][\w.-]*):(?:\s+(.*))?$/.exec(line)
    if (top !== null) {
      close()
      const [, key = '', rest = ''] = top
      if (settings.has(key)) return false
      const value = rest.replace(/^(\{\}|\[\])(\s+#.*)?$/, '$1')
      if (value === '' || value.startsWith('#')) {
        open = { key, indent: -1, items: [], entries: new Map() }
      } else if (value === '{}') {
        settings.set(key, { kind: 'map', entries: new Map() })
      } else if (value === '[]') {
        settings.set(key, { kind: 'list', items: [] })
      } else {
        const scalar = readScalar(value)
        if (scalar === undefined) return false
        settings.set(key, { kind: 'scalar', scalar })
      }
      return true
    }
    const indent = line.length - line.trimStart().length
    if (open === undefined || indent === 0) return false
    if (open.indent === -1) open.indent = indent
    if (indent !== open.indent) return false
    const body = line.slice(indent)
    const item = /^-\s+(.*)$/.exec(body)
    if (item !== null) {
      const scalar = readScalar(item[1] ?? '')
      if (scalar === undefined || open.entries.size > 0) return false
      open.items.push(scalar)
      return true
    }
    const entry =
      /^(?:'([^']+)'|"([^"\\]+)"|([A-Za-z0-9][\w@./-]*)):\s+(.*)$/.exec(body)
    if (entry === null || open.items.length > 0) return false
    const [, single, double, plain, rest = ''] = entry
    const name = single ?? double ?? plain ?? ''
    const scalar = readScalar(rest)
    if (scalar === undefined || open.entries.has(name)) return false
    open.entries.set(name, scalar)
    return true
  }
  for (const [index, rawLine] of text.split('\n').entries()) {
    const line = rawLine.replace(/\r$/, '')
    if (!readLine(line)) {
      unreadable.push(`line ${index + 1} cannot be read with confidence`)
    }
  }
  close()
  return { settings, unreadable }
}

const scalarOf = (
  settings: ReadonlyMap<string, Setting>,
  key: string,
): string | undefined => {
  const setting = settings.get(key)
  return setting?.kind === 'scalar' ? setting.scalar.raw : undefined
}

// An exception names one package at one exact version: no pattern, no range,
// no `||` list, no bare name (see docs/operations/dependencies.md).
const exactVersionOfOnePackage =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*@(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/

const blumeOverrides = new Map([
  ['@mapbox/node-pre-gyp@2.0.3>tar', '8.1.9'],
  ['@tailwindcss/typography@0.5.20>postcss-selector-parser', '6.1.6'],
  ['@vercel/routing-utils@6.6.2>path-to-regexp', '6.3.0'],
  ['epub-gen-memory@1.1.2>css-select', '7.0.0'],
  ['epub-gen-memory@1.1.2>domutils', '4.1.2'],
  ['htmlparser2@7.2.0>domutils', '4.1.2'],
  ['svgo@4.1.0>css-select', '7.0.0'],
  ['svgo@4.1.0>css-what', '8.1.0'],
])

const settingsViolations = (text: string): ReadonlyArray<string> => {
  const { settings, unreadable } = readSettings(text)
  const violations = [...unreadable]
  // A setting that may be left out, or written with the one safe value only.
  const absentOr = (key: string, safe: string) =>
    !settings.has(key) || scalarOf(settings, key) === safe
  const packages = settings.get('packages')
  if (
    packages?.kind !== 'list' ||
    packages.items.map(({ value }) => value).join('\n') !== 'packages/*'
  ) {
    violations.push(
      'packages must be exactly packages/*: the guards read the manifests there',
    )
  }
  if (scalarOf(settings, 'minimumReleaseAge') !== '10080') {
    violations.push('minimumReleaseAge must be 10080 (7 days in minutes)')
  }
  if (!absentOr('minimumReleaseAgeStrict', 'true')) {
    violations.push('minimumReleaseAgeStrict must not be turned off')
  }
  if (scalarOf(settings, 'trustPolicy') !== 'no-downgrade') {
    violations.push('trustPolicy must be no-downgrade')
  }
  if (settings.has('trustPolicyIgnoreAfter')) {
    violations.push(
      'trustPolicyIgnoreAfter must not be set: the trust policy holds for every release',
    )
  }
  if (!absentOr('trustLockfile', 'false')) {
    violations.push(
      'trustLockfile must not be turned on: an install verifies the lock file',
    )
  }
  if (scalarOf(settings, 'blockExoticSubdeps') !== 'true') {
    violations.push('blockExoticSubdeps must be true')
  }
  const overrides = settings.get('overrides')
  if (overrides !== undefined && overrides.kind !== 'map') {
    violations.push('overrides must be a map of approved Blume dependencies')
  }
  if (overrides?.kind === 'map') {
    for (const [selector, { value }] of overrides.entries) {
      if (blumeOverrides.get(selector) !== value) {
        violations.push(`unapproved override: ${selector}: ${value}`)
      }
    }
  }
  for (const key of ['minimumReleaseAgeExclude', 'trustPolicyExclude']) {
    const setting = settings.get(key)
    if (setting === undefined) continue
    if (setting.kind !== 'list') {
      violations.push(`${key} must be a list of exact versions (name@1.2.3)`)
      continue
    }
    for (const { value } of setting.items) {
      if (!exactVersionOfOnePackage.test(value)) {
        violations.push(
          `${key} must name one package at one exact version (name@1.2.3): ${value}`,
        )
      }
    }
  }
  if (scalarOf(settings, 'strictDepBuilds') !== 'true') {
    violations.push(
      'strictDepBuilds must be true: an install fails on a script that nobody ruled on',
    )
  }
  const allowBuilds = settings.get('allowBuilds')
  if (allowBuilds !== undefined && allowBuilds.kind !== 'map') {
    violations.push('allowBuilds must be a map of package names to false')
  }
  if (allowBuilds?.kind === 'map') {
    for (const [name, { raw }] of allowBuilds.entries) {
      if (raw !== 'false') {
        violations.push(
          `allowBuilds must deny every install script (false): ${name}`,
        )
      }
    }
  }
  if (!absentOr('dangerouslyAllowAllBuilds', 'false')) {
    violations.push(
      'dangerouslyAllowAllBuilds must not be set: no install script runs',
    )
  }
  // pnpm 11 removed these; an older pnpm would read them as a list of scripts.
  for (const key of removedKeys) {
    if (settings.has(key)) {
      violations.push(
        `${key} must not be set: no install script runs, and allowBuilds denies each by name`,
      )
    }
  }
  // Why a list of known settings: a setting such as `packageExtensions` changes what
  // an install takes without touching the rules above.
  for (const key of settings.keys()) {
    if (!knownKeys.includes(key) && !removedKeys.includes(key)) {
      violations.push(
        `${key} is a setting that the guard does not know: a person adds it to the guard after checking that it weakens no rule`,
      )
    }
  }
  return violations
}

const removedKeys: ReadonlyArray<string> = [
  'onlyBuiltDependencies',
  'onlyBuiltDependenciesFile',
  'neverBuiltDependencies',
  'ignoredBuiltDependencies',
]

const knownKeys: ReadonlyArray<string> = [
  'packages',
  'shellEmulator',
  'minimumReleaseAge',
  'minimumReleaseAgeStrict',
  'minimumReleaseAgeExclude',
  'trustPolicy',
  'trustPolicyExclude',
  'trustPolicyIgnoreAfter',
  'trustLockfile',
  'blockExoticSubdeps',
  'overrides',
  'strictDepBuilds',
  'allowBuilds',
  'dangerouslyAllowAllBuilds',
]

// The version of pnpm that the rules above were checked with. Why a guard:
// pnpm switches to the version that `packageManager` names, and a setting
// counts only for a pnpm that knows it. The field names one exact version of
// line 11 that is not older than this one.
const oldestPnpm = [11, 29, 0] as const

const pnpmVersionViolations = (text: string): ReadonlyArray<string> => {
  const manifest: unknown = JSON.parse(text)
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    Array.isArray(manifest)
  ) {
    return ['the manifest cannot be read']
  }
  const violations: Array<string> = []
  const packageManager: unknown = Reflect.get(manifest, 'packageManager')
  const [major, minor, patch] =
    typeof packageManager === 'string'
      ? (/^pnpm@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/
          .exec(packageManager)
          ?.slice(1)
          .map(Number) ?? [])
      : []
  if (
    major !== oldestPnpm[0] ||
    minor === undefined ||
    patch === undefined ||
    minor < oldestPnpm[1] ||
    (minor === oldestPnpm[1] && patch < oldestPnpm[2])
  ) {
    violations.push(
      `packageManager must be one exact version of pnpm 11, ${oldestPnpm.join('.')} or newer (pnpm@11.2.3): ${String(packageManager)}`,
    )
  }
  // pnpm takes this field before `packageManager`, and it can hold a range.
  const devEngines: unknown = Reflect.get(manifest, 'devEngines')
  if (
    typeof devEngines === 'object' &&
    devEngines !== null &&
    'packageManager' in devEngines
  ) {
    violations.push(
      'devEngines.packageManager must not be set: packageManager alone names the version of pnpm',
    )
  }
  return violations
}

// pnpm loads a hook file when it is there, and a hook can change what a
// package depends on.
const hookFiles = ['.pnpmfile.cjs', '.pnpmfile.mjs']

// pnpm reads the address of a registry from .npmrc, next to credentials and
// certificates. A line that starts with `;` or `#` is a comment.
const npmrcViolations = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .flatMap((line, index) =>
      /^\s*(?:@[^\s:=]+:)?registry\s*=/.test(line)
        ? [
            `line ${index + 1}: .npmrc must not name a registry: the packages come from the registry that pnpm takes by default`,
          ]
        : [],
    )

const valid = `packages:
  - packages/*

minimumReleaseAge: 10080
trustPolicy: no-downgrade
blockExoticSubdeps: true
strictDepBuilds: true
allowBuilds: {}
`

describe('the matcher for the settings of the workspace', () => {
  test('lets the settings of nigel pass', () => {
    expect(settingsViolations(valid)).toEqual([])
  })

  test.each([
    ['no release age', valid.replace('minimumReleaseAge: 10080\n', '')],
    ['a release age of one day', valid.replace('10080', '1440')],
    ['a release age written as text', valid.replace('10080', "'10080'")],
  ])('refuses %s', (_, text) => {
    expect(settingsViolations(text)).toEqual([
      'minimumReleaseAge must be 10080 (7 days in minutes)',
    ])
  })

  test.each(['minimumReleaseAgeExclude', 'trustPolicyExclude'])(
    'lets %s name packages at exact versions',
    (key) => {
      const text = `${valid}${key}:\n  - nx@21.6.5\n  - '@babel/core@7.28.5'\n  - embedded-postgres@18.7.0-beta.19\n`
      expect(settingsViolations(text)).toEqual([])
      expect(settingsViolations(`${valid}${key}: []\n`)).toEqual([])
    },
  )

  test.each([
    ['a bare name', 'webpack'],
    ['a pattern', "'@myorg/*'"],
    ['a pattern with a version', "'@myorg/tool-*@1.2.3'"],
    ['a range', 'webpack@^5.0.0'],
    ['a partial version', 'webpack@5.102'],
    ['a list of versions', "'webpack@4.47.0 || 5.102.1'"],
    ['a negation', "'!webpack@5.102.1'"],
  ])('refuses an exception with %s', (_, entry) => {
    for (const key of ['minimumReleaseAgeExclude', 'trustPolicyExclude']) {
      const text = `${valid}${key}:\n  - nx@21.6.5\n  - ${entry}\n`
      expect(settingsViolations(text)).toEqual([
        `${key} must name one package at one exact version (name@1.2.3): ${entry.replace(/^'|'$/g, '')}`,
      ])
    }
  })

  test('refuses an exception that is not a list', () => {
    expect(
      settingsViolations(`${valid}minimumReleaseAgeExclude: webpack\n`),
    ).toEqual([
      'minimumReleaseAgeExclude must be a list of exact versions (name@1.2.3)',
    ])
  })

  test('lets allowBuilds deny the scripts of packages by name', () => {
    const platforms = ['darwin-arm64', 'linux-x64', 'windows-x64']
    const denials = platforms
      .map((platform) => `  '@embedded-postgres/${platform}': false\n`)
      .join('')
    const text = valid.replace('allowBuilds: {}\n', `allowBuilds:\n${denials}`)
    expect(settingsViolations(text)).toEqual([])
    expect(
      settingsViolations(`${valid}dangerouslyAllowAllBuilds: false\n`),
    ).toEqual([])
  })

  test.each([
    [
      'strictDepBuilds turned off',
      valid.replace('strictDepBuilds: true', 'strictDepBuilds: false'),
      'strictDepBuilds must be true: an install fails on a script that nobody ruled on',
    ],
    [
      'no strictDepBuilds',
      valid.replace('strictDepBuilds: true\n', ''),
      'strictDepBuilds must be true: an install fails on a script that nobody ruled on',
    ],
    [
      'an allowed script',
      valid.replace('allowBuilds: {}', 'allowBuilds:\n  esbuild: true'),
      'allowBuilds must deny every install script (false): esbuild',
    ],
    [
      'a script allowed with a version',
      valid.replace(
        'allowBuilds: {}',
        "allowBuilds:\n  'esbuild@0.25.0': 'true'",
      ),
      'allowBuilds must deny every install script (false): esbuild@0.25.0',
    ],
    [
      'allowBuilds as a list',
      valid.replace('allowBuilds: {}', 'allowBuilds:\n  - esbuild'),
      'allowBuilds must be a map of package names to false',
    ],
    [
      'every script allowed',
      `${valid}dangerouslyAllowAllBuilds: true\n`,
      'dangerouslyAllowAllBuilds must not be set: no install script runs',
    ],
    [
      'onlyBuiltDependencies',
      `${valid}onlyBuiltDependencies:\n  - esbuild\n`,
      'onlyBuiltDependencies must not be set: no install script runs, and allowBuilds denies each by name',
    ],
    [
      'neverBuiltDependencies',
      `${valid}neverBuiltDependencies: []\n`,
      'neverBuiltDependencies must not be set: no install script runs, and allowBuilds denies each by name',
    ],
  ])('refuses %s', (_, text, rule) => {
    expect(settingsViolations(text)).toEqual([rule])
  })

  test('lets the release age and the trust checks be stated as they are', () => {
    const text = `${valid}minimumReleaseAgeStrict: true\ntrustLockfile: false\n`
    expect(settingsViolations(text)).toEqual([])
  })

  test.each([
    [
      'no trust policy',
      valid.replace('trustPolicy: no-downgrade\n', ''),
      'trustPolicy must be no-downgrade',
    ],
    [
      'the trust policy turned off',
      valid.replace('no-downgrade', 'off'),
      'trustPolicy must be no-downgrade',
    ],
    [
      'a window that skips the trust policy',
      `${valid}trustPolicyIgnoreAfter: 43200\n`,
      'trustPolicyIgnoreAfter must not be set: the trust policy holds for every release',
    ],
    [
      'exotic sources deep in the tree',
      valid.replace('blockExoticSubdeps: true', 'blockExoticSubdeps: false'),
      'blockExoticSubdeps must be true',
    ],
    [
      'no blockExoticSubdeps',
      valid.replace('blockExoticSubdeps: true\n', ''),
      'blockExoticSubdeps must be true',
    ],
    [
      'a release age that falls back to a younger release',
      `${valid}minimumReleaseAgeStrict: false\n`,
      'minimumReleaseAgeStrict must not be turned off',
    ],
    [
      'a lock file that is not verified',
      `${valid}trustLockfile: true\n`,
      'trustLockfile must not be turned on: an install verifies the lock file',
    ],
  ])('refuses %s', (_, text, rule) => {
    expect(settingsViolations(text)).toEqual([rule])
  })

  test.each([
    [
      'a flow map',
      valid.replace('allowBuilds: {}', 'allowBuilds: { esbuild: true }'),
      ['line 8 cannot be read with confidence'],
    ],
    [
      'a key written twice',
      `${valid}minimumReleaseAge: 0\n`,
      ['line 9 cannot be read with confidence'],
    ],
    [
      'an alias',
      valid.replace('10080', '*age'),
      [
        'line 4 cannot be read with confidence',
        'minimumReleaseAge must be 10080 (7 days in minutes)',
      ],
    ],
    [
      'a block scalar',
      valid.replace(
        'trustPolicy: no-downgrade',
        'trustPolicy: >-\n  no-downgrade',
      ),
      [
        'line 5 cannot be read with confidence',
        'line 6 cannot be read with confidence',
        'trustPolicy must be no-downgrade',
      ],
    ],
    [
      'a tab',
      valid.replace('trustPolicy:', '\ttrustPolicy:'),
      [
        'line 5 cannot be read with confidence',
        'trustPolicy must be no-downgrade',
      ],
    ],
    [
      'a second level of nesting',
      valid.replace(
        'allowBuilds: {}',
        'allowBuilds:\n  esbuild: false\n    - x',
      ),
      ['line 10 cannot be read with confidence'],
    ],
  ])('refuses %s, which it cannot read with confidence', (_, text, rules) => {
    expect(settingsViolations(text)).toEqual(rules)
  })

  test.each([
    ['pg', 'https://example.com/pg.tgz'],
    ['css-what', '8.1.0'],
    ['svgo@4.1.0>css-what', '7.0.0'],
  ])('refuses an unapproved override of %s', (selector, version) => {
    const text = `${valid}overrides:\n  '${selector}': '${version}'\n`
    expect(settingsViolations(text)).toEqual([
      `unapproved override: ${selector}: ${version}`,
    ])
  })

  test.each([
    [
      'an extension of a package',
      'packageExtensions: {}\n',
      'packageExtensions',
    ],
    ['a hook file', 'pnpmfile: hooks.mjs\n', 'pnpmfile'],
  ])('refuses %s, a setting that it does not know', (_, line, key) => {
    expect(settingsViolations(`${valid}${line}`)).toEqual([
      `${key} is a setting that the guard does not know: a person adds it to the guard after checking that it weakens no rule`,
    ])
  })

  test('refuses packages outside packages/*, where the guards read manifests', () => {
    const text = valid.replace('  - packages/*', '  - packages/*\n  - tools/*')
    expect(settingsViolations(text)).toEqual([
      'packages must be exactly packages/*: the guards read the manifests there',
    ])
  })
})

describe('the matcher for the version of pnpm', () => {
  const manifest = (fields: Record<string, unknown>) =>
    JSON.stringify({ name: 'nigel-workspace', private: true, ...fields })
  const rule = (found: string) =>
    `packageManager must be one exact version of pnpm 11, ${oldestPnpm.join('.')} or newer (pnpm@11.2.3): ${found}`

  test.each([
    `pnpm@${oldestPnpm.join('.')}`,
    'pnpm@11.29.1',
    'pnpm@11.30.0',
    'pnpm@11.100.0',
  ])('lets %s pass', (packageManager) => {
    expect(pnpmVersionViolations(manifest({ packageManager }))).toEqual([])
  })

  test.each([
    ['an older patch', 'pnpm@11.28.9'],
    ['an older minor with a higher first digit', 'pnpm@11.9.50'],
    ['line 10', 'pnpm@10.33.0'],
    ['line 9', 'pnpm@9.15.9'],
    ['line 12', 'pnpm@12.0.0'],
    ['a range', 'pnpm@^11.29.0'],
    ['a partial version', 'pnpm@11'],
    ['a tag', 'pnpm@latest'],
    ['another package manager', 'npm@11.29.0'],
    ['no version', 'pnpm'],
  ])('refuses %s', (_, packageManager) => {
    expect(pnpmVersionViolations(manifest({ packageManager }))).toEqual([
      rule(packageManager),
    ])
  })

  test('refuses a manifest that names no package manager', () => {
    expect(pnpmVersionViolations(manifest({}))).toEqual([rule('undefined')])
    expect(pnpmVersionViolations(manifest({ packageManager: 11 }))).toEqual([
      rule('11'),
    ])
  })

  test('refuses devEngines.packageManager, which pnpm takes first', () => {
    const text = manifest({
      packageManager: `pnpm@${oldestPnpm.join('.')}`,
      devEngines: {
        packageManager: {
          name: 'pnpm',
          version: '10.20.0',
          onFail: 'download',
        },
      },
    })
    expect(pnpmVersionViolations(text)).toEqual([
      'devEngines.packageManager must not be set: packageManager alone names the version of pnpm',
    ])
  })

  test('lets devEngines name a runtime', () => {
    const text = manifest({
      packageManager: `pnpm@${oldestPnpm.join('.')}`,
      devEngines: { runtime: { name: 'node', version: '^24.12.0' } },
    })
    expect(pnpmVersionViolations(text)).toEqual([])
  })
})

test('the root package.json keeps the version of pnpm', () => {
  const text = readFileSync(join(repositoryRoot, 'package.json'), 'utf8')
  expect(
    pnpmVersionViolations(text).map((rule) => `package.json: ${rule}`),
  ).toEqual([])
})

describe('the matcher for .npmrc', () => {
  test('lets credentials, certificates and comments pass', () => {
    const text = [
      '; registry=https://example.com/',
      '# registry=https://example.com/',
      '//registry.npmjs.org/:_authToken=abc',
      '//registry.example.com/:cafile=ca.pem',
      '',
    ].join('\n')
    expect(npmrcViolations(text)).toEqual([])
  })

  test.each([
    ['the registry', 'registry=https://example.com/'],
    ['the registry with spaces', '  registry = https://example.com/'],
    ['the registry of a scope', '@acme:registry=https://example.com/'],
  ])('refuses %s', (_, line) => {
    const text = `//registry.npmjs.org/:_authToken=abc\n${line}\n`
    expect(npmrcViolations(text)).toEqual([
      'line 2: .npmrc must not name a registry: the packages come from the registry that pnpm takes by default',
    ])
  })
})

test('no other file of the repository changes what pnpm installs', () => {
  const npmrc = join(repositoryRoot, '.npmrc')
  const violations = existsSync(npmrc)
    ? npmrcViolations(readFileSync(npmrc, 'utf8')).map(
        (rule) => `.npmrc: ${rule}`,
      )
    : []
  for (const file of hookFiles) {
    if (existsSync(join(repositoryRoot, file))) {
      violations.push(`${file}: the repository must hold no hook file of pnpm`)
    }
  }
  expect(violations).toEqual([])
})

// Turborepo restores the result of the test task while its inputs are
// unchanged. These files lie outside the package, so the task names them.
test('the test task runs again when a file changes that a guard reads', () => {
  const turbo: { tasks: { test: { inputs: ReadonlyArray<string> } } } =
    JSON.parse(readFileSync(join(repositoryRoot, 'turbo.json'), 'utf8'))
  const files = [
    'package.json',
    'pnpm-workspace.yaml',
    '.github/workflows/**',
    '.npmrc',
    ...hookFiles,
  ]
  expect(turbo.tasks.test.inputs).toEqual(
    expect.arrayContaining(files.map((file) => `$TURBO_ROOT$/${file}`)),
  )
})

test('pnpm-workspace.yaml keeps the rules for installs', () => {
  const text = readFileSync(join(repositoryRoot, 'pnpm-workspace.yaml'), 'utf8')
  expect(
    settingsViolations(text).map((rule) => `pnpm-workspace.yaml: ${rule}`),
  ).toEqual([])
})
