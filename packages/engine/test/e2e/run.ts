import { writeFileSync } from 'node:fs'
import { startVitest } from 'vitest/node'
import { journeyTags } from './limits.ts'
import { select, verify } from './scenarios.ts'

const uncached = process.argv[2] === '--no-cache'
const selected = select(process.argv.slice(uncached ? 3 : 2))
const names = selected.map(({ name }) =>
  name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
)
const vitest = await startVitest([], {
  config: false,
  ...(uncached && { cache: false, fsModuleCache: false }),
  run: true,
  allowOnly: false,
  tags: journeyTags,
  include: [...new Set(selected.map(({ file }) => file))],
  testNamePattern: new RegExp(`^(?:${names.join('|')})$`),
  globalSetup: ['test/setup/database.ts'],
})
try {
  const results = vitest.state.getTestModules().flatMap((module) =>
    [...module.children.allTests()].map((test) => ({
      file: module.relativeModuleId,
      name: test.name,
      state: test.result().state,
    })),
  )
  if (process.env.NIGEL_CASE_STATES) {
    const states = selected.map(({ file, name }) => {
      const matches = results.filter((r) => r.file === file && r.name === name)
      if (matches.length !== 1) return '?'
      const state = matches[0]?.state
      return state === 'passed' ? 'P' : state === 'failed' ? 'F' : '?'
    })
    writeFileSync(process.env.NIGEL_CASE_STATES, states.join(''))
  }
  verify(selected, results)
} finally {
  await vitest.close()
}
