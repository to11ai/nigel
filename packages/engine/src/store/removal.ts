// Removal: an owner takes the content of one event out of the thread for
// good. A mark stays in its place, the structure stays in the removal event,
// the chain stays whole, and every copy that the state of the task keeps is
// emptied (see What the thread proves in docs/design/tasks-and-process.md).

import { DateTime, Effect, Schema } from 'effect'
import { Admission } from '../runs/admission.ts'
import { canonical } from './canonical.ts'
import { deleteUnreferenced } from './content.ts'
import { type CursorError, positionOf } from './cursor.ts'
import type {
  Database,
  DatabaseError,
  NoAnswerError,
  Row,
  Statements,
} from './database.ts'
import type { Actor, Event } from './event.ts'
import {
  type EventTypeEntry,
  eventTypeOf,
  eventTypes,
  type PayloadOf,
} from './event-types.ts'
import { InputActor, Name, storeInput, Text } from './input.ts'
import type { NotFoundError } from './not-found.ts'
import {
  allowingRemoval,
  isObject,
  isRemovalMark,
  removalsByCursor,
} from './structure.ts'
import { eventColumns, eventOf } from './thread.ts'
import type { TransactionClock } from './transaction-clock.ts'
import { withTask } from './with-task.ts'

type Removed = PayloadOf<'payload.removed'>

/** A copy that a removal emptied. */
export type EmptiedCopy = Removed['emptied'][number]

/** Another event of the task that holds the same content. */
export interface SameContent {
  readonly cursor: string
  readonly type: string
}

/** What a removal replies. */
export type RemovalReply =
  | {
      readonly removed: true
      readonly head: { task: string; cursor: string; hash: string }
      readonly prompts: Removed['prompts']
      readonly runs: Removed['runs']
      readonly emptied: ReadonlyArray<EmptiedCopy>
      readonly deleted: Removed['deleted']
      readonly same: ReadonlyArray<SameContent>
    }
  | {
      readonly removed: false
      /** No event has the cursor, or its payload was removed before. */
      readonly code: 'unknown_event' | 'already_removed'
    }

type Members = Readonly<Record<string, unknown>>

/**
 * Removes the payload of the event at `cursor` of the task, in one change:
 * it deletes the contents that only that event referred to, empties every
 * copy that the state of the task keeps, a steering message among them,
 * deletes each stored prompt and file list that held the event, gives up the
 * raw transcripts of the run that wrote the event, of each run that was
 * handed a message that held it and of each attempt given that content,
 * appends `payload.removed` with the actor and the trust level `person`,
 * and lets the database replace the payload by the mark and take the
 * references to the prompts and lists away. It replies with what it emptied and
 * deleted, and with every other event of the task that holds the same
 * content. An unknown cursor and a payload that was removed before change
 * nothing. A reason with a zero character, and an actor whose id or name
 * holds one, are refused first, and nothing is written. A cursor with one
 * is a `CursorError`, as any cursor that the thread did not give.
 */
export const removePayload = storeInput(
  Schema.Struct({
    task: Name.task,
    reason: Text,
    actor: InputActor,
    cursor: Text,
  }),
  (task: string, cursor: string, reason: string, actor: Actor) => ({
    task,
    reason,
    actor,
    cursor,
  }),
  ({ task, cursor, reason, actor }) =>
    Effect.flatMap(Admission, (admission) =>
      remove(task, cursor, reason, actor, admission),
    ),
)

// The removal, once its input is decoded.
function remove(
  task: string,
  cursor: string,
  reason: string,
  actor: Actor,
  admission: Admission['Service'],
): Effect.Effect<
  RemovalReply,
  CursorError | NotFoundError | DatabaseError | NoAnswerError,
  Database | TransactionClock | Admission
> {
  return withTask(task, ({ tx, at, append }) =>
    Effect.gen(function* () {
      // 1. The event of the cursor.
      const position = yield* positionOf(task, cursor)
      const [row] = yield* tx.query(
        `select type, run, attempt, payload from events
          where task = $1 and position = $2`,
        [task, position],
      )
      if (row === undefined) {
        return { removed: false, code: 'unknown_event' } as const
      }
      if (isRemovalMark(row.payload)) {
        return { removed: false, code: 'already_removed' } as const
      }
      // Why before commit: a prompt awaiting handover can already hold this text.
      admission.invalidateRecovery(task)
      const type = String(row.type)
      const run = row.run === null ? undefined : String(row.run)
      const payload: Members = isObject(row.payload) ? row.payload : {}
      const content = eventTypeOf(type)?.content ?? []

      // 2. The payload and the stored content of every reference in it, and
      // the other events that hold the same content.
      const texts = yield* referencedTexts(tx, task)
      const same = yield* sameContent(tx, task, position, type, payload, texts)

      // 3. The contents that only this event refers to. They are deleted
      // after step 7, in which the database takes the references of the
      // event away: the role of the control plane deletes no reference.
      const only = yield* tx.query(
        `select distinct r.digest from event_contents r
          where r.task = $1 and r.position = $2
            and not exists (select 1 from event_contents o
                             where o.task = r.task and o.digest = r.digest
                               and o.position <> r.position)`,
        [task, position],
      )
      const digests = only.map((row) => String(row.digest))

      // The catalogue reaches the attempt even when the prompt omits a
      // file. Both the omissions and the readers survive event removal.
      const file = type === 'artifact.added' && 'path' in payload
      const history = (yield* tx.query(
        `select ${eventColumns} from events
          where task = $1 and ((type = 'run.spec' and removed)
            or ($2 and type = 'run.started' and (removed or payload -> 'omittedFiles' ? $3)))
          order by position`,
        [task, file, cursor],
      )).map(eventOf)
      const removals = history.some((event) => isRemovalMark(event.payload))
        ? removalsByCursor(
            (yield* tx.query(
              `select ${eventColumns} from events
                  where task = $1 and type = 'payload.removed'
                  order by position`,
              [task],
            )).map(eventOf),
          )
        : new Map<string, Event>()
      const omitted = new Set<string>()
      const removedReaders: string[] = []
      for (const event of history) {
        const kept = allowingRemoval(event, removals)?.kept ?? event.payload
        if (!isObject(kept)) continue
        if (event.type === 'run.started') {
          if (
            Array.isArray(kept.omittedFiles) &&
            kept.omittedFiles.includes(cursor)
          )
            omitted.add(`${event.run}:${event.attempt}`)
        } else if (Array.isArray(kept.events) && kept.events.includes(cursor)) {
          removedReaders.push(String(event.run))
        }
      }

      // A prior removal may have deleted the prompt or the list. Both
      // are salted, so no other event refers to either of them.
      const specs = (yield* tx.query(
        `select s.run, s.attempt, p.digest as prompt, f.digest as files
           from events s
           left join event_contents p on p.task = s.task and p.position = s.position
             and p.digest = s.payload -> 'prompt' ->> 'digest'
           left join event_contents f on f.task = s.task and f.position = s.position
             and f.digest = s.payload -> 'files' ->> 'digest' and $3
          where s.task = $1 and s.type = 'run.spec' and not s.removed
            and s.payload -> 'events' ? $2
          order by s.position`,
        [task, cursor, file],
      )).map((spec) => ({
        run: String(spec.run),
        attempt: Number(spec.attempt),
        prompt: omitted.has(`${spec.run}:${spec.attempt}`) ? null : spec.prompt,
        files: spec.files,
      }))
      // The prompt of a run.spec that is removed itself is among the
      // contents that only it refers to.
      const own =
        type === 'run.spec' &&
        isObject(payload.prompt) &&
        digests.includes(String(payload.prompt.digest))
          ? [{ run: String(run), attempt: Number(row.attempt) }]
          : []
      const prompts = [...own, ...specs.filter(({ prompt }) => prompt !== null)]

      // 4. The copies that the state of the task keeps.
      const emptied = yield* emptyCopies(tx, at, task, type, run, payload)
      if (file)
        emptied.push(...(yield* emptySubjects(tx, at, task, { cursor })))
      const messages = yield* emptyMessages(tx, task, position)
      emptied.push(
        ...messages.map(({ run, number }) => ({
          what: 'message' as const,
          run,
          number,
        })),
      )
      if (emptied.length > 0) {
        yield* tx.query(
          'update tasks set emptied = emptied || $2::jsonb where id = $1',
          [task, JSON.stringify(emptied)],
        )
      }

      // 5. The raw transcripts of the run that wrote the event, of each run
      // that was handed a steering message that held it, and of each attempt
      // whose prompt or file list held it. The readers include the run of
      // a removed run.spec and those whose specs were removed before.
      const handed = messages
        .filter(({ handed }) => handed)
        .map(({ run }) => run)
      const runs = [
        ...new Set([
          ...(type === 'run.spec' ? [String(run)] : []),
          ...specs.map(({ run }) => run),
          ...removedReaders,
          ...handed,
        ]),
      ].sort()
      const whole = [
        ...new Set([...(run === undefined ? [] : [run]), ...handed]),
      ]
      const transcripts = (yield* tx.query(
        `update transcripts set state = 'unwanted'
          where state = 'stored'
            and (run = any($1::text[])
              or (run, attempt) in (select * from unnest($2::text[], $3::int[])))
         returning run, attempt`,
        [
          whole,
          specs.map(({ run }) => run),
          specs.map(({ attempt }) => attempt),
        ],
      ))
        .map((given) => ({
          run: String(given.run),
          attempt: Number(given.attempt),
        }))
        .sort((a, b) =>
          a.run === b.run ? a.attempt - b.attempt : a.run < b.run ? -1 : 1,
        )

      // 6. The removal event, with the structure of the payload.
      const kept = Object.fromEntries(
        Object.entries(payload).filter(([member]) => !content.includes(member)),
      )
      const gone = [
        ...digests,
        ...specs.flatMap(({ prompt, files }) =>
          [prompt, files].filter(
            (digest): digest is string => typeof digest === 'string',
          ),
        ),
      ]
      const deleted = { contents: gone.length, transcripts }
      const report = {
        emptied,
        deleted,
        prompts: prompts.map(({ run, attempt }) => ({ run, attempt })),
        runs,
      }
      const event = yield* append({
        type: 'payload.removed',
        payload: {
          cursor,
          type,
          reason,
          kept: kept as Removed['kept'],
          ...report,
        },
        actor,
        trust: 'person',
      }).pipe(
        // The payload was stored, so its canonical form exists, and a
        // refusal here is a fault of the engine.
        Effect.catchTag('CanonicalError', (error) => Effect.die(error)),
      )

      // 7. The mark, which the removal event allows, and the contents of
      // step 3, the prompts and the lists, to which nothing refers
      // any more.
      yield* tx.query('select remove_payload($1, $2)', [task, position])
      if (file) {
        // This file made any older delete obsolete, even one that failed
        // for good and will never reach the worker's check.
        yield* tx.query(
          `delete from background where task = $1 and kind = 'delete_file'
              and file_digest = $2`,
          [task, payload.digest],
        )
        yield* tx.query(
          `insert into background (task, kind, key, at, file_digest)
           select $1, 'delete_file', $2, $3, $4
            where not exists (select 1 from events
              where task = $1 and type = 'artifact.added' and not removed
                and payload ->> 'digest' = $4)`,
          [task, cursor, DateTime.toDate(at), payload.digest],
        )
      }
      const count = yield* deleteUnreferenced(tx, task, gone)
      if (count !== gone.length) {
        return yield* Effect.die(
          new Error(
            `the removal of ${cursor} deleted ${count} contents, and its event says ${gone.length}`,
          ),
        )
      }

      // 8. The reply.
      return {
        removed: true,
        head: { task, cursor: event.cursor, hash: event.hash },
        ...report,
        same,
      } as const
    }),
  )
}

// The texts of the contents that the events of the task refer to, by the
// position of the event and the digest.
const referencedTexts = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
) {
  const rows = yield* tx.query(
    `select r.position, r.digest, c.text
       from event_contents r
         join contents c on c.task = r.task and c.digest = r.digest
      where r.task = $1`,
    [task],
  )
  return new Map(
    rows.map((row) => [`${row.position}:${row.digest}`, String(row.text)]),
  )
})

// The value of a content member, with each reference of the event followed
// to its text, at any depth. `found` takes the text of each reference.
function resolved(
  value: unknown,
  position: unknown,
  texts: ReadonlyMap<string, string>,
  found: Array<string>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => resolved(item, position, texts, found))
  }
  if (!isObject(value)) return value
  const text =
    typeof value.digest === 'string'
      ? texts.get(`${position}:${value.digest}`)
      : undefined
  if (text !== undefined) {
    found.push(text)
    return text
  }
  return Object.fromEntries(
    Object.entries(value).map(([name, inner]) => [
      name,
      resolved(inner, position, texts, found),
    ]),
  )
}

// The canonical forms of the content members of a payload, and of each text
// that a reference inside one of them leads to. Why the texts too: a result
// can hold a reference among other members, and it then holds the same
// content as an event whose member is that reference alone. Why an empty
// text is left out: it holds no text, and every empty body would match it.
// Each value of a variable of run.spec is a form of its own. Why each value
// alone: a variable whose value is the
// removed text alone holds the same content. With `inner`, each text inside
// the values is a form too, so that such a variable is found by the text of
// a result that it read.
const contentForms = (
  type: string,
  payload: Members,
  position: unknown,
  texts: ReadonlyMap<string, string>,
  inner = false,
) => {
  const found: Array<string> = []
  const values = (eventTypeOf(type)?.content ?? [])
    .filter((member) => Object.hasOwn(payload, member))
    .map((member) => resolved(payload[member], position, texts, found))
    .flatMap((value) =>
      type === 'run.spec' && isObject(value) ? Object.values(value) : [value],
    )
  const all = [...values, ...found]
  return Effect.forEach(
    inner ? [...all, ...all.flatMap(textsIn)] : all,
    (value) => canonical(value).pipe(Effect.orElseSucceed(() => undefined)),
  ).pipe(
    Effect.map(
      (forms) =>
        new Set(
          forms.filter(
            (form): form is string => form !== undefined && form !== '""',
          ),
        ),
    ),
  )
}

// The texts inside a value, at any depth.
const textsIn = (value: unknown): ReadonlyArray<string> =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(textsIn)
      : isObject(value)
        ? Object.values(value).flatMap(textsIn)
        : []

// Every other event of the task that is not removed and whose payload holds
// the same value in a content member, in the order of the thread.
const sameContent = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  position: number,
  type: string,
  payload: Members,
  texts: ReadonlyMap<string, string>,
) {
  const removed = yield* contentForms(type, payload, position, texts)
  if (removed.size === 0) return []
  const read = yield* contentForms(type, payload, position, texts, true)
  const others = yield* tx.query(
    `select position, cursor, type, payload from events
      where task = $1 and class = 'process' and not removed
        and position <> $2
      order by position`,
    [task, position],
  )
  const same: Array<SameContent & { readonly position: number }> = []
  for (const other of others) {
    if (!isObject(other.payload) || isRemovalMark(other.payload)) continue
    const kind = String(other.type)
    const forms = yield* contentForms(
      kind,
      other.payload,
      other.position,
      texts,
    )
    const against = kind === 'run.spec' ? read : removed
    if ([...forms].some((form) => against.has(form))) {
      same.push({
        position: Number(other.position),
        cursor: String(other.cursor),
        type: String(other.type),
      })
    }
  }
  // The stream events. Why the database compares them: a task can hold many
  // thousands, and this change holds the lock of the task. A canonical form
  // is JSON, so the database reads it as the value that it stands for.
  const digests = [...texts.keys()]
    .filter((key) => key.startsWith(`${position}:`))
    .map((key) => key.slice(`${position}:`.length))
  const stream = yield* tx.query(
    `select e.position, e.cursor, e.type from events e
      where e.task = $1 and e.class = 'stream' and not e.removed
        and e.position <> $2
        and (exists (select 1
                       from jsonb_each(case when jsonb_typeof(e.payload) = 'object'
                                            then e.payload else '{}'::jsonb end) m
                      where ($3::jsonb -> e.type) ? m.key
                        and m.value in (select form::jsonb
                                          from unnest($4::text[]) form))
          or exists (select 1 from event_contents r
                      where r.task = e.task and r.position = e.position
                        and r.digest = any($5::text[])))`,
    [task, position, JSON.stringify(streamContent), [...removed], digests],
  )
  for (const other of stream) {
    same.push({
      position: Number(other.position),
      cursor: String(other.cursor),
      type: String(other.type),
    })
  }
  return same
    .sort((one, other) => one.position - other.position)
    .map(({ cursor, type }): SameContent => ({ cursor, type }))
})

// The content members of each stream type, by the type.
const streamContent = Object.fromEntries(
  Object.entries(eventTypes as Readonly<Record<string, EventTypeEntry>>)
    .filter(([, entry]) => entry.class === 'stream')
    .map(([type, entry]) => [type, entry.content]),
)

// Empties the copies of the removed payload that the state of the task
// keeps, in the order of the table in What a removal takes with it, and
// gives an entry for each. A copy that holds another value by now is left
// alone. `at` is the time of the change.
const emptyCopies = Effect.fnUntraced(function* (
  tx: Statements,
  at: DateTime.Utc,
  task: string,
  type: string,
  run: string | undefined,
  payload: Members,
) {
  const emptied: Array<EmptiedCopy> = []
  if (
    type === 'task.created' ||
    (type === 'artifact.added' && payload.stage === '@input')
  ) {
    yield* tx.query(
      'update creation_references set creation_digest = null where task = $1',
      [task],
    )
  }
  if (type === 'task.created') {
    yield* tx.query(`update tasks set title = '' where id = $1`, [task])
    emptied.push({ what: 'title' })
    const body = yield* tx.query(
      `update tasks set inputs = jsonb_set(inputs, '{body}', '""')
        where id = $1 and inputs ->> 'body' <> ''
       returning id`,
      [task],
    )
    if (body.length > 0) emptied.push({ what: 'body' })
    return emptied
  }
  // The note of a decision, or the payload of a signal gate and its copy in
  // the results of the task, which is the result of the gate. The state, the
  // person, the role and the digest of the answer stay: they are structure.
  if (type === 'gate.answered') {
    const gate = String(payload.gate)
    const entry = Number(payload.entry)
    // Why `{ payload }`: it is the result of a signal gate, as the walk keeps
    // it, and the store reads no code of the engine.
    if (Object.hasOwn(payload, 'payload')) {
      const result = JSON.stringify({ payload: payload.payload })
      const ofTask = yield* tx.query(
        `update tasks set results = results - $2
          where id = $1 and results -> $2 = $3::jsonb
         returning id`,
        [task, gate, result],
      )
      if (ofTask.length > 0) emptied.push({ what: 'result', stage: gate })
      emptied.push(
        ...(yield* emptySubjects(tx, at, task, { stage: gate, result })),
      )
    }
    const ofGate = yield* tx.query(
      `update gates set note = null, payload = null
        where task = $1 and gate = $2 and entry = $3
          and (note is not null or payload is not null)
       returning gate`,
      [task, gate, entry],
    )
    if (ofGate.length > 0) emptied.push({ what: 'gate_answer', gate, entry })
    return emptied
  }
  // The text of a question. Its number, its run and its state stay: they
  // are structure.
  if (type === 'question.asked') {
    const number = Number(payload.number)
    const ofQuestion = yield* tx.query(
      `update questions set text = ''
        where task = $1 and number = $2 and text <> ''
       returning number`,
      [task, number],
    )
    if (ofQuestion.length > 0) emptied.push({ what: 'question', number })
    return emptied
  }
  // The answer of a question. Its number, its state and who answered stay:
  // they are structure.
  if (type === 'question.answered') {
    const number = Number(payload.number)
    const ofQuestion = yield* tx.query(
      `update questions set answer = ''
        where task = $1 and number = $2 and answer <> ''
       returning number`,
      [task, number],
    )
    if (ofQuestion.length > 0) emptied.push({ what: 'answer', number })
    return emptied
  }
  if (
    (type !== 'result.submitted' && type !== 'run.ended') ||
    !Object.hasOwn(payload, 'result')
  ) {
    return emptied
  }
  const stage =
    type === 'result.submitted'
      ? String(payload.stage)
      : yield* stageOf(tx, run)
  if (stage === undefined) return emptied
  const result = JSON.stringify(payload.result)
  const ofTask = yield* tx.query(
    `update tasks set results = results - $2
      where id = $1 and results -> $2 = $3::jsonb
     returning id`,
    [task, stage, result],
  )
  if (ofTask.length > 0) emptied.push({ what: 'result', stage })
  const ofRuns: ReadonlyArray<Row> = yield* tx.query(
    `update runs set result = null
      where task = $1 and stage = $2 and result = $3::jsonb
     returning id`,
    [task, stage, result],
  )
  for (const id of ofRuns.map((row) => String(row.id)).sort()) {
    emptied.push({ what: 'run_result', run: id })
  }
  emptied.push(...(yield* emptySubjects(tx, at, task, { stage, result })))
  return emptied
})

// Empty the entire subject if any bound version or result is removed.
const emptySubjects = Effect.fnUntraced(function* (
  tx: Statements,
  at: DateTime.Utc,
  task: string,
  source: { stage: string; result: string } | { cursor: string },
) {
  const subjects: Array<EmptiedCopy> = []
  // Why the salt goes: the thread keeps the digest,
  // and with the salt a reader could hash guesses of the subject against it.
  const ofGates: ReadonlyArray<Row> = yield* tx.query(
    `update gates set subject = null, salt = null
      where task = $1 and subject is not null and (
        $4 = any(file_cursors) or (subject_stage = $2 and
          case when cardinality(file_cursors) = 0 then subject else subject -> 'result' end
          = case when subject_field is null then $3::jsonb else $3::jsonb -> subject_field end))
     returning gate, entry, state`,
    'cursor' in source
      ? [task, null, null, source.cursor]
      : [task, source.stage, source.result, null],
  )
  const gates = ofGates
    .map((row) => ({
      gate: String(row.gate),
      entry: Number(row.entry),
      open: row.state === 'open',
    }))
    .sort((a, b) =>
      a.gate === b.gate ? a.entry - b.entry : a.gate < b.gate ? -1 : 1,
    )
  for (const { gate, entry } of gates) {
    subjects.push({ what: 'gate_subject', gate, entry })
  }
  // An open gate whose subject is gone can no longer be answered: its timer
  // is due at once. Why a timer row: a worker expires the gate, and the
  // store calls no code of the engine. The key of a timer is
  // `<gate>:<entry>`, as `gateKey` of the engine writes it.
  const open = gates.filter((gate) => gate.open)
  if (open.length > 0) {
    yield* tx.query(
      `update background set at = $2
        where task = $1 and kind = 'expire' and key = any($3::text[])`,
      [
        task,
        DateTime.toDate(at),
        open.map(({ gate, entry }) => `${gate}:${entry}`),
      ],
    )
  }
  return subjects
})

// Empties the text of each steering message of the task that holds the
// text of the event at `position`, and gives each with its run, its number
// and whether it was handed to its run, in the order of the runs and the
// numbers. A message that is empty already is left alone.
const emptyMessages = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  position: number,
) {
  const rows = yield* tx.query(
    `update steering set text = ''
      where task = $1 and $2 = any(events) and text <> ''
     returning run, number, handed_at`,
    [task, position],
  )
  return rows
    .map((row) => ({
      run: String(row.run),
      number: Number(row.number),
      handed: row.handed_at !== null,
    }))
    .sort((a, b) =>
      a.run === b.run ? a.number - b.number : a.run < b.run ? -1 : 1,
    )
})

// The stage of a run, or nothing for an event that names no run.
const stageOf = Effect.fnUntraced(function* (
  tx: Statements,
  run: string | undefined,
) {
  if (run === undefined) return undefined
  const [row] = yield* tx.query('select stage from runs where id = $1', [run])
  return row === undefined ? undefined : String(row.stage)
})
