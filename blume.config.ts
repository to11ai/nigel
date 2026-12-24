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
      { label: 'Get started', items: ['/', '/review-a-video'] },
      { label: 'Use cases', items: ['/use-cases'] },
      { label: 'Learn', items: ['/learn/processes'] },
    ],
  },
  ai: { openInChat: false },
  feedback: false,
})
