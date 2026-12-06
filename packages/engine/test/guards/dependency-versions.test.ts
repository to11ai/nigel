import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'

// A dependency is written as a `^` range. A few packages keep an exact
// version, so that their version changes only by an edit that names it: see
// "Versions" in docs/design/implementation.md.

const root = join(import.meta.dirname, '../../../..')

// The one list of packages that keep an exact version. Later issues extend
// it: the expression library, the pattern engine and the protocol libraries.
const exactPackages: ReadonlyArray<string> = [
  'embedded-postgres',
  '@effect/tsgo',
  '@effect/vitest',
]

const sections = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const

const version =
  '(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:-[0-9A-Za-z.-]+)?'
const caretRange = new RegExp(`^\\^${version}$`)
const exactVersion = new RegExp(`^${version}$`)
// A reference to another package of the workspace, by its own version.
const workspaceReference = /^workspace:[*^~]$/

const isRecordOfText = (value: unknown): value is Record<string, string> =>
  typeof value === 'object' &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every((entry) => typeof entry === 'string')

const versionViolations = (text: string): ReadonlyArray<string> => {
  const manifest: unknown = JSON.parse(text)
  if (
    typeof manifest !== 'object' ||
    manifest === null ||
    Array.isArray(manifest)
  ) {
    return ['the manifest cannot be read']
  }
  const violations: Array<string> = []
  for (const section of sections) {
    const entries: unknown = Reflect.get(manifest, section)
    if (entries === undefined) continue
    if (!isRecordOfText(entries)) {
      violations.push(
        `${section} cannot be read: it must map names to versions`,
      )
      continue
    }
    for (const [name, spec] of Object.entries(entries)) {
      if (exactPackages.includes(name)) {
        if (!exactVersion.test(spec)) {
          violations.push(
            `${section}: ${name} ${spec} must be an exact version (1.2.3), so that it changes only by an edit that names it`,
          )
        }
      } else if (!caretRange.test(spec) && !workspaceReference.test(spec)) {
        violations.push(
          `${section}: ${name} ${spec} must be a ^ range (^1.2.3); only ${exactPackages.join(', ')} keep an exact version`,
        )
      }
    }
  }
  return violations
}

describe('the matcher for the versions of dependencies', () => {
  test('lets ^ ranges, the exact versions of the named packages and workspace references pass', () => {
    const manifest = {
      dependencies: {
        effect: '^4.1.7',
        pg: '^8.23.1',
        '@nigel/kit': 'workspace:^',
      },
      devDependencies: {
        '@effect/tsgo': '0.74.1',
        '@effect/vitest': '4.1.7',
        '@types/pg': '^8.23.1',
        'embedded-postgres': '18.7.0-beta.19',
        typescript: '^7.0.2',
      },
      optionalDependencies: { '@nigel/other': 'workspace:*' },
      peerDependencies: { vitest: '^5.1.2' },
    }
    expect(versionViolations(JSON.stringify(manifest))).toEqual([])
  })

  test.each([
    ['an exact version', 'dependencies', 'effect', '4.1.7'],
    ['a ~ range', 'devDependencies', 'typescript', '~7.0.2'],
    ['a >= range', 'peerDependencies', 'vitest', '>=5 <6'],
    ['a partial ^ range', 'dependencies', 'pg', '^8'],
    ['a list of ranges', 'dependencies', 'pg', '^7.0.0 || ^8.0.0'],
    ['a star', 'optionalDependencies', 'pg', '*'],
    ['a tag', 'dependencies', 'pg', 'latest'],
    ['a git address', 'dependencies', 'pg', 'github:brianc/node-postgres'],
    ['a tarball address', 'dependencies', 'pg', 'https://example.com/pg.tgz'],
    ['a file', 'dependencies', 'pg', 'file:../pg'],
    ['an alias', 'dependencies', 'pg', 'npm:pg@^8.23.1'],
    ['a workspace path', 'dependencies', '@nigel/kit', 'workspace:../kit'],
  ])('refuses %s', (_, section, name, version) => {
    const text = JSON.stringify({ [section]: { [name]: version } })
    expect(versionViolations(text)).toEqual([
      `${section}: ${name} ${version} must be a ^ range (^1.2.3); only ${exactPackages.join(', ')} keep an exact version`,
    ])
  })

  test.each([
    ['a ^ range', '^0.74.1'],
    ['a ~ range', '~0.74.1'],
    ['a partial version', '0.74'],
  ])('refuses a named package at %s', (_, version) => {
    const text = JSON.stringify({
      devDependencies: { '@effect/tsgo': version },
    })
    expect(versionViolations(text)).toEqual([
      `devDependencies: @effect/tsgo ${version} must be an exact version (1.2.3), so that it changes only by an edit that names it`,
    ])
  })
})

// Every manifest of the workspace: the root one and each under packages/*.
// install-rules.test.ts keeps `packages` in pnpm-workspace.yaml at packages/*.
const manifests = (): ReadonlyArray<string> => [
  'package.json',
  ...readdirSync(join(root, 'packages'))
    .map((name) => `packages/${name}/package.json`)
    .filter((file) => existsSync(join(root, file))),
]

test('every dependency of the workspace is a ^ range or a named exact version', () => {
  const files = manifests()
  const violations = files.flatMap((file) =>
    versionViolations(readFileSync(join(root, file), 'utf8')).map(
      (rule) => `${file}: ${rule}`,
    ),
  )
  expect(violations).toEqual([])
  const dependencies = files.flatMap((file) => {
    const manifest: Record<string, unknown> = JSON.parse(
      readFileSync(join(root, file), 'utf8'),
    )
    return sections.flatMap((section) => Object.keys(Object(manifest[section])))
  })
  expect(files, 'the guard reads the root manifest and the engine').toEqual(
    expect.arrayContaining(['package.json', 'packages/engine/package.json']),
  )
  expect(
    dependencies.length,
    'the guard finds dependencies to check',
  ).toBeGreaterThan(0)
})
