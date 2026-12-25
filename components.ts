import { defineComponents } from 'blume'

// Why: these components can read files or fetch data outside the public
// inventory. Guard actual component calls, not code samples or plain text.
export default defineComponents({
  mdx: {
    Diff: './scripts/docs/InlineDiff.astro',
    AutoTypeTable: './scripts/docs/ExternalData.astro',
    Component: './scripts/docs/ExternalData.astro',
    GithubInfo: './scripts/docs/ExternalData.astro',
  },
})
