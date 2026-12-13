// A runner claims the queued run of the oldest task that it can execute, and
// the claim starts an attempt with a lease (see Runs and leases in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).

import { Cause, DateTime, Effect, Exit, Option, Schema } from 'effect'
import type { RunSpec } from '../definition/run-spec.ts'
import {
  type QualifiedTools,
  qualificationKey,
} from '../definition/working-tools.ts'
import { faultOf } from '../engine/background.ts'
import { needDecision } from '../engine/decision.ts'
import { engine } from '../engine/enter.ts'
import type { PromptLimits } from '../engine/prompt.ts'
import { type BuiltSpec, buildSpec, recordSpec } from '../engine/spec.ts'
import {
  Database,
  type DatabaseError,
  type NoAnswerError,
} from '../store/database.ts'
import { defaults } from '../store/defaults.ts'
import { noUsage } from '../store/event-types.ts'
import { Text, TextMap } from '../store/input.ts'
import type { NotFoundError } from '../store/not-found.ts'
import { withTask } from '../store/with-task.ts'
import { Admission } from './admission.ts'
import { RunnerInputError } from './errors.ts'
import { lockRun, wantsRun } from './fence.ts'
import { runnerInput } from './input.ts'

const halfRefused =
  'holds half of a character pair, which the thread cannot record'

const Claim = Schema.Struct({
  /** The id of the runner, which the control plane takes from the runner. */
  runner: Text,
  /** The sandbox providers that the runner has. */
  providers: Schema.Array(Text),
  /** For each harness type, the versions that the adapters of the runner name. */
  harnesses: TextMap(Schema.Array(Text)),
  /** Harness types qualified for native delegation on this runner. */
  subAgents: Schema.optionalKey(Schema.Array(Text)),
})

/** What a runner claims with. */
export type Claim = typeof Claim.Type

export interface Assignment {
  readonly task: string
  readonly stage: string
  readonly entry: number
}

interface Recovery {
  readonly pinned: ReadonlySet<string>
  readonly reads: ReadonlyArray<string>
  /** A synchronous check of local authority at admission. */
  readonly permits: (spec: RunSpec) => boolean
}

/** Controller settings, never part of a runner's request. */
export interface ClaimOptions {
  /** Qualifications across the queued projects and definition versions. */
  readonly workingTools?: readonly QualifiedTools[]
  readonly recover?: (
    assignment: Assignment,
  ) => Effect.Effect<
    Recovery | 'blocked' | undefined,
    DatabaseError | NoAnswerError | NotFoundError,
    Database
  >
  /** The limits of the prompt of an agent run. */
  readonly prompt?: PromptLimits
  /** The producers visible in an agent's prompt, task tool and file handoff. */
  readonly reads?: ReadonlyArray<string>
}

/** What the runner gets for the attempt that its claim started. */
export interface Claimed {
  readonly run: string
  /** Every later call names the run and this attempt. */
  readonly attempt: number
  readonly leaseMs: number
  readonly heartbeatMs: number
  readonly task: string
  readonly project: string
  readonly stage: string
  readonly kind: 'agent' | 'action'
  readonly spec: RunSpec
  /** Local recovery only. Preparation can outlive the permission to continue. */
  readonly recheck?: () => boolean
}

/**
 * Claims a queued run whose provider the runner has: the oldest task first,
 * and within one task the oldest run. It reads the candidates without a lock
 * and tries each in a change to its task, which locks the task and then the
 * run. It takes the first run that is still queued, whose time for a next
 * try has come, and that its task wants, and writes nothing for the others.
 * It gives nothing when it finds none. The change that takes the run builds
 * its spec and appends `run.spec` after `run.started`. A spec that cannot be
 * built or recorded starts no run: because the prompt would hold removed
 * content, because the thread cannot record the prompt after its cut, or
 * because a value of `with` cannot be worked out, and then the change
 * appends the `condition.evaluated` of the fault. The task needs a decision,
 * which cancels the queued run, and the claim goes on with the next run.
 *
 * A run whose change fails is passed over: the change wrote nothing, so the
 * run stays queued, the log names the run, its task and the class of the
 * fault, and the claim goes on with the next run. Why: the oldest task comes
 * first in every claim, so a run that cannot be claimed would otherwise stop
 * every run behind it, of every project. A change that got no answer from
 * the database fails the claim with its `NoAnswerError`. An id of the
 * runner that is empty, an id, a provider, or a type or a version of a
 * harness that holds a zero character, an id of the runner or a version
 * that holds half of a character pair, and a type of harness with more
 * versions or a longer version than `defaults.harness` allows, are a
 * `RunnerInputError`, and nothing is claimed. Why the versions: `run.spec`
 * holds those of the type of the agent, and the check of a definition
 * counts them at these limits.
 */
export const claimRun = runnerInput(
  Claim,
  (claim: Claim, _options?: ClaimOptions) => claim,
  (claim, _given, options = {}) =>
    Effect.gen(function* () {
      if (claim.runner === '') {
        return yield* new RunnerInputError({
          input: 'runner',
          message: 'a runner claims with its id, which is not empty',
        })
      }
      // Why only these two: the id of the runner and the versions reach an
      // event, and the canonical form of an event refuses half of a
      // character pair. A provider and a type of harness reach none.
      if (!claim.runner.isWellFormed()) {
        return yield* new RunnerInputError({
          input: 'runner',
          message: `the id of the runner ${halfRefused}`,
        })
      }
      const { versions, versionBytes } = defaults.harness
      for (const named of Object.values(claim.harnesses)) {
        if (named.some((version) => !version.isWellFormed())) {
          return yield* new RunnerInputError({
            input: 'harnesses',
            message: `a version of a harness ${halfRefused}`,
          })
        }
        if (
          named.length > versions ||
          named.some(
            (version) => Buffer.byteLength(version, 'utf8') > versionBytes,
          )
        ) {
          return yield* new RunnerInputError({
            input: 'harnesses',
            message: `a claim names at most ${versions} versions of one type of harness, each of at most ${versionBytes} bytes in UTF-8`,
          })
        }
      }
      const subAgents = new Set(claim.subAgents)
      const workingTools =
        options.workingTools &&
        Map.groupBy(options.workingTools, qualificationKey)
      const admission = yield* Admission
      const admit = yield* admission.select
      if (!admit) return undefined
      const database = yield* Database
      const candidates = yield* database.query(
        `select id, task, stage, entry, attempt from runs
        where state = 'queued' and provider = any($1)
        order by task, id`,
        [claim.providers],
      )
      for (const candidate of candidates) {
        const change = Effect.gen(function* () {
          const recovery =
            options.recover &&
            (yield* options.recover({
              task: String(candidate.task),
              stage: String(candidate.stage),
              entry: Number(candidate.entry),
            }))
          return yield* withTask(String(candidate.task), (context) =>
            Effect.gen(function* () {
              const { tx, task, at, append } = context
              const run = yield* lockRun(tx, task.id, String(candidate.id))
              if (
                run?.state !== 'queued' ||
                (options.recover &&
                  run.attempt !== (candidate.attempt ?? undefined)) ||
                (run.nextTry !== undefined &&
                  DateTime.toEpochMillis(at) < run.nextTry.getTime()) ||
                !(yield* wantsRun(context, run))
              ) {
                return undefined
              }
              if (recovery === 'blocked') {
                yield* needDecision(context, 'recovery_blocked', run.stage)
                return undefined
              }
              const reads = recovery?.reads ?? options.reads
              const attempt = (run.attempt ?? 0) + 1
              // Why the payload of `run.spec` before the run starts: a spec
              // that the thread cannot record refuses the claim, and nothing
              // of the attempt is written then.
              const built = yield* buildSpec(
                context,
                run,
                attempt,
                {
                  runner: claim.runner,
                  harnesses: claim.harnesses,
                  subAgents,
                  workingTools,
                },
                options.prompt,
                reads,
                recovery?.pinned,
              ).pipe(
                Effect.flatMap(
                  Effect.fnUntraced(function* (spec: BuiltSpec | undefined) {
                    if (spec === undefined) return undefined
                    const record = yield* recordSpec(
                      context,
                      spec,
                      run.stage,
                      options.prompt,
                    )
                    return { ...spec, record }
                  }),
                ),
                Effect.catchTag('SpecRefusedError', (refused) =>
                  Effect.gen(function* () {
                    if (refused.evaluated !== undefined) {
                      yield* append({
                        type: 'condition.evaluated',
                        payload: refused.evaluated,
                        actor: engine,
                      })
                    }
                    yield* needDecision(
                      context,
                      refused.reason,
                      refused.stage,
                      refused.missing === undefined
                        ? {}
                        : {
                            files: [
                              { fault: 'missing', paths: [refused.missing] },
                            ],
                          },
                    )
                    return undefined
                  }),
                ),
              )
              if (built === undefined) return undefined
              if (recovery && !recovery.permits(built.spec)) {
                yield* needDecision(context, 'recovery_blocked', run.stage)
                return undefined
              }
              // A writer may have invalidated the selection while the claim
              // waited for the task. Only a committed reply can dispatch.
              if (!admit(run.id, attempt, recovery && task.id)) return undefined
              const { leaseMs, heartbeatMs } = defaults.lease
              yield* tx.query(
                `update runs set state = 'running', holder = $2, deadline = $3,
                    usage = $4, reported_ms = 0, graces = 0, next_try = null,
                    messages = 0, time_limit_of = $5, thread_lines = $6,
                    result_sources = $7
              where id = $1`,
                [
                  run.id,
                  claim.runner,
                  DateTime.toDate(DateTime.add(at, { milliseconds: leaseMs })),
                  JSON.stringify(noUsage),
                  built.spec.timeLimitOf,
                  built.threadLines,
                  run.kind === 'agent' ? (reads ?? null) : null,
                ],
              )
              yield* append({
                type: 'run.started',
                payload: {
                  runner: claim.runner,
                  recovery: admission.recovery,
                  ...(built.spec.catalogue.length === 0
                    ? {}
                    : {
                        handoff: built.spec.catalogue.flatMap(
                          ({ available, cursor }) =>
                            available ? [cursor] : [],
                        ),
                      }),
                  ...(built.omittedFiles?.length
                    ? { omittedFiles: built.omittedFiles }
                    : {}),
                },
                actor: { kind: 'runner', id: claim.runner },
                run: run.id,
                attempt,
              })
              yield* append({
                type: 'run.spec',
                payload: built.record,
                actor: engine,
                run: run.id,
                attempt,
              })
              const recheck =
                recovery &&
                (() =>
                  admission.canRecover(run.id, attempt) &&
                  recovery.permits(built.spec))
              return {
                ...(recheck && { recheck }),
                run: run.id,
                attempt,
                leaseMs,
                heartbeatMs,
                task: task.id,
                project: task.project,
                stage: run.stage,
                kind: run.kind,
                spec: built.spec,
              } satisfies Claimed
            }),
          )
        })
        const exit = yield* Effect.exit(change)
        if (Exit.isSuccess(exit)) {
          if (exit.value !== undefined) return exit.value
          continue
        }
        // Why a lost connection is no fault of the run: the change may have
        // taken the run, and a claim that went on would answer as if it had
        // not.
        if (
          Cause.hasInterruptsOnly(exit.cause) ||
          Cause.findErrorOption(exit.cause).pipe(
            Option.exists((error) => error._tag === 'NoAnswerError'),
          )
        ) {
          return yield* Effect.failCause(exit.cause)
        }
        yield* Effect.logError(
          'a claim passed over a run whose change failed',
          {
            run: String(candidate.id),
            task: String(candidate.task),
            fault: faultOf(exit.cause),
          },
        )
      }
      return undefined
    }),
)
