import { describe, expect, test } from 'vitest'
import { manifests } from './source.ts'

// A dependency is written as a `^` range. A few packages keep an exact
// version, so that their version changes only by an edit that names it: see
// "Versions" in docs/operations/dependencies.md.

// The one list of packages that keep an exact version.
const exactPackages: ReadonlyArray<string> = [
  '@agentclientprotocol/claude-agent-acp',
  '@agentclientprotocol/sdk',
  'embedded-postgres',
  '@effect/tsgo',
  '@effect/vitest',
  '@marcbachmann/cel-js',
  're2js',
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
      } else if (!caretRange.test(spec)) {
        violations.push(
          `${section}: ${name} ${spec} must be a ^ range (^1.2.3); only ${exactPackages.join(', ')} keep an exact version`,
        )
      }
    }
  }
  return violations
}

describe('the matcher for the versions of dependencies', () => {
  test('lets ^ ranges and the exact versions of the named packages pass', () => {
    const manifest = {
      dependencies: {
        effect: '^4.1.7',
        pg: '^8.23.1',
      },
      devDependencies: {
        '@effect/tsgo': '0.74.1',
        '@effect/vitest': '4.1.7',
        '@types/pg': '^8.23.1',
        'embedded-postgres': '18.7.0-beta.19',
        typescript: '^7.0.2',
      },
      optionalDependencies: { 'pg-native': '^3.5.2' },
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
    ['a workspace star', 'dependencies', '@nigel/kit', 'workspace:*'],
    ['a workspace ^', 'devDependencies', '@nigel/kit', 'workspace:^'],
    ['a workspace ~', 'optionalDependencies', '@nigel/kit', 'workspace:~'],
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

test('every dependency of the workspace is a ^ range or a named exact version', () => {
  const files = manifests()
  const violations = files.flatMap(({ path, text }) =>
    versionViolations(text).map((rule) => `${path}: ${rule}`),
  )
  expect(violations).toEqual([])
  const dependencies = files.flatMap(({ text }) => {
    const manifest: Record<string, unknown> = JSON.parse(text)
    return sections.flatMap((section) => Object.keys(Object(manifest[section])))
  })
  expect(
    files.map(({ path }) => path),
    'the guard reads the root manifest and the engine',
  ).toEqual(
    expect.arrayContaining(['package.json', 'packages/engine/package.json']),
  )
  expect(
    dependencies.length,
    'the guard finds dependencies to check',
  ).toBeGreaterThan(0)
})
