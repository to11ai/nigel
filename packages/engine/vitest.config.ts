import { availableParallelism } from 'node:os'
import { configDefaults, defineConfig } from 'vitest/config'
import {
  BaseSequencer,
  type Reporter,
  type TestSpecification,
} from 'vitest/node'
import { journeyTags } from './test/e2e/limits.ts'
import TimingReporter from './test/helpers/timing-reporter.ts'

class StaggerFactory extends BaseSequencer {
  override async sort(files: TestSpecification[]) {
    const ordered = await super.sort(files)
    const count = ordered.filter(
      (file) => file.project.name === 'database',
    ).length
    for (const [name, position] of [
      ['reviews', Math.floor(count * 0.5)],
      ['planning', Math.floor(count * 0.75)],
      // Why last: the four-round comparison competes with every busy worker.
      ['conformance', ordered.length],
    ] as const) {
      const index = ordered.findIndex((file) =>
        file.moduleId.endsWith(`/test/factory/${name}.test.ts`),
      )
      if (index < 0) continue
      const moved = ordered.splice(index, 1)
      ordered.splice(position, 0, ...moved)
    }
    return ordered
  }
}

// Why one list: every new test file runs in exactly one project, even when
// it belongs to a new folder.
const pure = [
  'test/api/body.test.ts',
  'test/api/health.test.ts',
  'test/{definition,guards,harness,sandbox}/**/*.test.ts',
  'test/e2e/scenarios.test.ts',
  'test/effect.test.ts',
  'test/engine/{digest,input}.test.ts',
  'test/local/{consent,folder}.test.ts',
  'test/runner/{blobs,plugins,tools}.test.ts',
  'test/runs/input.test.ts',
  'test/store/{canonical,cursor,defaults,event,event-types,hash,ids,input,recent,vectors}.test.ts',
]

export default defineConfig(({ mode }) => {
  const local = mode === 'timings'
  const timing = local || process.env.CI === 'true'
  const pending = new Set<string>()
  const inventory: Reporter = {
    onTestRunStart(files) {
      pending.clear()
      for (const { moduleId } of files) {
        if (pending.has(moduleId))
          throw new Error(`Repeated test file: ${moduleId}`)
        pending.add(moduleId)
      }
    },
    onTestRunEnd(files, errors, reason) {
      if (reason !== 'passed' || errors.length) return
      for (const { moduleId } of files) {
        if (!pending.delete(moduleId))
          throw new Error(`Unexpected test result: ${moduleId}`)
      }
      if (pending.size) {
        throw new Error(`Unfinished test files: ${[...pending].join(', ')}`)
      }
    },
  }
  return {
    plugins: [
      {
        name: 'stagger-factory',
        // Why: setting the sequencer before Vitest resolves CLI options would
        // override its seeded file shuffle.
        configureVitest({ vitest }) {
          const sequence = vitest.config.sequence
          if (sequence.sequencer === BaseSequencer)
            sequence.sequencer = StaggerFactory
        },
      },
    ],
    test: {
      reporters: [
        ...configDefaults.reporters,
        ...(timing ? [new TimingReporter(local)] : []),
        inventory,
      ],
      allowOnly: false,
      // Why a minute: the ceiling stops a hung test or hook. A slow machine must
      // not fail one that still makes progress.
      testTimeout: 60_000,
      hookTimeout: 60_000,
      // Why: a fork waiting on PostgreSQL or a child leaves room for another file.
      maxWorkers: Math.min(4, availableParallelism()),
      tags: [{ name: 'tied-time' }, ...journeyTags],
      projects: [
        { extends: true, test: { name: 'pure', include: pure } },
        {
          extends: true,
          test: {
            name: 'database',
            include: ['test/**/*.test.ts'],
            exclude: pure,
            setupFiles: timing ? ['test/setup/timing.ts'] : [],
            globalSetup: ['test/setup/database.ts'],
          },
        },
      ],
      // A file runs its tests one after the other, also those marked as
      // concurrent. Why: tests that change shared defaults or spy on a module
      // would otherwise affect each other. Files still run side by side.
      sequence: { concurrent: false },
      maxConcurrency: 1,
    },
  }
})
