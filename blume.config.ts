import { defineConfig } from 'blume'
import type { publicBuild } from './scripts/docs-build.ts'

let build: Awaited<ReturnType<typeof publicBuild>>
const site = new URL(process.env.DOCS_ORIGIN ?? 'http://localhost:4321')
if (site.href !== `${site.origin}/` || !/^https?:$/.test(site.protocol)) {
  throw new Error(
    'DOCS_ORIGIN must be an HTTP(S) origin without a path or credentials',
  )
}

export default defineConfig({
  title: 'nigel',
  description:
    'Developer documentation for nigel, the open-source orchestration engine for agentic business processes.',
  deployment: { site: site.origin },
  seo: { og: { enabled: false } },
  agents: { skillMd: false, catalog: false },
  integrations: [
    {
      name: 'public-docs',
      hooks: {
        'astro:config:setup': async ({ config }) => {
          // Why: Twoslash resolves imports in examples against the checkout.
          // Keep Blume's syntax highlighting without running the compiler.
          const { blumeShikiTransformers } = await import('blume/markdown')
          config.markdown.shikiConfig.transformers = blumeShikiTransformers()
        },
        'astro:build:start': async () => {
          const { publicBuild } = await import('./scripts/docs-build.ts')
          build = await publicBuild()
        },
        'astro:build:setup': ({ updateConfig }) => {
          updateConfig({
            plugins: [
              {
                name: 'public-images',
                transform(_, id) {
                  build.checkImage(id)
                },
              },
            ],
          })
        },
        'astro:build:done': ({ dir }) => build.record(dir),
      },
    },
  ],
  logo: { text: 'nigel · pre-release' },
  github: { owner: 'to11ai', repo: 'nigel' },
  content: { root: 'docs/user', exclude: ['**/drafts/**'] },
  navigation: {
    sidebar: [
      { label: 'Get started', items: ['/', '/review-a-video', '/first-task'] },
      { label: 'Use cases', items: ['/use-cases'] },
      { label: 'Learn', items: ['/learn/processes'] },
      {
        label: 'Guides',
        items: [
          '/guides/design-a-process',
          '/guides/automate-a-stage',
          '/guides/add-an-approval',
          '/guides/handle-rejection',
        ],
      },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
})
