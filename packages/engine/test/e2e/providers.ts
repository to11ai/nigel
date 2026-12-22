import { writeFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { Effect } from 'effect'
import { acceptanceFakes } from '../helpers/acceptance.ts'

export { claudeInstallationProblem } from '../../src/harness/claude-code.ts'
export { inspectLocalWork } from '../../src/sandbox/local.ts'

// Only the installed up process preloads this module. Substitute the two
// provider factories before the local API imports them.
const providers = new Set([
  import.meta.resolve('../../src/harness/claude-code.ts'),
  import.meta.resolve('../../src/sandbox/local.ts'),
])
registerHooks({
  resolve(specifier, context, next) {
    const result = next(specifier, context)
    return providers.has(result.url)
      ? { url: import.meta.url, shortCircuit: true }
      : result
  },
})

const fakes = await Effect.runPromise(acceptanceFakes('revision'))
for (const [name, value] of fakes.secrets) process.env[name] = value
export const claudeCodeAdapter = () => {
  writeFileSync('fake-harness', '')
  return Effect.succeed(fakes.harness)
}
export const localSandboxProvider = () => {
  writeFileSync('fake-sandbox', '')
  return Effect.succeed(fakes.sandbox)
}
process.on('exit', () => {
  const boxes = fakes.sandbox.record
  writeFileSync(
    'cleanup.json',
    JSON.stringify({
      created: boxes.length,
      live: boxes.filter((box) => !box.ended).length,
      problems: fakes.problems(),
    }),
  )
})
