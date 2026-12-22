import { resolve } from 'node:path'

export const files = ['test/runs/leases.test.ts', 'test/runs/steering.test.ts']
export const probes = [
  { phase: 'control', workers: 1, shuffle: false },
  { phase: 'stress', workers: 1, shuffle: true },
  { phase: 'concurrency', workers: 2, shuffle: false },
] as const
export const campaignPhases = [
  ...probes,
  { phase: 'crash', workers: 1, shuffle: false },
] as const

export function isCaseId(id: unknown): id is string {
  return (
    typeof id === 'string' && id.length <= 64 && /^-?\d+(?:_\d+)*$/.test(id)
  )
}

export function campaignSeed(run: string) {
  return Number(BigInt(run) % 2147483647n) + 1
}

export function settings(seed: number, workers: number, shuffle: boolean) {
  const reporter = resolve(
    import.meta.dirname,
    '../packages/engine/test/helpers/flake-reporter.ts',
  )
  return [
    '--no-cache',
    '--includeTaskLocation',
    `--maxWorkers=${workers}`,
    `--sequence.shuffle=${shuffle}`,
    `--sequence.seed=${seed}`,
    '--reporter=default',
    `--reporter=${reporter}`,
  ]
}
