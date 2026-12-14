import { readFileSync } from 'node:fs'
import { assert, it } from '@effect/vitest'
import { decodeScenario, replay } from '../helpers/attempt-history.ts'

const saved = JSON.parse(
  readFileSync(new URL('./obsolete-write.json', import.meta.url), 'utf8'),
)

it.effect(
  'attributing the obsolete write to the retry reproduces the violation',
  () => {
    const scenario = decodeScenario(saved)
    return replay(scenario.operations, scenario.fault)
  },
)

it.effect('checking the sending attempt refuses the same write', () =>
  replay(decodeScenario(saved).operations),
)

it('rejects incompatible, incomplete and unrelated histories', () => {
  assert.throws(() => decodeScenario({ ...saved, version: 2 }), /version/)
  assert.throws(
    () => decodeScenario({ ...saved, schedule: undefined }),
    /schedule/,
  )
  assert.throws(
    () =>
      decodeScenario({
        ...saved,
        operations: ['check', 'claim', ['write', 1]],
      }),
    /superseded/,
  )
})
