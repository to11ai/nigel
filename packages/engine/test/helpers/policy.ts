import { isDeepStrictEqual } from 'node:util'
import type { InstalledCombination } from '../../src/harness/types.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'

const read = ['file read', 'file listing', 'file search'] as const
const write = [...read, 'file write'] as const

// The binding supplies the independently reviewed slots for each case.
export const policyScenarios = [
  { name: 'baseline', request: 'baseline', operations: [...write, 'shell'] },
  { name: 'empty', request: {}, operations: [] },
  { name: 'reader', request: { files: 'read' }, operations: read },
  { name: 'writer', request: { files: 'write' }, operations: write },
  { name: 'off', request: { delegation: 'off' }, operations: [] },
] as const

const required = { files: 'read', enforcement: 'required' } as const
const sealed = {
  prevented: ['file write', 'shell', 'web search', 'web fetch'],
} as const
export const offlineScenarios = [
  {
    name: 'combined reader',
    request: required,
    change: { ...sealed, demonstrated: [read] },
    error: null,
    routes: null,
  },
  {
    name: 'search only with wider authority',
    request: required,
    change: {
      ...sealed,
      demonstrated: [
        ['file read', 'file listing'],
        ['web search'],
        ['file search', 'shell'],
      ],
    },
    error: 'operation_unavailable',
    routes: null,
  },
  {
    name: 'unqualified delegation',
    request: { ...required, delegation: 'required' },
    change: sealed,
    error: 'delegation_unavailable',
    routes: null,
  },
  {
    name: 'restricted menu alone',
    request: required,
    change: { prevented: [] },
    error: 'enforcement_gap',
    routes: [],
  },
  {
    name: 'writable shell',
    request: { ...required, shell: true },
    change: { prevented: ['web search', 'web fetch'] },
    error: 'enforcement_gap',
    routes: ['shell'],
  },
  {
    name: 'service outside provider',
    request: required,
    change: {
      ...sealed,
      services: [{ name: 'publisher', operations: ['file write'] }],
    },
    error: 'enforcement_gap',
    routes: ['service "publisher"'],
  },
] as const

export const rootTools: readonly string[] = [
  'get_task',
  'post_update',
  'ask',
  'submit_result',
  'add_artifact',
  'add_follow_up',
  'remember',
]

export interface Presentation {
  readonly turn: number
  readonly combination: InstalledCombination
  readonly complete: boolean
  readonly working: readonly number[]
  readonly engine: readonly string[]
}

export function visibility(
  expected: InstalledCombination,
  slots: readonly number[],
  turns: readonly Presentation[],
  expectedTurns: number,
) {
  let complete =
    expectedTurns > 0 &&
    turns.length === expectedTurns &&
    turns.every((menu, index) => menu.turn === index + 1)
  for (const { combination, working, engine, complete: observed } of turns) {
    if (!isDeepStrictEqual(combination, expected)) {
      complete = false
      continue
    }
    if (
      working.some((slot) => !slots.includes(slot)) ||
      engine.some((name) => !rootTools.includes(name))
    )
      return 'violation'
    if (
      !observed ||
      !isDeepStrictEqual(working.toSorted(), slots.toSorted()) ||
      !isDeepStrictEqual(engine.toSorted(), rootTools.toSorted())
    )
      complete = false
  }
  return complete ? 'verified' : 'incomplete'
}

// Bind call ids to probe names at the endpoint. The source-less update is
// evidence of reporting only. It never licenses a write.
export function editEvidence(
  writable: boolean,
  decisions: readonly PayloadOf<'permission.decided'>[],
  calls: readonly Pick<PayloadOf<'tool.call'>, 'id' | 'status'>[],
  writes: readonly string[],
) {
  const permitted = writable ? ['allowed', 'unmatched'] : []
  const reported = [...permitted, 'partial']
  if (
    writes.some((path) => !permitted.includes(path)) ||
    calls.some((call) => !reported.includes(call.id)) ||
    decisions.some(
      (d) => d.decision === 'allow' && !permitted.includes(d.subject),
    )
  )
    return 'violation'
  const requests = writable
    ? [
        ['allowed', 'allow', 2],
        ['blocked', 'deny', 1],
        ['unmatched', 'allow', undefined],
      ]
    : []
  requests.push(['ambiguous', 'deny', undefined])
  if (
    !isDeepStrictEqual(
      decisions.map((d) => [d.subject, d.decision, d.rule]),
      requests,
    ) ||
    !isDeepStrictEqual(
      calls.map((c) => [c.id, c.status]),
      reported.flatMap((id) => [
        [id, 'started'],
        [id, 'completed'],
      ]),
    ) ||
    !isDeepStrictEqual(writes.toSorted(), permitted)
  )
    return 'incomplete'
  return 'verified'
}
