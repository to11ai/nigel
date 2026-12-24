import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildLlmsFiles } from 'blume/ai/llms.ts'
import { buildRawMarkdown } from 'blume/ai/markdown.ts'
import { collectContentAssets } from 'blume/core/content-assets.ts'
import { scanProject } from 'blume/core/project-graph.ts'
import { readExpandedEntryText } from 'blume/core/sources/read.ts'
import { buildSearchDocuments } from 'blume/search/documents.ts'
import { assertStaticMdx, publicInputs } from './docs-public.ts'

// Why: the native serializers know which headings, components and links
// survive each conversion. Derive expectations from the sources, not dist/.
export async function publicBuild() {
  const root = process.cwd()
  const project = await scanProject(root, { mode: 'build' })
  const assets = await collectContentAssets(project)
  const inputs = publicInputs(
    root,
    project.manifest.routes.map(({ sourcePath, draft, hidden, path }) => {
      assert(sourcePath && !draft && !hidden, `Non-public page: ${path}`)
      return sourcePath
    }),
    project.graph.pages.flatMap((page) => page.includes ?? []),
    Object.values(assets),
  )
  for (const page of project.graph.pages) {
    if (page.format === 'mdx' && page.includes?.length) {
      assertStaticMdx(page.id, await readExpandedEntryText(project, page))
    }
  }
  const rendered = [
    '404.html',
    '404.md',
    '404.json',
    '_headers',
    'vercel.json',
    'api/docs/pages.json',
    'api/docs/navigation.json',
    'openapi.json',
    'agent-readability.json',
    '.well-known/api-catalog',
    'robots.txt',
    'sitemap.xml',
  ]
  const output: Record<string, string> = {}
  for (const [name, source] of Object.entries(assets)) {
    const digest = inputs[relative(root, source)]
    assert(digest, `Missing public asset: ${name}`)
    output[join('blume-assets/content', name)] = digest
  }
  const mirrors = await buildRawMarkdown(project)
  for (const [route, { md, mdx }] of Object.entries(mirrors)) {
    const stem = route === '/' ? 'index' : normalize(route.slice(1))
    rendered.push(
      join(route.slice(1), 'index.html'),
      `api/docs/pages/${stem}.json`,
    )
    output[`${stem}.md`] = hash('sha256', md ?? mdx)
    output[`${stem}.mdx`] = hash('sha256', mdx)
  }
  const { index, full } = await buildLlmsFiles(project)
  output['llms.txt'] = hash('sha256', index)
  output['llms-full.txt'] = hash('sha256', full)
  output['blume-search.json'] = hash(
    'sha256',
    JSON.stringify(await buildSearchDocuments(project)),
  )

  // Why: record the remaining rendered files at generation time. Later
  // audits check their original bytes as well as the metadata contract.
  return (dir: URL) => {
    const dist = fileURLToPath(dir)
    for (const entry of readdirSync(join(dist, '_astro'), {
      recursive: true,
      withFileTypes: true,
    })) {
      if (!entry.isFile()) continue
      rendered.push(relative(dist, join(entry.parentPath, entry.name)))
    }
    for (const file of rendered) {
      output[normalize(file)] = hash('sha256', readFileSync(join(dist, file)))
    }
    writeFileSync(
      join(root, '.blume/public-docs.json'),
      JSON.stringify({ inputs, output }),
    )
  }
}
