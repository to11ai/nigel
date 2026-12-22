import { type Effect, Schema, type Scope, type Stream } from 'effect'
import type { LaunchQualification } from '../definition/run-spec.ts'
import type { QualifiedTools } from '../definition/working-tools.ts'
import type { AttemptRefusedError } from '../runs/errors.ts'
import type { ToolReply } from '../runs/tool-call.ts'
import type { Sandbox } from '../sandbox/types.ts'
import type { PayloadOf } from '../store/event-types.ts'

export class HarnessStartError extends Schema.TaggedError<HarnessStartError>()(
  'HarnessStartError',
  {
    reason: Schema.Literals([
      'harness_version',
      'tool_server',
      'protocol',
      'login',
      'mode_not_confirmed',
      'not_started',
    ]),
    requestedMode: Schema.optionalKey(Schema.String),
    foundMode: Schema.optionalKey(Schema.String),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export class HarnessError extends Schema.TaggedError<HarnessError>()(
  'HarnessError',
  {
    reason: Schema.Literals(['harness_gone', 'protocol']),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type InstalledCombination = Pick<
  QualifiedTools,
  'harness' | 'versions' | 'model' | 'provider' | 'placement' | 'services'
>

export interface HarnessAdapter {
  readonly name: string
  readonly capabilities: {
    readonly resume: boolean
    readonly injectMidTurn: boolean
    readonly interrupt: boolean
    readonly permissionRequests: boolean
    readonly usage: boolean
    readonly isolatedSettings: boolean
    readonly modelRoute: boolean
    readonly clientTools: boolean
    readonly backgroundList: boolean
    readonly compaction: boolean
    readonly subAgents: boolean
  }
  readonly engineTools: 'http' | 'call'
  readonly skillsFolder?: string
  readonly versions?: ReadonlyArray<string>
  /** Observe the prepared installation without starting a session. */
  inspect?(
    sandbox: Sandbox,
    model: string | undefined,
  ): Effect.Effect<InstalledCombination | undefined>
  start(
    spec: SessionSpec,
  ): Effect.Effect<Session, HarnessStartError, Scope.Scope>
}

export interface SessionSpec {
  readonly policy?: LaunchQualification['policy']
  readonly inventory?: LaunchQualification['inventory']
  readonly delegation: boolean
  readonly sandbox: Sandbox
  readonly instructions: string
  readonly model?: string
  readonly env: Readonly<Record<string, string>>
  readonly tools: EngineTools
}

export interface EngineTools {
  readonly address: string
  readonly token: string
  readonly tools: ReadonlyArray<{
    readonly name: string
    readonly description: string
    readonly inputSchema: Readonly<Record<string, unknown>>
  }>
  call(
    name: string,
    args: unknown,
  ): Effect.Effect<ToolReply, AttemptRefusedError>
  readonly connected: Effect.Effect<void>
}

export interface Session {
  /** Confirmed by the adapter before the first prompt. */
  readonly inventory?: LaunchQualification['inventory']
  /** A session can still reject its server while the runner awaits discovery. */
  readonly ready?: Effect.Effect<void, HarnessStartError>
  readonly events: Stream.Stream<HarnessEvent, HarnessError>
  readonly raw: Stream.Stream<Uint8Array>
  send(
    message: string,
    key: string,
  ): Effect.Effect<'during_turn' | 'next_turn' | 'not_delivered', HarnessError>
  interrupt(): Effect.Effect<void, HarnessError>
  decidePermission(
    requestId: string,
    decision: 'allow' | 'deny',
  ): Effect.Effect<void, HarnessError>
}

export type StopReason =
  | 'end'
  | 'cancelled'
  | 'refused'
  | 'limit'
  | 'login'
  | 'quota'
  | 'owner_limit'
  | 'rate_limit'
  | 'overloaded'
  | 'unreachable'
  | 'unsupported'
  | 'error'

/** A slot in the qualified inventory or an identified server tool. */
type ToolSource =
  | number
  | { readonly server: string; readonly tool: string }
  | 'prohibited'

export type HarnessEvent =
  | ({
      readonly type: 'sub_agent'
      readonly status: 'started'
    } & PayloadOf<'sub_agent.started'>)
  | {
      readonly type: 'sub_agent'
      readonly status: 'finished' | 'failed' | 'cancelled'
      readonly execution: number
    }
  | { readonly type: 'message'; readonly text: string }
  | ({
      readonly type: 'tool_call'
      readonly source?: ToolSource
      readonly subAgent?: string
    } & Omit<PayloadOf<'tool.call'>, 'sub_agent'>)
  | ({ readonly type: 'usage' } & PayloadOf<'usage'>)
  | {
      readonly type: 'permission'
      readonly source?: ToolSource | undefined
      readonly id: string
      readonly kind: PayloadOf<'tool.call'>['kind']
      readonly subject: string
      readonly title: string
    }
  | { readonly type: 'notice'; readonly text: string }
  | { readonly type: 'compaction'; readonly summary?: string }
  | {
      readonly type: 'turn_end'
      readonly delivered: number
      /** The session restarted by itself and took no message during the turn. */
      readonly unprompted?: true
      readonly reason: StopReason
      readonly detail?: string
      readonly resetAt?: string
      readonly background: ReadonlyArray<string>
    }
