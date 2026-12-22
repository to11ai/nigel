import {
  accessSync,
  constants,
  existsSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { join, sep } from 'node:path'
import { Effect, Result, Schema } from 'effect'
import { testedCombination } from './claude-tools.ts'
import {
  type HarnessAdapter,
  HarnessStartError,
  type SessionSpec,
} from './types.ts'

export interface ClaudeInstallation {
  readonly command: readonly string[]
  readonly executable: string
  readonly wrapperVersion: string
}

type Starter = (
  installation: ClaudeInstallation,
  spec: SessionSpec,
) => ReturnType<HarnessAdapter['start']>

const client = '@agentclientprotocol/sdk'
const wrapper = '@agentclientprotocol/claude-agent-acp'
const sdk = '@anthropic-ai/claude-agent-sdk'
const shipped = {
  client: '2.15.0',
  wrapper: '0.117.1',
  wrapperClient: '2.14.0',
  sdk: '0.3.341',
  code: '2.1.341',
}

const version = Schema.String.check(
  Schema.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/),
  Schema.isMaxLength(50),
)
const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({
    name: Schema.String,
    version,
    bin: Schema.optionalKey(
      Schema.Struct({ 'claude-agent-acp': Schema.String }),
    ),
    claudeCodeVersion: Schema.optionalKey(version),
  }),
)

function localPackage(root: string, name: string, dependency = false) {
  const direct = join(root, 'node_modules', name)
  // Why: pnpm puts a scoped package's dependencies beside it in its own node_modules.
  const path = realpathSync(
    dependency && !existsSync(direct) ? join(root, '../..', name) : direct,
  )
  const manifest = decodeManifest(
    JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')),
  )
  if (manifest.name !== name) throw new Error(name)
  return { path, manifest }
}

function fileIn(path: string, name: string, mode = constants.R_OK) {
  const file = realpathSync(name)
  if (!file.startsWith(path + sep) || !statSync(file).isFile())
    throw new Error(name)
  accessSync(file, mode)
  return file
}

function entry(root: string, name: string, path: string) {
  fileIn(path, createRequire(join(root, 'package.json')).resolve(name))
}

const musl =
  process.platform === 'linux' &&
  !(
    'glibcVersionRuntime' in
    (process.report.getReport() as { header: object }).header
  )
const native = `${sdk}-${process.platform}-${process.arch}${musl ? '-musl' : ''}`
const binary = process.platform === 'win32' ? 'claude.exe' : 'claude'

function inspect(root: string, wrapperRoot: string) {
  const acp = localPackage(root, client)
  entry(root, `${client}/experimental/v2`, acp.path)
  const agent = localPackage(wrapperRoot, wrapper)
  if (!agent.manifest.bin) throw new Error(wrapper)
  const bin = fileIn(
    agent.path,
    join(agent.path, agent.manifest.bin['claude-agent-acp']),
  )
  const peer = localPackage(agent.path, client, true)
  entry(agent.path, `${client}/experimental/v2`, peer.path)
  const library = localPackage(agent.path, sdk, true)
  if (!library.manifest.claudeCodeVersion) throw new Error(sdk)
  entry(agent.path, sdk, library.path)
  const platform = localPackage(library.path, native, true)
  const executable = fileIn(
    platform.path,
    join(platform.path, binary),
    constants.X_OK,
  )
  const actual = {
    client: acp.manifest.version,
    wrapper: agent.manifest.version,
    wrapperClient: peer.manifest.version,
    sdk: library.manifest.version,
    platform: platform.manifest.version,
    code: library.manifest.claudeCodeVersion,
  }
  return {
    actual,
    installation: {
      command: [process.execPath, bin],
      executable,
      wrapperVersion: actual.wrapper,
    },
  }
}

function versions(found: typeof shipped & { platform: string }) {
  return [
    `${client}@${found.client}`,
    `${wrapper}@${found.wrapper}`,
    `wrapper:${client}@${found.wrapperClient}`,
    `${sdk}@${found.sdk}`,
    `${native}@${found.platform}`,
    `claude-code@${found.code}`,
  ]
}

const engine = join(import.meta.dirname, '../..')
type Candidate = Readonly<Omit<typeof shipped, 'client'> & { root: string }>

export const claudeCodeAdapter = (start: Starter, root = engine) =>
  adapter(start, root)

export const claudeCodeForAcceptance = (
  start: Starter,
  candidate: Candidate,
  root = engine,
) => adapter(start, root, candidate)

const installation = Effect.fnUntraced(function* (
  root: string,
  candidate?: Candidate,
) {
  const selected = { ...(candidate ?? shipped), client: shipped.client }
  const expected = versions({ ...selected, platform: selected.sdk })
  const wrapperRoot = candidate ? candidate.root : root
  const fault = (cause: unknown, detail: string) =>
    new HarnessStartError({
      reason: 'harness_version',
      message: `${detail} Install ${client}@${selected.client} and ${wrapper}@${selected.wrapper} with optional platform dependencies, then restart the runner. Expected ${expected.slice(2).join(', ')}.`,
      cause,
    })
  const check = Effect.try({
    try: () => inspect(root, wrapperRoot),
    catch: (cause) =>
      fault(cause, 'Claude Code installation missing or unreadable.'),
  })
  const checked = yield* Effect.result(check)
  const found = Result.isSuccess(checked)
    ? versions(checked.success.actual)
    : undefined
  const validate = (local: ReturnType<typeof inspect>) => {
    const observed = versions(local.actual)
    if (observed.some((value, i) => value !== expected[i]))
      return fault(undefined, `Found ${observed.join(', ')}.`)
  }
  const refused = Result.isFailure(checked)
    ? checked.failure
    : validate(checked.success)
  return { check, validate, found, refused }
})

export const claudeInstallationProblem = (root = engine) =>
  installation(root).pipe(Effect.map(({ refused }) => refused?.message))

const adapter = Effect.fnUntraced(function* (
  start: Starter,
  root: string,
  candidate?: Candidate,
): Effect.fn.Return<HarnessAdapter> {
  const { check, validate, found, refused } = yield* installation(
    root,
    candidate,
  )
  const pins = found && [
    candidate ? 'selection@operator-acceptance' : 'selection@shipped',
    ...found,
  ]
  return {
    name: 'claude-code',
    engineTools: 'http',
    versions: pins,
    inspect: Effect.fnUntraced(function* (_sandbox, model) {
      if (refused) return
      const local = yield* Effect.result(check)
      if (Result.isFailure(local) || validate(local.success)) return
      return testedCombination(pins, model)
    }),
    capabilities: {
      resume: false,
      injectMidTurn: false,
      interrupt: false,
      permissionRequests: false,
      usage: !candidate,
      isolatedSettings: false,
      modelRoute: false,
      clientTools: false,
      backgroundList: false,
      compaction: false,
      subAgents: false,
    },
    start: Effect.fnUntraced(function* (spec: SessionSpec) {
      if (refused) return yield* refused
      const local = yield* check
      const mismatch = validate(local)
      if (mismatch) return yield* mismatch
      if (
        spec.inventory &&
        (candidate ||
          (spec.inventory.qualification !== null &&
            !testedCombination(pins, spec.model)))
      )
        return yield* new HarnessStartError({
          reason: 'protocol',
          message:
            'This Claude Code installation has no matching tool qualification.',
          cause: undefined,
        })
      return yield* start(local.installation, spec)
    }),
  }
})
