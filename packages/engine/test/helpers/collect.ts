import { createRequire } from 'node:module'
import { resolve } from 'node:path'

// Why resolve from the target: the pinned checkout has its own Vitest workers.
const require = createRequire(resolve('package.json'))
const { createVitest }: typeof import('vitest/node') = require('vitest/node')

// Why collect rather than list: list silently omits skipped tests.
const vitest = await createVitest({
  run: true,
  watch: false,
  config: process.argv[2],
})
try {
  const { testModules, unhandledErrors } = await vitest.collect([], {
    staticParse: false,
  })
  if (unhandledErrors.length) throw Error('Unhandled collection error')
  const cases = testModules.flatMap((module) => {
    if (
      module.errors().length ||
      [...module.children.allSuites()].some((suite) => suite.errors().length)
    )
      throw Error(`Incomplete collection: ${module.relativeModuleId}`)
    return [...module.children.allTests()].map((test) => {
      if (test.result().state === 'skipped')
        throw Error(`Skipped: ${test.fullName}`)
      return {
        file: module.relativeModuleId,
        name: test.fullName,
        projectName: module.project.name,
      }
    })
  })
  console.log(JSON.stringify(cases))
} finally {
  await vitest.close()
}
