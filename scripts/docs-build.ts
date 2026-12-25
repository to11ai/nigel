import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, normalize, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildLlmsFiles } from 'blume/ai/llms.ts'
import { buildRawMarkdown } from 'blume/ai/markdown.ts'
import { applyAgentVisibility } from 'blume/ai/visibility.ts'
import { collectContentAssets } from 'blume/core/content-assets.ts'
import { scanProject } from 'blume/core/project-graph.ts'
import { isRelativeImageTarget } from 'blume/core/relative-files.ts'
import { extractLinks } from 'blume/core/sources/normalize.ts'
import { readExpandedEntryText } from 'blume/core/sources/read.ts'
import { buildSearchDocuments } from 'blume/search/documents.ts'
import { assertStaticMdx, publicInputs, publicPage } from './docs-public.ts'

// Why: the native serializers know which headings, components and links
// survive each conversion. Derive expectations from the sources, not dist/.
export async function publicBuild() {
  const root = process.cwd()
  const project = await scanProject(root, { mode: 'build' })
  const assets = await collectContentAssets(project)
  const downloads = Object.values(assets)
  const inputs = publicInputs(
    root,
    project.manifest.routes.map(publicPage),
    project.graph.pages.flatMap((page) => page.includes ?? []),
    downloads,
  )
  for (const page of project.graph.pages) {
    const text = await readExpandedEntryText(project, page)
    assert(
      applyAgentVisibility(text) === text,
      `Do not hide guidance from one audience in ${page.id}`,
    )
    if (page.format === 'mdx' && page.includes?.length) {
      assertStaticMdx(page.id, text)
    }
  }
  // Why: Astro imports images even when Blume misses a wrapped label.
  // Check the resolved file before optimisation obscures its source.
  const listed = new Set(downloads.map((file) => realpathSync(file)))
  function checkImage(id: string) {
    const file = id.replace(/\?.*$/s, '')
    if (/\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|tiff|webp)$/i.test(file)) {
      assert(listed.has(realpathSync(file)), `Unlisted image: ${file}`)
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
  function record(dir: URL) {
    const dist = fileURLToPath(dir)
    // Why: another page can list an image for download while this mirror
    // still points to the author's local file.
    for (const { path, sourcePath } of project.manifest.routes) {
      const mirror = mirrors[path]
      assert(mirror, `Missing Markdown mirror: ${path}`)
      const format = sourcePath?.endsWith('.mdx') ? 'mdx' : 'md'
      for (const link of extractLinks(mirror.mdx, 0, format)) {
        assert(
          !link.image || !isRelativeImageTarget(link.target),
          `Relative image in mirror ${path}:${link.line}: ${link.target}`,
        )
      }
    }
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
  return { checkImage, record }
}
