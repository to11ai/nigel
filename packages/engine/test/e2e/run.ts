import { startVitest } from 'vitest/node'
import { select, verify } from './scenarios.ts'

const selected = select(process.argv.slice(2))
const names = selected.map(({ name }) =>
  name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
)
const vitest = await startVitest([], {
  config: false,
  run: true,
  allowOnly: false,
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
  verify(selected, results)
} finally {
  await vitest.close()
}
