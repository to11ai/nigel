import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import {
  existsSync,
  globSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import type { RouteManifestEntry } from 'blume/core/types.ts'

export function publicPage(route: RouteManifestEntry) {
  assert(
    route.sourcePath && !route.draft && !route.hidden && !route.aiExclude,
    `Non-public page: ${route.path}`,
  )
  return route.sourcePath
}

// Why: MDX runs JavaScript during rendering. Imports and expressions can
// read files that never appear in Blume's include or download inventories.
export function assertStaticMdx(file: string, source: string) {
  assert(
    !/^\s*(?:import|export)\b|\{/m.test(source),
    `Use static Blume components in ${file}; move examples with imports, exports or braces to Markdown instead of MDX`,
  )
}

export function publicInputs(
  root: string,
  pages: string[],
  includes: string[],
  downloads: string[],
) {
  // Why: Astro copies public/ verbatim, even over native output paths.
  const assets = join(root, 'public')
  assert(
    !existsSync(assets) || !readdirSync(assets).length,
    'Keep downloads in docs/user, not public/',
  )

  // Why: Blume strips front matter from includes. Only the build's
  // published page list distinguishes a draft from public Markdown here.
  const published = new Set(pages)
  const inputs = new Set([...pages, ...includes, ...downloads])
  const digests: Record<string, string> = {}
  // Why: the checkout itself may have an alias. A link below it could
  // make a draft appear to be a public download.
  const checkout = realpathSync(root)
  for (const file of inputs) {
    const name = relative(root, file)
    const parts = relative(join(root, 'docs/user'), file).split(sep)
    assert(
      !parts.some((part) => part.startsWith('.') || part === 'drafts') &&
        (!/\.mdx?$/i.test(file) || published.has(file)) &&
        realpathSync(file) === resolve(checkout, name),
      `Non-public source: ${file}`,
    )
    const bytes = readFileSync(file)
    if (/\.mdx$/i.test(file)) assertStaticMdx(file, bytes.toString())
    digests[name] = hash('sha256', bytes)
  }

  // Why: the last build's manifest cannot see a new page or a draft
  // becoming public. Recheck candidate pages and rendering configuration
  // without granting publication to anything absent from the manifest.
  const candidates = globSync(
    ['docs/user/**/*.{md,mdx}', 'scripts/docs/*.astro'],
    {
      cwd: root,
      exclude: ['**/drafts/**'],
    },
  )
  for (const name of ['blume.config.ts', 'components.ts', ...candidates]) {
    digests[name] ??= hash('sha256', readFileSync(join(root, name)))
  }
  return digests
}

export function checkFiles(dist: string, expected: Record<string, string>) {
  const remaining = new Set(Object.keys(expected))
  for (const entry of readdirSync(dist, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (entry.isDirectory()) continue
    const file = join(entry.parentPath, entry.name)
    const name = relative(dist, file)
    assert(entry.isFile(), `Unexpected link: ${name}`)
    assert(remaining.delete(name), `Unexpected output: ${name}`)
    assert.equal(
      hash('sha256', readFileSync(file)),
      expected[name],
      `Changed output: ${name}`,
    )
  }
  assert.deepEqual([...remaining], [], 'Missing output')
}
