import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  cpSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join, resolve } from 'node:path'
import { type TestContext, test } from 'node:test'

const diff =
  '<Diff before="docs/user/drafts/old.txt" after="docs/user/drafts/new.txt" />'
const table = '<AutoTypeTable path="docs/user/drafts/order.ts" name="Order" />'
const include = '<include>./example.md</include>'
const warning = '<Visibility for="web">Use only disposable data.</Visibility>'

function site(t: TestContext, component: string, example: string) {
  // Why: Astro treats absolute component paths as site-relative when the
  // fixture and the installed components share only the filesystem root.
  mkdirSync('.amp/in/orb-backup', { recursive: true })
  const cwd = mkdtempSync(resolve('.amp/in/orb-backup/docs-render-'))
  t.after(() => rmSync(cwd, { recursive: true }))
  // Why: pnpm can reinstall dependencies before running a script. The
  // fixture must use the checkout's Blume without changing its installation.
  mkdirSync(join(cwd, 'node_modules'))
  for (const path of ['node_modules/blume', 'node_modules/.bin']) {
    symlinkSync(resolve(path), join(cwd, path), 'junction')
  }
  writeFileSync(
    join(cwd, 'pnpm-workspace.yaml'),
    'verifyDepsBeforeRun: false\noffline: true\n',
  )
  for (const file of globSync([
    'package.json',
    'components.ts',
    'scripts/docs-{build,output,public}.ts',
    'scripts/docs/*.astro',
  ])) {
    cpSync(file, join(cwd, file))
  }
  cpSync('blume.config.ts', join(cwd, 'site.ts'))
  writeFileSync(
    join(cwd, 'blume.config.ts'),
    `import site from './site.ts'
export default { ...site, navigation: { sidebar: [
  { label: 'Orders', items: ['/', '/compare', '/example'] }
] } }`,
  )
  const docs = join(cwd, 'docs/user')
  mkdirSync(join(docs, 'drafts'), { recursive: true })
  const image =
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="12"><title>Orders</title></svg>'
  writeFileSync(join(docs, 'orders.svg'), image)
  writeFileSync(
    join(docs, 'drafts/orders.svg'),
    image.replace('Orders', 'DRAFT_CHART'),
  )
  writeFileSync(join(docs, 'drafts/old.txt'), 'DRAFT_BEFORE')
  writeFileSync(join(docs, 'drafts/new.txt'), 'DRAFT_AFTER')
  writeFileSync(
    join(docs, 'drafts/order.ts'),
    `export interface Order { DRAFT_FIELD: string }
export const label = 'DRAFT_VALUE'`,
  )
  function page(name: string, title: string, body: string) {
    writeFileSync(
      join(docs, name),
      `---
title: ${title}
description: Compare an order before and after a change to its status.
---

${body}
`,
    )
  }
  page('compare.mdx', 'Compare orders', `Check the changes.\n\n${component}`)
  page('example.md', 'Order example', `Review an order.\n\n${example}`)
  page(
    'index.md',
    'Orders',
    `See [changes](./compare.mdx) and the [example](./example.md).

\`\`\`ts twoslash
import { label } from './docs/user/drafts/order'
const result = label
//    ^?
\`\`\``,
  )

  function run(command: 'docs:build' | 'docs:audit', rejection?: RegExp) {
    const result = /* external deadline: stop a hung Blume command */ spawnSync(
      'pnpm',
      [command],
      {
        cwd,
        encoding: 'utf8',
        env: {
          ...process.env,
          ASTRO_TELEMETRY_DISABLED: '1',
          DOCS_ORIGIN: 'https://docs.example.org',
        },
        timeout: 120_000,
      },
    )
    if (result.error) throw result.error
    const output = result.stdout + result.stderr
    assert.equal(result.status, rejection ? 1 : 0, output)
    if (rejection) assert.match(output, rejection)
  }
  return { run, dist: join(cwd, 'dist') }
}

test('inline diffs and literal examples build and audit without reading draft types', (t) => {
  const { run, dist } = site(
    t,
    `<Diff old="Pending" new="Approved" />\n\n${include}`,
    `![Orders](./orders.svg)\n\n\`\`\`mdx\n${diff}\n${table}\n${warning}\n\`\`\``,
  )
  run('docs:build')
  run('docs:audit')
  for (const entry of readdirSync(dist, {
    recursive: true,
    withFileTypes: true,
  })) {
    if (!entry.isFile()) continue
    const file = join(entry.parentPath, entry.name)
    assert(!readFileSync(file).includes('DRAFT_'), `Draft data in ${file}`)
  }
  const comparison = readFileSync(join(dist, 'compare/index.html'), 'utf8')
  for (const file of ['example.md', 'compare.mdx', 'llms-full.txt']) {
    const text = readFileSync(join(dist, file), 'utf8')
    assert(text.includes(warning), file)
    assert(text.includes('/blume-assets/content/docs/user/orders.svg'), file)
  }
  assert.match(
    comparison,
    /<blume-diff\b.*?Pending.*?Approved.*?<\/blume-diff>/s,
  )
  assert.match(
    comparison,
    /<pre[^>]*data-language="mdx".*?old\.txt.*?AutoTypeTable/s,
  )
  const home = readFileSync(join(dist, 'index.html'), 'utf8')
  assert.match(
    home,
    /<pre[^>]*data-language="ts".*?<span[^>]*>import<\/span>.*?drafts\/order/s,
  )
})

test('MDX rejects a file diff in included Markdown', (t) => {
  site(t, include, diff).run(
    'docs:build',
    /Use inline old and new strings or a patch instead of file paths in Diff/,
  )
})

test('MDX rejects a type table that reads a draft', (t) => {
  site(t, table, 'Order status').run(
    'docs:build',
    /Use public text instead of AutoTypeTable/,
  )
})

test('a warning cannot disappear from agent exports through an include', (t) => {
  site(t, include, warning).run('docs:build', /one audience/)
})

test('a wrapped image label cannot publish a draft outside the download list', (t) => {
  site(t, 'Order status', '![Order\nchart](./drafts/orders.svg)').run(
    'docs:build',
    /Unlisted image/,
  )
})

test('a second link to a public image must also work in the mirror', (t) => {
  site(t, '![Orders](./orders.svg)', '![Order\nchart](./orders.svg)').run(
    'docs:build',
    /Relative image in mirror/,
  )
})
