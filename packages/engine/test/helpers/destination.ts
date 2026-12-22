import { Effect } from 'effect'
import { type Pull, pullRequest } from '../../../../scripts/pull-request.ts'
import { fakeSandboxProvider } from '../../src/sandbox/fake.ts'
import { type acceptanceFakes, merged } from './acceptance.ts'

export const destination = Effect.fnUntraced(function* (
  fakes: Effect.Success<ReturnType<typeof acceptanceFakes>>,
) {
  const pulls: Pull[] = []
  const writes: string[] = []
  const keys: (string | undefined)[] = []
  const reads: string[] = []
  let history = 'complete'
  const sandbox = yield* fakeSandboxProvider({
    name: 'local',
    answer(command) {
      const answer = fakes.answer(command)
      const { env } = command
      if (env.NIGEL_STAGE !== 'pull_request' || !answer.result) return answer
      keys.push(env.NIGEL_IDEMPOTENCY_KEY)
      const result = pullRequest(
        {
          task: env.NIGEL_TASK_ID ?? '',
          repository: 'acme/api',
          head: env.HEAD_COMMIT ?? '',
          target: 'main',
          parent: 1,
          ticket: 2,
          changesDesign: false,
          body: `## Summary
Closes #2. Part of #1.
Document link expiry.
## Evidence
Before: The example showed 404.
After: The example shows 410.
## Merge Danger
Door: two-way
Blast Radius: README example`,
        },
        {
          read: () => {
            reads.push(history)
            return history === 'unknown'
              ? 'unknown'
              : { head: merged.head, pulls }
          },
          create(pull) {
            writes.push('create')
            pulls.push({ ...pull, number: 7, state: 'open' })
            return 7
          },
          update() {
            writes.push('update')
            return 'unknown'
          },
        },
      )
      if (result.status !== 'open')
        return { end: { kind: 'exited', code: 1 }, result }
      return {
        result: {
          ...result,
          base: env.BASE_COMMIT ?? '',
          tree: env.TREE ?? '',
          entry: Number(env.BUILD_ENTRY),
          round: Number(env.BUILD_ROUND),
          ticket: 2,
          parent: 1,
        },
      }
    },
  })
  return {
    sandbox,
    pulls,
    writes,
    keys,
    reads,
    resetDestinationReads(visibility: 'complete' | 'unknown') {
      history = visibility
      reads.length = 0
    },
  }
})
