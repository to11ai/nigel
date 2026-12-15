// Reading a thread and checking it. A client reads a thread from a cursor, and
// an event that is read holds no position. The check works out every hash
// again (see What the thread proves in docs/design/tasks-and-process.md).

import { Effect, Schema } from 'effect'
import type { DefinitionFiles } from '../definition/parse.ts'
import { canonical } from './canonical.ts'
import { type CursorError, cursorOf, positionOf } from './cursor.ts'
import type {
  Database,
  DatabaseError,
  NoAnswerError,
  Row,
  Statements,
} from './database.ts'
import { defaults } from './defaults.ts'
import type { Actor, Event, Trust } from './event.ts'
import { eventTypeOf, eventTypes, type PayloadOf } from './event-types.ts'
import { eventHash, payloadHash } from './hash.ts'
import { Name, storeInput, Text } from './input.ts'
import { NotFoundError } from './not-found.ts'
import { snapshotDigest } from './snapshots.ts'
import {
  allowingRemoval,
  isRemovalMark,
  removalsByCursor,
} from './structure.ts'

/** The columns of an event that `eventOf` reads. */
export const eventColumns =
  'task, position, cursor, class, type, v, actor, trust, run, attempt, payload, salt, payload_hash, prev_hash, hash_v, hash, at'

/**
 * An event as a client reads it. It leaves out the run, the attempt and the
 * salt when it has none.
 */
export function eventOf(row: Row): Event {
  return {
    hash_v: Number(row.hash_v),
    task: String(row.task),
    cursor: String(row.cursor),
    class: row.class as Event['class'],
    type: String(row.type),
    v: Number(row.v),
    ...(row.run === null ? {} : { run: String(row.run) }),
    ...(row.attempt === null ? {} : { attempt: Number(row.attempt) }),
    actor: row.actor as Actor,
    trust: row.trust as Trust,
    payload: row.payload,
    ...(row.salt === null ? {} : { salt: String(row.salt) }),
    payload_hash: String(row.payload_hash),
    prev_hash: String(row.prev_hash),
    hash: String(row.hash),
    at: (row.at as Date).toISOString(),
  }
}

export interface ReadOptions {
  /** A cursor that this task gave. The page starts after its event. */
  readonly after?: string | undefined
  /** One class alone. */
  readonly class?: Event['class'] | undefined
  /** The events of one page: a whole number from 1 to the default. */
  readonly limit?: number | undefined
}

/**
 * One page of a thread, oldest first, from its start or after a cursor. A
 * cursor that this task did not give is a `CursorError`. A client reads on
 * after the cursor of the last event of a page. A page of another size than
 * a whole number from 1 to the default is a fault of the caller, which
 * checks what a client sent.
 */
export const readThread = storeInput(
  Schema.Struct({ task: Name.task, cursor: Schema.optional(Text) }),
  (_on: Statements, task: string, options: ReadOptions = {}) => ({
    task,
    cursor: options.after,
  }),
  Effect.fnUntraced(function* (
    {
      task,
      cursor,
    }: { readonly task: string; readonly cursor?: string | undefined },
    on: Statements,
    _task: unknown,
    options: ReadOptions = {},
  ) {
    const limit = options.limit ?? defaults.thread.page
    if (!Number.isInteger(limit) || limit < 1 || limit > defaults.thread.page) {
      return yield* Effect.die(
        new Error(
          `a page of a thread holds from 1 to ${defaults.thread.page} events, and not ${limit}`,
        ),
      )
    }
    yield* taskExists(on, task)
    const after = cursor === undefined ? 0 : yield* positionOf(task, cursor)
    const rows = yield* rowsAfter(on, task, after, options)
    return rows.map(eventOf)
  }),
)

export const readEvent = storeInput(
  Schema.Struct({ task: Name.task, cursor: Text }),
  (_on: Statements, task: string, cursor: string) => ({ task, cursor }),
  Effect.fnUntraced(function* (
    { task, cursor }: { task: string; cursor: string },
    on: Statements,
  ) {
    const position = yield* positionOf(task, cursor)
    const [row] = yield* on.query(
      `select ${eventColumns} from events where task = $1 and position = $2`,
      [task, position],
    )
    return row && eventOf(row)
  }),
)

const activityTypes = [
  'task.created',
  'task.blocked',
  'task.unblocked',
  'task.cancelled',
  'task.finished',
  'task.moved',
  'task.needs_decision',
  'task.retried',
  'stage.entered',
  'stage.skipped',
  'stage.passed',
  'stage.not_passed',
  'loop.round_started',
  'gate.opened',
  'gate.answered',
  'gate.closed',
  'gate.expired',
  'question.asked',
  'question.answered',
  'question.skipped',
  'run.started',
  'run.ended',
  'run.paused',
  'run.released',
  'run.retried',
  'harness.notice',
  'budget.raised',
  'comment.added',
  'redirect.requested',
  'steering.delivered',
  'update.posted',
  'artifact.added',
  'result.rejected',
  'condition.evaluated',
  'payload.removed',
] satisfies (keyof typeof eventTypes)[]
export const activity = activityTypes.map(
  (type) => `${type}:${eventTypes[type].v}`,
)

interface PageOptions extends Pick<ReadOptions, 'after' | 'class'> {
  view?: 'activity' | 'all' | undefined
  through?: string | undefined
  recent?: number | undefined
}

/** Keep the lookahead and the deletion totals in the same snapshot. */
export const readPage = storeInput(
  Schema.Struct({
    task: Name.task,
    cursor: Schema.Struct({
      after: Schema.optional(Text),
      through: Schema.optional(Text),
    }),
  }),
  (_db: Database['Service'], task: string, options: PageOptions) => ({
    task,
    cursor: { after: options.after, through: options.through },
  }),
  Effect.fnUntraced(function* (
    {
      task,
      cursor: { after: cursor, through },
    }: { task: string; cursor: Pick<PageOptions, 'after' | 'through'> },
    db: Database['Service'],
    _task: unknown,
    options: PageOptions,
  ) {
    const after = cursor === undefined ? 0 : yield* positionOf(task, cursor)
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.query(
          'set transaction isolation level repeatable read, read only',
        )
        // Why check the task first: before retention, a search for its event
        // would scan the whole thread on every page.
        // Each removal nests the original counts one level deeper in kept.
        const [applied] = yield* tx.query(
          `select case when stream_deleted_at is not null then
             (with recursive chain (position, payload, removed, depth) as (
                (select position, payload, removed, 0 from events
                  where task = $1 and type = 'retention.applied' order by position desc limit 1)
                union all
                select m.position, m.payload, m.removed, chain.depth + 1
                  from chain join events m on m.task = $1
                   and m.cursor = chain.payload -> 'removed' ->> 'cursor'
                 where chain.removed and m.type = 'payload.removed' and m.position > chain.position)
              select payload #> array_fill('kept'::text, array[depth]) -> 'deleted'
                from chain where not removed)
           end as deleted from tasks where id = $1`,
          [task],
        )
        if (!applied)
          return yield* new NotFoundError({
            what: 'task',
            id: task,
            message: `no task has the id ${task}`,
          })
        const deleted = applied.deleted as
          | PayloadOf<'retention.applied'>['deleted']
          | null
        if (options.view && !through) {
          const [last] = yield* tx.query(
            'select cursor from events where task = $1 order by position desc limit 1',
            [task],
          )
          through = String(last?.cursor)
        }
        const end =
          through === undefined
            ? null
            : yield* positionOf(task, through).pipe(
                Effect.mapError((error) =>
                  Object.assign(error, { field: 'through' }),
                ),
              )
        const page = yield* boundedPage(
          tx,
          task,
          after,
          cursor,
          options.class,
          end,
          options,
        )
        const ended = page.events
          .filter((e) => e.type === 'run.ended')
          .map((e) => e.run)
        const actions =
          through && ended.length
            ? yield* tx.query(
                `select id from runs where task = $1 and kind = 'action' and id = any($2::text[])`,
                [task, ended],
              )
            : []
        return {
          ...page,
          ...(through && {
            task,
            through,
            actions: actions.map((row) => String(row.id)),
          }),
          ...(deleted && {
            retention: {
              stream_events_deleted: deleted.stream_events,
              transcripts_deleted: deleted.transcripts,
            },
          }),
        }
      }),
    )
  }),
)

export const readLivePage = storeInput(
  Schema.Struct({
    task: Name.task,
    cursor: Schema.Struct({
      after: Schema.optional(Text),
      through: Schema.optional(Text),
    }),
  }),
  (
    _db: Database['Service'],
    task: string,
    after?: string,
    through?: string,
  ) => ({ task, cursor: { after, through } }),
  Effect.fnUntraced(function* (
    {
      task,
      cursor: { after: cursor, through },
    }: { task: string; cursor: { after?: string; through?: string } },
    db: Database['Service'],
  ) {
    const after = cursor === undefined ? 0 : yield* positionOf(task, cursor)
    return yield* db.transaction((tx) =>
      Effect.gen(function* () {
        yield* tx.query(
          'set transaction isolation level repeatable read, read only',
        )
        if (through === undefined) {
          const [last] = yield* tx.query(
            `select cursor from events where task = $1
             and exists (select 1 from tasks where id = $1 and state in ('finished','cancelled'))
             and not exists (select 1 from runs where task = $1 and holder is not null)
           order by position desc limit 1`,
            [task],
          )
          if (last) through = String(last.cursor)
        }
        const end =
          through === undefined ? null : yield* positionOf(task, through)
        return {
          ...(yield* boundedPage(tx, task, after, cursor, undefined, end)),
          through,
        }
      }),
    )
  }),
)

const boundedPage = Effect.fnUntraced(function* (
  tx: Statements,
  task: string,
  after: number,
  cursor?: string,
  kind?: Event['class'],
  end: number | null = null,
  options: PageOptions = {},
) {
  const matches = options.view === 'activity' ? activity : null
  const filter = `task = $1 and ($2::bigint is null or position <= $2)
    and ($3::text[] is null or (type || ':' || v) = any($3))`
  if (options.recent !== undefined) {
    // Seek backwards over positions only. The forward cursor reads the payloads once.
    const [previous] = yield* tx.query(
      `select position from events where ${filter}
      order by position desc offset $4 limit 1`,
      [task, end, matches, options.recent],
    )
    after = Number(previous?.position ?? 0)
  }
  // Why fetch one at a time: the count limit alone can admit a gigabyte of payloads.
  yield* tx.query(
    `declare history no scroll cursor for select ${eventColumns} from events
            where ${filter} and position > $4 and ($5::text is null or class = $5)
            order by position limit $6`,
    [task, end, matches, after, kind ?? null, defaults.thread.page + 1],
  )
  const events: Event[] = []
  let bytes = 0
  let hasMore = false
  for (;;) {
    const [row] = yield* tx.query('fetch next from history')
    if (!row) break
    const event = eventOf(row)
    bytes += Buffer.byteLength(JSON.stringify(event))
    if (
      events.length === defaults.thread.page ||
      (events.length > 0 && bytes > defaults.thread.pageBytes)
    ) {
      hasMore = true
      break
    }
    events.push(event)
  }
  return {
    events,
    next_cursor: events.at(-1)?.cursor ?? cursor ?? null,
    has_more: hasMore,
  }
})

type FilePayload = Extract<PayloadOf<'artifact.added'>, { path: string }>

/** Only the named attachments, including replaced versions and removal marks. */
export const readFileVersions = storeInput(
  Schema.Struct({ task: Name.task, cursor: Schema.Array(Text) }),
  (_on: Statements, task: string, cursor: ReadonlyArray<string>) => ({
    task,
    cursor,
  }),
  Effect.fnUntraced(function* (
    { task, cursor }: { task: string; cursor: ReadonlyArray<string> },
    on: Statements,
  ) {
    yield* taskExists(on, task)
    const rows = yield* on.query(
      `select ${eventColumns}, removed from events
        where task = $1 and type = 'artifact.added' and cursor = any($2::text[])
          and (removed or payload ? 'path')`,
      [task, cursor],
    )
    const files = new Map<string, FilePayload | 'removed'>()
    let removals: ReadonlyMap<string, Event> | undefined
    for (const row of rows) {
      if (!row.removed) {
        files.set(String(row.cursor), row.payload as FilePayload)
        continue
      }
      // Only a file keeps a size in the structure of its removal.
      removals ??= removalsByCursor((yield* removalRows(on, task)).map(eventOf))
      if (allowingRemoval(eventOf(row), removals)?.kept.size !== undefined)
        files.set(String(row.cursor), 'removed')
    }
    return files
  }),
)

const removalRows = (on: Statements, task: string) =>
  on.query(
    `select ${eventColumns} from events
      where task = $1 and type = 'payload.removed' order by position`,
    [task],
  )

// The rows of one page of a thread, after a position, with their positions.
const rowsAfter = (
  on: Statements,
  task: string,
  after: number,
  options: ReadOptions,
) =>
  on.query(
    `select ${eventColumns} from events
      where task = $1 and position > $2 and ($3::text is null or class = $3)
      order by position limit $4`,
    [task, after, options.class ?? null, options.limit ?? defaults.thread.page],
  )

/**
 * The head of a thread: the task, the cursor and the hash of its newest
 * process event. A person keeps it to see later that nothing is missing at
 * the end of the thread.
 */
export interface Head {
  readonly task: string
  readonly cursor: string
  readonly hash: string
}

/**
 * The head of a thread, or nothing for a thread without a process event. On
 * the connection of a transaction it sees the events of that transaction.
 */
export const threadHead = storeInput(
  Schema.Struct({ task: Name.task }),
  (_on: Statements, task: string) => ({ task }),
  Effect.fnUntraced(function* (
    { task }: { readonly task: string },
    on: Statements,
  ): Effect.fn.Return<
    Head | undefined,
    NotFoundError | DatabaseError | NoAnswerError
  > {
    yield* taskExists(on, task)
    const [row] = yield* on.query(
      `select cursor, hash from events where task = $1 and class = 'process'
      order by position desc limit 1`,
      [task],
    )
    return row === undefined
      ? undefined
      : { task, cursor: String(row.cursor), hash: String(row.hash) }
  }),
)

/** The check of a thread that fails for an event, or for a kept head. */
export type ThreadField =
  | 'cursor'
  | 'payload_hash'
  | 'prev_hash'
  | 'hash'
  | 'stream'
  | 'removed'
  | 'definition'
  | 'head'

/**
 * What the check of a thread gives: the number of its events, or the first
 * event that does not fit with its cursor, its type and the field. A head
 * whose event is gone names no type. A thread that holds `retention.applied`
 * also names each attempt whose output retention deleted.
 */
export type Verdict =
  | {
      readonly fits: true
      readonly events: number
      readonly retention?: ReadonlyArray<DeletedOutput>
    }
  | {
      readonly fits: false
      readonly cursor: string
      readonly type?: string
      readonly field: ThreadField
    }

/**
 * An attempt whose output retention deleted, with the number of the stream
 * events that its end holds.
 */
export interface DeletedOutput {
  readonly run: string
  readonly attempt: number
  readonly stream_events: number
}

// The hash before the first process event of a thread.
const zeros = '0'.repeat(64)

// The stream chain of an attempt as the thread holds it: the hash of its last
// event and the number of its stream events.
interface Chain {
  readonly end: string
  readonly count: number
  /** The place of the `run.started` event of the attempt. */
  readonly start: number
}

// The key of the chain of an event's attempt, or nothing for an event that
// names no run and attempt.
const chainKey = (event: Event) =>
  event.run === undefined || event.attempt === undefined
    ? undefined
    : `${event.run}:${event.attempt}`

/**
 * Reads a thread in order, in pages, and works out every hash again from what
 * the thread itself holds. An event that does not lie at the place that its
 * cursor names fails with `cursor`. The output of each attempt is checked
 * against the number and the last hash that the end of the attempt holds, and
 * the digest of the stored snapshot of the task against the one in
 * `task.created`. A removed payload is not hashed again, and the check reads
 * its structure, which its removal event kept. A mark fails with `removed`
 * when it names no later removal event of its cursor, or another time or
 * actor than that event has. Output that retention deleted fits, and the
 * result names its attempts. The numbers that the ends of those attempts
 * hold add up to the number that `retention.applied` says it deleted, or
 * that event fails with `stream`. With a head that a person kept, it then
 * checks that the thread holds that event with that hash. A cursor of the
 * head that this task did not give is a `CursorError`. A chain that lost its
 * end still fits; only a kept head shows it. The check takes no lock: when it
 * does not fit and the thread got an event meanwhile, it reads the thread
 * again.
 */
export const verifyThread = storeInput(
  // Why the hash of the head is no member: the check compares it with the
  // hash of the event of the head, and no statement takes it.
  Schema.Struct({ task: Name.task, cursor: Schema.optional(Text) }),
  (_on: Statements, task: string, head?: KeptHead) => ({
    task,
    cursor: head?.cursor,
  }),
  Effect.fnUntraced(function* (
    {
      task,
      cursor,
    }: { readonly task: string; readonly cursor?: string | undefined },
    on: Statements,
    _task: unknown,
    given?: KeptHead,
  ): Effect.fn.Return<
    Verdict,
    CursorError | NotFoundError | DatabaseError | NoAnswerError
  > {
    const head =
      given === undefined || cursor === undefined
        ? undefined
        : { cursor, hash: given.hash }
    // Why more than one round: the check reads a thread in several statements
    // and takes no lock. A change that commits between two of them, such as a
    // removal, alters rows that the check has read, and a thread that fits
    // then seems not to. Every change appends an event, so the place of the
    // next event shows it, and a verdict that does not fit is read again.
    for (let round = 1; ; round += 1) {
      const before = yield* nextPosition(on, task)
      const verdict = yield* verifyOnce(on, task, head)
      if (verdict.fits || round === verifyRounds) return verdict
      if ((yield* nextPosition(on, task)) === before) return verdict
    }
  }),
)

/** The head of a thread that a person kept, as the check takes it. */
type KeptHead = { readonly cursor: string; readonly hash: string }

// The rounds of a check of a thread that changes while it is read. A number
// of the code, which nobody meets.
const verifyRounds = 3

// The place of the next event of a task, which every change moves on.
const nextPosition = Effect.fnUntraced(function* (
  on: Statements,
  task: string,
) {
  const [row] = yield* on.query(
    'select next_position from tasks where id = $1',
    [task],
  )
  if (row === undefined) {
    return yield* new NotFoundError({
      what: 'task',
      id: task,
      message: `no task has the id ${task}`,
    })
  }
  return Number(row.next_position)
})

// One round of the check of a thread.
const verifyOnce = Effect.fnUntraced(function* (
  on: Statements,
  task: string,
  head?: { readonly cursor: string; readonly hash: string },
): Effect.fn.Return<Verdict, CursorError | DatabaseError | NoAnswerError> {
  const headPosition =
    head === undefined ? undefined : yield* positionOf(task, head.cursor)
  // The place of the event of retention, when retention deleted output of
  // the thread. Output that is missing fits only for an attempt that started
  // before it.
  const [applied] = yield* on.query(
    `select position from events
      where task = $1 and type = 'retention.applied'
      order by position desc limit 1`,
    [task],
  )
  const appliedAt = applied === undefined ? undefined : Number(applied.position)
  const deleted: Array<DeletedOutput> = []
  // The event of retention as the walk reads it: its cursor and the number
  // of the stream events that it says retention deleted.
  let retention:
    | { readonly cursor: string; readonly deleted: unknown }
    | undefined
  let events = 0
  let after = 0
  // The hash of the newest process event so far.
  let process = zeros
  // The open stream chain of each attempt so far.
  const chains = new Map<string, Chain>()
  // The removal events, by their own cursor, with their places. Why they are
  // read first: the removal event that a mark names comes later in the
  // thread.
  const removals = yield* removalRows(on, task)
  const allowed = removalsByCursor(removals.map(eventOf))
  const places = new Map(
    removals.map((row) => [String(row.cursor), Number(row.position)]),
  )
  for (;;) {
    const rows = yield* rowsAfter(on, task, after, {})
    for (const row of rows) {
      const event = eventOf(row)
      // A removed payload is the mark. What the check reads besides the
      // hashes is its structure: the members that its removal event kept.
      const marked = isRemovalMark(event.payload)
      const allowing = marked ? allowingRemoval(event, allowed) : undefined
      const structure =
        allowing === undefined
          ? event.payload
          : { ...allowing.kept, ...(event.payload as object) }
      // Why the mark is compared: no hash covers it. The hash of the removal
      // event covers its time and its actor, and its payload names the
      // event that it removed.
      const markFits =
        isRemovalMark(event.payload) &&
        allowing !== undefined &&
        (places.get(allowing.event.cursor) ?? 0) > Number(row.position) &&
        event.payload.removed.at === allowing.event.at &&
        (yield* sameValue(event.payload.removed.by, allowing.event.actor))
      const key = chainKey(event)
      const chain = key === undefined ? undefined : chains.get(key)
      const before = event.class === 'process' ? process : chain?.end
      const ends = eventTypeOf(event.type)?.endsAttempt === true
      const end = ends
        ? endFits(
            structure,
            chain,
            appliedAt !== undefined &&
              chain !== undefined &&
              chain.start < appliedAt,
          )
        : 'fits'
      // Why the place is checked: the hashes cover the cursor and not the
      // place of the row, and a client reads on after a cursor.
      const field =
        cursorOf(task, Number(row.position)) !== event.cursor
          ? 'cursor'
          : ((yield* faultOf(event, before, marked)) ??
            // Before `stream`: a mark that nothing allows gives the end of
            // an attempt no structure, and the fault is the mark.
            (marked && !markFits ? 'removed' : undefined) ??
            (end === 'differs' ? 'stream' : undefined) ??
            (yield* definitionFault(on, event.task, event.type, structure)))
      if (field !== undefined) {
        return { fits: false, cursor: event.cursor, type: event.type, field }
      }
      // An end of which retention deleted the output has an open chain, so it
      // names its run and its attempt.
      if (
        typeof end === 'number' &&
        event.run !== undefined &&
        event.attempt !== undefined
      ) {
        deleted.push({
          run: event.run,
          attempt: event.attempt,
          stream_events: end,
        })
      }
      if (Number(row.position) === appliedAt) {
        retention = { cursor: event.cursor, deleted: deletedBy(structure) }
      }
      if (event.class === 'process') process = event.hash
      if (key !== undefined) {
        if (event.type === 'run.started') {
          chains.set(key, {
            end: event.hash,
            count: 0,
            start: Number(row.position),
          })
        } else if (event.class === 'stream' && chain !== undefined) {
          chains.set(key, { ...chain, end: event.hash, count: chain.count + 1 })
        } else if (ends) {
          chains.delete(key)
        }
      }
      events += 1
    }
    const last = rows.at(-1)
    if (last === undefined || rows.length < defaults.thread.page) break
    after = Number(last.position)
  }
  // Why the numbers are compared: retention counts the stream events that it
  // deletes, and each end holds the number that its attempt wrote. Output
  // that went before retention ran is in the second number and not in the
  // first, and without this check it would pass as deleted by retention.
  if (
    retention !== undefined &&
    retention.deleted !==
      deleted.reduce((sum, output) => sum + output.stream_events, 0)
  ) {
    return {
      fits: false,
      cursor: retention.cursor,
      type: 'retention.applied',
      field: 'stream',
    }
  }
  if (head !== undefined) {
    const [row] = yield* on.query(
      'select type, hash from events where task = $1 and position = $2',
      [task, headPosition],
    )
    if (row?.hash !== head.hash) {
      return {
        fits: false,
        cursor: head.cursor,
        ...(row === undefined ? {} : { type: String(row.type) }),
        field: 'head',
      }
    }
  }
  return applied === undefined
    ? { fits: true, events }
    : { fits: true, events, retention: deleted }
})

// Whether two values have the same canonical form. A value that the form
// refuses is the same as none.
const sameValue = (a: unknown, b: unknown) =>
  Effect.all([canonical(a), canonical(b)]).pipe(
    Effect.map(([one, other]) => one === other),
    Effect.orElseSucceed(() => false),
  )

// The field of the first check that an event fails, or nothing when it fits.
// `before` is the hash of the event before it in its chain, or nothing for a
// stream event whose attempt has no open chain.
const faultOf = Effect.fnUntraced(function* (
  event: Event,
  before: string | undefined,
  removed: boolean,
) {
  // A removed payload is not checked: its salt went with it.
  const payload = removed
    ? event.payload_hash
    : event.salt === undefined
      ? undefined
      : yield* payloadHash(event.salt, event.payload).pipe(
          Effect.orElseSucceed(() => undefined),
        )
  if (payload !== event.payload_hash) return 'payload_hash'
  if (event.prev_hash !== before) return 'prev_hash'
  const hash =
    event.hash_v === 1
      ? yield* eventHash(event).pipe(Effect.orElseSucceed(() => undefined))
      : undefined
  if (hash !== event.hash) return 'hash'
  return undefined
})

// Whether the end of an attempt holds the number and the last hash of the
// stream chain of its attempt. An end without an open chain holds neither.
// One case fits that the thread cannot count: the end holds a number above
// 0, the thread holds no stream event of the attempt, and `retention` says
// that the attempt started before a `retention.applied` event of the thread.
// It gives that number then.
function endFits(
  payload: unknown,
  chain: Chain | undefined,
  retention: boolean,
): 'fits' | 'differs' | number {
  const end = (
    typeof payload === 'object' && payload !== null ? payload : {}
  ) as { readonly stream_events?: unknown; readonly stream_hash?: unknown }
  if (end.stream_events === chain?.count && end.stream_hash === chain?.end) {
    return 'fits'
  }
  return retention &&
    chain?.count === 0 &&
    typeof end.stream_events === 'number' &&
    end.stream_events > 0
    ? end.stream_events
    : 'differs'
}

// The number of the stream events that a `retention.applied` event says
// retention deleted, or nothing when its payload holds none.
const deletedBy = (payload: unknown) =>
  (
    (typeof payload === 'object' && payload !== null ? payload : {}) as {
      readonly deleted?: { readonly stream_events?: unknown }
    }
  ).deleted?.stream_events

// `definition` when the event is the `task.created` of the thread and the
// stored snapshot of the task gives another digest than the event holds. The
// digest is worked out again from the stored fields, so a snapshot that was
// changed by hand shows. The digest is structure: after a removal, the
// payload that the removal kept holds it.
const definitionFault = Effect.fnUntraced(function* (
  on: Statements,
  task: string,
  type: string,
  structure: unknown,
) {
  if (type !== 'task.created') return undefined
  const [row] = yield* on.query(
    `select definitions.project, definitions.version, definitions.files,
            definitions.engine_version, definitions.schema_version,
            definitions.defaults
       from tasks join definitions
         on definitions.project = tasks.project
        and definitions.version = tasks.definition_version
      where tasks.id = $1`,
    [task],
  )
  const digest =
    row === undefined
      ? undefined
      : yield* snapshotDigest({
          project: String(row.project),
          version: Number(row.version),
          files: row.files as DefinitionFiles,
          engine_version: String(row.engine_version),
          schema_version: String(row.schema_version),
          defaults: row.defaults,
        }).pipe(Effect.orElseSucceed(() => undefined))
  const payload = structure as {
    readonly definition?: { readonly digest?: unknown }
  }
  return digest === undefined || payload.definition?.digest !== digest
    ? ('definition' as const)
    : undefined
})

export const taskExists = Effect.fnUntraced(function* (
  on: Statements,
  task: string,
) {
  const rows = yield* on.query('select 1 from tasks where id = $1', [task])
  if (rows.length === 0) {
    return yield* new NotFoundError({
      what: 'task',
      id: task,
      message: `no task has the id ${task}`,
    })
  }
})
