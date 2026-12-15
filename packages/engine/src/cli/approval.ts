import { Effect, Exit, Schema } from 'effect'
import { FileManifest, type TaskDetail } from '../api/contract.ts'
import { isObject } from '../store/structure.ts'
import { configuredClient, readFault, reportReadFailure } from './client.ts'
import { jsonLine, type renderer, summary } from './render.ts'
import type { CliIo } from './run.ts'
import { incompatible, snapshot } from './show.ts'

type Task = typeof TaskDetail.Type
type Style = ReturnType<typeof renderer>

export const stale = {
  code: 'digest_mismatch',
  message: 'Approval changed. Inspect the current opening.',
}
const subjectRemoved = {
  code: 'subject_removed',
  message: 'The approval subject was removed.',
}
const closed = {
  code: 'not_open',
  message: 'No open approval at this gate. Check the task.',
}

export function checkApproval(task: Task, gate: string, digest?: string) {
  const current = task.gates.find(
    (g) => g.gate === gate && g.kind === 'approval',
  )
  if (!current) return closed
  if (current.removed) return subjectRemoved
  if (digest && digest !== current.digest) return stale
  return current
}

export const readApproval = Effect.fnUntraced(function* (
  client: Effect.Success<ReturnType<typeof configuredClient>>,
  id: string,
  approval: Task['gates'][number],
) {
  const opening = yield* client.gate(id, approval.gate).pipe(
    Effect.mapError((error) => {
      if (error._tag === 'IntegrityError') return incompatible
      if (error._tag === 'ApiError') {
        if (error.error.code === 'subject_removed') return subjectRemoved
        if (error.error.code === 'not_open') return closed
      }
      return readFault(error)
    }),
  )
  if (
    opening.kind !== 'approval' ||
    opening.digest !== approval.digest ||
    opening.entry !== approval.entry
  )
    return yield* Effect.fail(stale)
  // Why check the count: an ordinary result can itself contain a files field.
  if (approval.fileCount === 0) return { opening, files: [] }
  if (!opening.salt) return yield* Effect.fail(incompatible)
  const { files } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ files: FileManifest }),
  )(opening.subject).pipe(Effect.mapError(() => incompatible))
  if (files.length !== approval.fileCount)
    return yield* Effect.fail(incompatible)
  return { opening, files }
})

export const review = Effect.fnUntraced(function* (
  client: Effect.Success<ReturnType<typeof configuredClient>>,
  task: Task,
  gate: string,
) {
  const approval = checkApproval(task, gate)
  if ('code' in approval) return yield* Effect.fail(approval)
  const { opening } = yield* readApproval(client, task.id, approval)
  return {
    ...opening,
    reference: `${task.projectName}#${task.number}`,
    subjectReference: approval.subject,
    fileCount: approval.fileCount,
    download: approval.fileCount
      ? `nigel task download ${task.id} --approval ${gate} --digest ${opening.digest} -o evidence`
      : null,
  }
})

export function renderReview(
  value: Effect.Success<ReturnType<typeof review>>,
  out: Style,
) {
  const {
    task,
    reference,
    gate,
    entry,
    role,
    description,
    subjectReference: source,
    subject,
    digest,
    download,
  } = value
  const lines = [
    `> ${out.heading(summary(reference))}  ${task}`,
    `  Approval: ${gate}, entry ${entry} (${summary(role)})`,
  ]
  if (description)
    lines.push('', 'Gate description:', out.quoteLines(description))
  const ref = source
    ? [source.stage, source.field].filter(Boolean).join('.')
    : 'files'
  lines.push('', out.heading(`Subject: ${summary(ref)}`))
  const fields = isObject(subject) ? Object.entries(subject) : []
  const quoteValue = (field: unknown) =>
    out.quoteLines(
      typeof field === 'string' ? field : JSON.stringify(field, null, 2),
    )
  if (!fields.length) lines.push(quoteValue(subject))
  for (const [key, field] of fields) {
    const label =
      key === 'files' && download
        ? 'File manifest'
        : typeof field === 'string'
          ? 'Text field'
          : 'JSON field'
    lines.push(
      '',
      `${label}:`,
      out.quote(JSON.stringify(key)),
      quoteValue(field),
    )
  }
  lines.push('', out.dim(`Digest: ${digest}`))
  if (download)
    lines.push(
      '',
      'Approval covers these exact versions. Download is optional:',
      `  ${out.command(download)}`,
    )
  return lines.join('\n')
}

export async function showApproval(
  id: string,
  gate: string,
  io: CliIo,
  json: boolean,
  out: Style,
  err: Style,
) {
  const result = await Effect.runPromiseExit(
    Effect.gen(function* () {
      const client = yield* configuredClient(io.env ?? {})
      return yield* review(client, yield* snapshot(client, id), gate)
    }),
    { signal: io.signal },
  )
  if (Exit.isFailure(result))
    return reportReadFailure(
      result.cause,
      io,
      json,
      err,
      'Approval inspection interrupted.',
    )
  io.stdout(json ? jsonLine(result.value) : renderReview(result.value, out))
  return 0
}
