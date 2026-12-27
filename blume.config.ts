import { defineConfig } from 'blume'

export default defineConfig({
  title: 'nigel',
  description:
    'Developer documentation for nigel, the open-source orchestration engine for agentic business processes.',
  logo: { text: 'nigel · pre-release' },
  github: { owner: 'to11ai', repo: 'nigel' },
  content: { root: 'docs/user', exclude: ['**/drafts/**'] },
  navigation: {
    sidebar: [
      {
        label: 'Get started',
        items: [
          '/',
          '/review-a-video',
          '/first-task',
          '/run-a-command',
          '/use-claude-code',
        ],
      },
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
      {
        label: 'Reference',
        items: [
          '/reference/definitions',
          '/reference/configuration',
          '/reference/http',
        ],
      },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
})
