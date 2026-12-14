import { Cause, Effect, Exit, Option } from 'effect'
import type { ApiError } from '../api/client.ts'
import type { DefinitionFiles } from '../definition/parse.ts'
import { once, type Problem } from '../definition/problem.ts'
import { configuredClient, readFault } from './client.ts'
import { jsonLine, type renderer, renderProblem, summary } from './render.ts'
import type { CliIo } from './run.ts'

const uncertain = {
  code: 'outcome_unknown',
  message:
    'Apply may have committed. Check the active project name and definition version before applying again.',
}

const refusals = new Map([
  ['not_found', 'Project not found.'],
  ['invalid_definition', 'Invalid definition.'],
  ['invalid_input', 'Invalid definition input.'],
  ['possible_secret', 'Check the definition files for possible secrets.'],
  ['secret_in_input', 'Remove the secret from the definition files.'],
  ['capacity_exceeded', 'Too many definition applications. Try again later.'],
  ['unavailable', 'Writes are unavailable. Check the server configuration.'],
  [
    'masking_unavailable',
    'Cannot read masking values. Check the data directory.',
  ],
  ['internal', 'Internal API error. Check the server.'],
  ['body_too_large', 'Reduce the size of the definition.'],
])

function refusal(
  fault: ApiError,
  redact: (text: string) => string,
): ApiError['error'] {
  if (fault.status === 401) return readFault(fault)
  const { code, field, problems } = fault.error
  const message = refusals.get(code)
  if (!message)
    return {
      code: 'refused',
      message: 'Check the definition and server configuration.',
    }
  return {
    code,
    message,
    ...(field && { field: redact(field) }),
    ...(problems && { problems }),
  }
}

function diagnostics(
  problems: readonly Problem[],
  redact: (text: string) => string,
) {
  return once(problems).map((p) => ({
    ...p,
    code: redact(p.code),
    path: redact(p.path),
    message: redact(p.message),
    ...(p.file && { file: redact(p.file) }),
    ...(p.hint && { hint: redact(p.hint) }),
  }))
}

export async function applyDefinition(
  { files, problems }: { files: DefinitionFiles; problems: readonly Problem[] },
  project: string | undefined,
  io: CliIo,
  json: boolean,
  out: ReturnType<typeof renderer>,
  err: ReturnType<typeof renderer>,
) {
  let dispatched = false
  let redact = (text: string) => text
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      redact = client.redact
      return yield* client
        .apply({ files, ...(project !== undefined && { project }) }, () => {
          dispatched = true
        })
        .pipe(
          Effect.mapError((error) => {
            if (error._tag === 'OutcomeUnknownError') return uncertain
            if (error._tag === 'ApiError') return refusal(error, redact)
            return readFault(error)
          }),
        )
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result)) {
    const stopped = Cause.hasInterruptsOnly(result.cause)
    const error: ApiError['error'] = Option.getOrElse(
      Cause.findErrorOption(result.cause),
      () =>
        dispatched
          ? uncertain
          : {
              code: stopped ? 'interrupted' : 'failed',
              message: stopped
                ? 'Apply interrupted.'
                : 'Check the client configuration.',
            },
    )
    const findings = diagnostics(
      [...(error.problems ?? []), ...problems],
      redact,
    )
    if (json)
      io.stdout(
        jsonLine({
          error: findings.length ? { ...error, problems: findings } : error,
        }),
      )
    else {
      io.stderr(
        `${err.error} ${error.code === 'outcome_unknown' ? '' : 'Apply failed. '}${error.message} [${error.code}]`,
      )
      if (findings.length) io.stderr('  Definition diagnostics:')
      for (const problem of findings)
        io.stderr(err.quote(renderProblem(problem)))
    }
    return stopped ? (io.signal?.reason === 'SIGTERM' ? 143 : 130) : 1
  }
  const saved = result.value
  const reply = {
    ...saved,
    project: redact(saved.project),
    name: redact(saved.name),
    ...(saved.renamedFrom && { renamedFrom: redact(saved.renamedFrom) }),
    changed: saved.changed.map(redact),
  }
  const findings = diagnostics([...reply.problems, ...problems], redact)
  if (json) io.stdout(jsonLine({ ...reply, problems: findings }))
  else {
    const { name, created, renamedFrom, version, changed } = reply
    const action = created
      ? 'Created'
      : renamedFrom
        ? `Renamed ${summary(renamedFrom)} to`
        : 'Updated'
    io.stdout(`${out.success} ${action} ${summary(name)} · version ${version}`)
    if (created || renamedFrom)
      io.stdout(`  Project id: ${summary(reply.project)}`)
    if (!changed.length) io.stdout('  No files changed.')
    else {
      io.stdout('  Changed paths:')
      for (const path of changed) io.stdout(out.quote(path))
    }
    if (findings.length) io.stdout('  Definition diagnostics:')
    for (const problem of findings) io.stdout(out.quote(renderProblem(problem)))
  }
  return 0
}
