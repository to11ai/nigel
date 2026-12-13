// The one step that everything which leaves the runner passes, in a fixed
// order: bytes become text, text is mended, the secrets of the run are
// masked, and an event is cut to its size (see What leaves the runner in
// docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces).
//
// Why plain functions: the step needs no service, and its cases are many.

import { Result } from 'effect'
import type { HarnessEvent } from '../harness/types.ts'
import { CanonicalError, canonicalLimits, tooDeep } from '../store/canonical.ts'
import { defaults } from '../store/defaults.ts'
import type { PayloadOf } from '../store/event-types.ts'

declare const stepped: unique symbol

/**
 * An event that passed the step: its text is mended, masked and cut to its
 * size. Only this module makes one, so the type check refuses a plain event
 * where a sender asks for this type.
 */
export interface SafeEvent {
  readonly type: string
  readonly payload: unknown
  readonly [stepped]: true
}

/** The arguments of a call of an engine tool, mended and masked. */
export interface SafeArguments {
  readonly arguments: unknown
  readonly [stepped]: true
}

/** What the step masks: every form of every secret value of a run. */
export interface Masker {
  // Every form, the longest first, as one pattern, or nothing for none.
  readonly pattern: RegExp | undefined
  // The code units of the longest form.
  readonly longest: number
}

const mask = '***'
const replacement = '\uFFFD'
// The mark at the end of a title that the step cut.
const cutMark = '…'

const characters = (text: string) => {
  let count = 0
  for (const _ of text) count++
  return count
}

// The base64 form of the value behind `offset` bytes, without the
// characters that also hold a bit of a byte before or after it.
const base64At = (bytes: Uint8Array, offset: number) => {
  const encoded = Buffer.concat([new Uint8Array(offset), bytes])
    .toString('base64')
    .replace(/=+$/u, '')
  const first = Math.ceil((offset * 8) / 6)
  const end = Math.floor(((offset + bytes.length) * 8) / 6)
  return encoded.slice(first, end)
}

// The value in a shell, between single quotes.
const inShell = (value: string) => value.replaceAll("'", `'\\''`)

// The form as a pattern that matches it alone.
const escaped = (form: string) => form.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')

// The forms of the value in a URL: as a part of a path, and as a value of a
// form, which writes a space as `+`.
const inUrl = (value: string) => [
  encodeURIComponent(value),
  new URLSearchParams({ v: value }).toString().slice(2),
]

// A form in a URL as a pattern, in which the hex digits of each escape match
// in either case. Why only there: a URL may write an escape in either case,
// and a letter of the value keeps its case. Every `%` of the form starts an
// escape, because a `%` of the value is written `%25`.
const urlPattern = (form: string) =>
  escaped(form).replace(/%[0-9A-F]{2}/gu, (percent) =>
    percent.replace(/[A-F]/gu, (digit) => `[${digit}${digit.toLowerCase()}]`),
  )

// Each form of the value: its text, and the pattern that finds it.
const formsOf = (
  value: string,
): ReadonlyArray<{ readonly text: string; readonly source: string }> => {
  const bytes = Buffer.from(value, 'utf8')
  const literal = (text: string) => ({ text, source: escaped(text) })
  return [
    literal(value),
    literal(base64At(bytes, 0)),
    literal(base64At(bytes, 1)),
    literal(base64At(bytes, 2)),
    literal(JSON.stringify(value).slice(1, -1)),
    ...inUrl(value).map((text) => ({ text, source: urlPattern(text) })),
    literal(inShell(value)),
    ...value.split(/\r\n|\r|\n/u).map(literal),
  ]
}

const mended = (text: string) =>
  text.replaceAll('\u0000', replacement).toWellFormed()

/**
 * The masker of the secret values of a run. A value or a form of fewer than
 * `defaults.runner.maskedChars` characters is not masked.
 */
export const maskerOf = (values: Iterable<string>, binary = false): Masker => {
  const least = defaults.runner.maskedChars
  // The code units of the text that each pattern matches.
  const forms = new Map<string, number>()
  // Why mended: the text that is masked is mended first, and a value with
  // half of a character pair has no form in a URL.
  for (const value of [...values].map(mended)) {
    if (characters(value) < least) continue
    for (const { text, source } of formsOf(value)) {
      if (characters(text) < least) continue
      // In a file each code unit represents one byte, even for invalid UTF-8.
      if (binary)
        forms.set(
          Buffer.from(source).toString('latin1'),
          Buffer.byteLength(text),
        )
      else forms.set(source, text.length)
    }
  }
  // Why the longest first: at each place the pattern takes the first form
  // that matches, so the longest form there is masked.
  const sorted = [...forms].sort((a, b) => b[1] - a[1])
  return {
    pattern:
      sorted.length === 0
        ? undefined
        : new RegExp(sorted.map(([source]) => source).join('|'), 'gu'),
    longest: sorted[0]?.[1] ?? 0,
  }
}

// The places of the text that a form covers, from the start of the first form
// to the end of the last where forms overlap, in their order. Why every
// place where a form starts: two values that overlap are both masked whole.
const spansOf = (pattern: RegExp, text: string) => {
  const spans: Array<{ start: number; end: number }> = []
  pattern.lastIndex = 0
  for (let found = pattern.exec(text); found !== null; ) {
    const start = found.index
    const end = start + found[0].length
    const last = spans.at(-1)
    if (last !== undefined && start < last.end) {
      last.end = Math.max(last.end, end)
    } else {
      spans.push({ start, end })
    }
    // The next character, which a pair of code units makes.
    pattern.lastIndex =
      start + ((text.codePointAt(start) ?? 0) > 0xffff ? 2 : 1)
    found = pattern.exec(text)
  }
  return spans
}

interface Span {
  readonly start: number
  readonly end: number
  // Whether the stream gave out the `***` of this span with an earlier read.
  readonly given?: boolean
}

// The spans of the text, with its first `covered` code units in a span that
// the stream gave out already, joined with the spans that overlap it.
const spansAfter = (
  pattern: RegExp,
  text: string,
  covered: number,
): ReadonlyArray<Span> => {
  const spans = spansOf(pattern, text)
  if (covered === 0) return spans
  let end = covered
  let index = 0
  for (; index < spans.length && (spans[index]?.start ?? 0) < end; index++) {
    end = Math.max(end, spans[index]?.end ?? 0)
  }
  return [{ start: 0, end, given: true }, ...spans.slice(index)]
}

// The text with `***` in the place of each span that was not given out.
const replaced = (text: string, spans: ReadonlyArray<Span>) => {
  let out = ''
  let from = 0
  for (const { start, end, given } of spans) {
    out += text.slice(from, start) + (given ? '' : mask)
    from = end
  }
  return out + text.slice(from)
}

const masked = (masker: Masker, text: string) =>
  masker.pattern === undefined
    ? text
    : replaced(text, spansOf(masker.pattern, text))

// The text, mended and masked.
const safe = (masker: Masker, text: string) => masked(masker, mended(text))

// A value that nests deeper than the canonical form takes.
const tooDeepMark = Symbol('too deep')

// The value with `change` made to every string and every name, or
// `tooDeepMark` where it nests deeper than the canonical form takes. A name
// that would become the name of another member gets U+FFFD added until it is
// a name of its own. Why: no member is lost in silence. Why no value that is
// left as it is: the step would then give text that it did not change.
const eachText = (
  value: unknown,
  change: (text: string) => string,
  level = 1,
): unknown => {
  if (typeof value === 'string') return change(value)
  if (typeof value !== 'object' || value === null) return value
  if (level > canonicalLimits.nesting) return tooDeepMark
  if (Array.isArray(value)) {
    const items: Array<unknown> = []
    for (const item of value) {
      const inner = eachText(item, change, level + 1)
      if (inner === tooDeepMark) return inner
      items.push(inner)
    }
    return items
  }
  const entries: Array<readonly [string, string, unknown]> = []
  for (const [name, member] of Object.entries(value)) {
    const after = change(name)
    const inner = eachText(member, change, level + 1)
    if (inner === tooDeepMark) return inner
    entries.push([name, after, inner])
  }
  const members = new Map<string, unknown>()
  // Why the unchanged names first: a name that the change left alone keeps
  // its member.
  for (const [name, after, member] of entries) {
    if (name === after) members.set(name, member)
  }
  for (const [name, after, member] of entries) {
    if (name === after) continue
    let unique = after
    while (members.has(unique)) unique += replacement
    members.set(unique, member)
  }
  return Object.fromEntries(members)
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

// The bytes of the code point that starts at `index` in UTF-8, and its code
// units.
const pointAt = (text: string, index: number) => {
  const point = text.codePointAt(index) as number
  if (point < 0x80) return { bytes: 1, units: 1 }
  if (point < 0x800) return { bytes: 2, units: 1 }
  if (point < 0x10000) return { bytes: 3, units: 1 }
  return { bytes: 4, units: 2 }
}

// Cut at `limit` bytes in UTF-8, keeping a larger character in a piece of
// its own. An empty text is one empty piece.
const pieces = (text: string, limit: number): ReadonlyArray<string> => {
  if (bytes(text) <= limit) return [text]
  const result: Array<string> = []
  let start = 0
  let size = 0
  for (let index = 0; index < text.length; ) {
    const point = pointAt(text, index)
    if (size > 0 && size + point.bytes > limit) {
      result.push(text.slice(start, index))
      start = index
      size = 0
    }
    size += point.bytes
    index += point.units
  }
  result.push(text.slice(start))
  return result
}

const made = <T extends string, P>(type: T, payload: P) =>
  ({ type, payload }) as SafeEvent & { readonly type: T; readonly payload: P }

export const toolDefinitions = (
  masker: Masker,
  tools: ReadonlyArray<{ name: string; digest: string }>,
) =>
  made('run.tools', {
    servers: [
      {
        name: 'nigel',
        tools: tools.map(({ name, digest }) => ({
          name: safe(masker, name),
          digest,
        })),
      },
    ],
  })

/**
 * The text of a stream once its bytes became text, the text was mended and
 * the secrets were masked, without the cut.
 */
export interface TextStream {
  /** The text of one read, without the end that it keeps back. */
  readonly read: (bytes: Uint8Array) => string
  /** The text that the stream still kept back. */
  readonly end: () => string
}

/**
 * A stream of bytes, such as output or a raw transcript, as text that is
 * mended and masked. A character that is split across two reads is joined.
 * It keeps the end of each read back until the next one arrives, as many
 * code units as the longest form less one, so a secret that is split across
 * two reads is masked too.
 */
export const textStream = (masker: Masker): TextStream => {
  // Why `ignoreBOM`: a byte order mark is text that the command wrote.
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  let kept = ''
  // The first code units of `kept` that lie in a span whose `***` the stream
  // gave out already.
  let covered = 0
  return {
    read: (input) => {
      const text = kept + mended(decoder.decode(input, { stream: true }))
      const { pattern, longest } = masker
      if (pattern === undefined) {
        kept = ''
        return text
      }
      // Each form that starts before `until` ends inside the text, so it is
      // found whole there, and no form that the next read completes starts
      // before it.
      let until = Math.max(0, text.length - (longest - 1))
      const unit = text.charCodeAt(until)
      if (unit >= 0xdc00 && unit <= 0xdfff) until -= 1
      const spans = spansAfter(pattern, text, covered)
      // A span that the stream gave out starts at 0, so it crosses `until`
      // also when `until` is 0.
      const crossing = spans.find(
        ({ start, end, given }) => end > until && (start < until || given),
      )
      kept = text.slice(until)
      covered = crossing === undefined ? 0 : crossing.end - until
      // Why a span that crosses `until` is given out now, and its end kept
      // as covered: a form that the next read completes and that overlaps it
      // is masked as one with it, and the stream keeps back no more than the
      // longest form, however long the span grows.
      const end = crossing?.start ?? until
      return (
        replaced(
          text.slice(0, end),
          spans.filter((span) => span.end <= end),
        ) + (crossing === undefined || crossing.given ? '' : mask)
      )
    },
    end: () => {
      const text = kept + mended(decoder.decode())
      const out =
        masker.pattern === undefined
          ? text
          : replaced(text, spansAfter(masker.pattern, text, covered))
      kept = ''
      covered = 0
      return out
    },
  }
}

/** Only setup and start carry a phase. */
export type OutputOf = Omit<
  Extract<PayloadOf<'action.output'>, { readonly text: string }>,
  'text'
> & { readonly phase?: 'setup' | 'start' }

export type OutputBlock = SafeEvent & {
  readonly type: 'setup.output' | 'action.output'
  readonly payload: OutputOf & { readonly text: string }
}

/** A stream of command output. */
export interface OutputStream {
  readonly read: (bytes: Uint8Array) => ReadonlyArray<OutputBlock>
  readonly end: () => ReadonlyArray<OutputBlock>
}

function outputSource(named: OutputOf) {
  // Reserve six bytes per output byte for JSON escapes such as \u0001.
  const room =
    defaults.thread.payload - bytes(JSON.stringify({ ...named, text: '' }))
  const limit = Math.min(defaults.runner.outputBytes, Math.floor(room / 6))
  const type = named.phase ? 'setup.output' : 'action.output'
  return { named, type, limit } as const
}

/**
 * The output of a command as `setup.output` or `action.output` events of
 * at most `defaults.runner.outputBytes` of text each. A read that gives no
 * text makes none.
 */
export const outputStream = (masker: Masker, of: OutputOf): OutputStream => {
  const stream = textStream(masker)
  // Why the command too: a definition can name a secret in it, such as a
  // token in the address of a clone.
  const { named, type, limit } = outputSource({
    ...of,
    command: safe(masker, of.command),
  })
  const events = (text: string) =>
    text === ''
      ? []
      : pieces(text, limit).map((piece) =>
          made(type, { ...named, text: piece }),
        )
  return {
    read: (input) => events(stream.read(input)),
    end: () => events(stream.end()),
  }
}

// A byte can change stream at every write. Keep a reference to the same
// source for each byte and make events only as the sender drains them.
function outputTail(capacity: number) {
  type Source = ReturnType<typeof outputSource>
  const data = Buffer.alloc(capacity)
  const sources = new Array<Source>(capacity)
  const last: Partial<Record<OutputOf['stream'], Source>> = {}
  let written = 0
  return {
    add({ text, ...named }: OutputBlock['payload']) {
      const { stream, command, phase } = named
      let source = last[stream]
      if (source?.named.command !== command || source.named.phase !== phase) {
        source = outputSource(named)
        last[stream] = source
      }
      for (const byte of Buffer.from(text)) {
        const index = written++ % capacity
        data[index] = byte
        sources[index] = source
      }
    },
    *drain(limit: number): Generator<SafeEvent> {
      let start = Math.max(0, written - limit)
      while (
        start < written &&
        (data.readUInt8(start % capacity) & 0xc0) === 0x80
      )
        start++
      const omitted = start
      while (start < written) {
        const index = start % capacity
        const source = sources[index] as Source
        if (start && start === omitted)
          yield made(source.type, { left_out: omitted })
        // Always take one whole character. The sixfold JSON allowance can
        // leave fewer than four bytes even when the character itself fits.
        let end = start + 1
        while (
          end < written &&
          (data.readUInt8(end % capacity) & 0xc0) === 0x80
        )
          end++
        while (
          end < written &&
          end - start < source.limit &&
          sources[end % capacity] === source
        )
          end++
        while (
          end < written &&
          (data.readUInt8(end % capacity) & 0xc0) === 0x80
        )
          end--
        const stop = index + end - start
        const text =
          stop <= capacity
            ? data.toString('utf8', index, stop)
            : Buffer.concat([
                data.subarray(index),
                data.subarray(0, stop - capacity),
              ]).toString()
        yield made(source.type, { ...source.named, text })
        start = end
      }
    },
  }
}

/** One attempt, after the streams have masked and cut their blocks. */
export function outputCap(headBytes: number, tailBytes: number) {
  let tail: ReturnType<typeof outputTail> | undefined
  let room = headBytes
  let total = 0
  return {
    write(blocks: ReadonlyArray<OutputBlock>) {
      const send: OutputBlock[] = []
      for (let block of blocks) {
        const { type, payload } = block
        const size = bytes(payload.text)
        total += size
        if (size <= room) {
          send.push(block)
          room -= size
          continue
        }
        if (room) {
          const data = Buffer.from(payload.text)
          while ((data.readUInt8(room) & 0xc0) === 0x80) room--
          if (room)
            send.push(
              made(type, { ...payload, text: data.toString('utf8', 0, room) }),
            )
          block = made(type, { ...payload, text: data.toString('utf8', room) })
          room = 0
        }
        // Up to three bytes of a four-byte character may straddle the head.
        tail ??= outputTail(tailBytes + 3)
        tail.add(block.payload)
      }
      return send
    },
    *end(): Generator<SafeEvent> {
      if (!tail) return
      yield* tail.drain(
        total <= headBytes + tailBytes ? tailBytes + 3 : tailBytes,
      )
      tail = undefined
    },
  }
}

// A text as events of the type, several when it has more than
// `defaults.runner.messageBytes`.
const textEvents = (type: string) => (masker: Masker, text: string) =>
  pieces(safe(masker, text), defaults.runner.messageBytes).map((piece) =>
    made(type, { text: piece }),
  )

/** A message of the agent as `agent.message` events. */
export const agentMessage = textEvents('agent.message')

/** A notice as `harness.notice` events. */
export const harnessNotice = textEvents('harness.notice')

export function subAgentEvent(
  masker: Masker,
  event: Extract<HarnessEvent, { type: 'sub_agent' }>,
  duration: number,
) {
  const { execution, status } = event
  if (status !== 'started')
    return made(`sub_agent.${status}`, { execution, duration_ms: duration })
  const { parent } = event
  const known = event.model !== undefined
  const [name, model] = fitTexts(
    { execution, parent, name: '', ...(known && { model: '' }) },
    safe(masker, event.name),
    safe(masker, event.model ?? ''),
  )
  return made('sub_agent.started', {
    execution,
    parent,
    name,
    ...(known && { model }),
  })
}

export function sessionEvents(
  masker: Masker,
  event: Exclude<
    HarnessEvent,
    { type: 'turn_end' | 'permission' | 'sub_agent' }
  >,
): SafeEvent[] {
  switch (event.type) {
    case 'message':
      return agentMessage(masker, event.text)
    case 'notice':
      return harnessNotice(masker, event.text)
    case 'compaction':
      return [sessionCompacted(masker, event.summary)]
    case 'tool_call': {
      const { id, kind, title, status, subAgent } = event
      return [
        toolCall(masker, {
          id,
          kind,
          title,
          status,
          ...(subAgent !== undefined && { sub_agent: subAgent }),
        }),
      ]
    }
    case 'usage': {
      const { context, tokens, cost } = event
      return [
        made('usage', {
          ...(event.partial && { partial: true }),
          ...(context && { context }),
          ...(tokens && {
            tokens: tokens.map(({ model, kind, count }) => ({
              model: safe(masker, model),
              kind: safe(masker, kind),
              count,
            })),
          }),
          ...(cost && { cost: { usd: cost.usd, source: 'harness' } }),
        } satisfies PayloadOf<'usage'>),
      ]
    }
  }
}

/**
 * A compaction as one `session.compacted` event, whose summary is cut at
 * `defaults.runner.messageBytes`.
 */
export const sessionCompacted = (masker: Masker, summary?: string) =>
  made(
    'session.compacted',
    summary === undefined
      ? {}
      : {
          summary: pieces(
            safe(masker, summary),
            defaults.runner.messageBytes,
          )[0],
        },
  )

// The bytes of a text in the canonical form, without its quotes.
const formBytes = (text: string) => bytes(JSON.stringify(text)) - 2

// The longest start of the text that takes at most `room` bytes in the
// canonical form with `…` after it, and the mark.
const cutTo = (text: string, room: number) => {
  const left = room - formBytes(cutMark)
  let size = 0
  let index = 0
  while (index < text.length) {
    const { units } = pointAt(text, index)
    const point = formBytes(text.slice(index, index + units))
    if (size + point > left) break
    size += point
    index += units
  }
  return text.slice(0, index) + cutMark
}

// Keep the second text unless even the mark of the first would not fit.
// JSON.stringify escapes strings as the canonical form does.
const fitTexts = (empty: object, first: string, second: string) => {
  const room = defaults.runner.toolCallBytes - bytes(JSON.stringify(empty))
  const left = room - formBytes(second)
  if (formBytes(first) <= left) return [first, second] as const
  if (left >= formBytes(cutMark)) return [cutTo(first, left), second] as const
  return [cutMark, cutTo(second, room - formBytes(cutMark))] as const
}

export const permissionDecided = (
  masker: Masker,
  call: PayloadOf<'permission.decided'>,
) => {
  const [subject, title] = fitTexts(
    { ...call, subject: '', title: '' },
    safe(masker, call.subject),
    safe(masker, call.title),
  )
  return made('permission.decided', { ...call, subject, title })
}

// Leave room for both marks even if only one end names a sub-agent.
const idRoom =
  defaults.runner.toolCallBytes -
  bytes(
    JSON.stringify({
      id: '',
      kind: 'execute',
      title: cutMark,
      sub_agent: cutMark,
      status: 'completed',
    } satisfies PayloadOf<'tool.call'>),
  )

/**
 * A tool call as one `tool.call` event. Its id is mended, and its title is
 * mended and masked. A call of more than `defaults.runner.toolCallBytes` in
 * its canonical form gets its title cut, with `…` at the cut. An id that
 * passes the room that the longest kind and status leave is cut, with `…`.
 * Why from the id alone: the start and the end of one call then keep the
 * same id, whatever their title and their status.
 */
export const toolCall = (masker: Masker, call: PayloadOf<'tool.call'>) => {
  const mendedId = mended(call.id)
  const id = formBytes(mendedId) > idRoom ? cutTo(mendedId, idRoom) : mendedId
  const named = call.sub_agent !== undefined
  const [title, sub_agent] = fitTexts(
    { ...call, id, title: '', ...(named && { sub_agent: '' }) },
    safe(masker, call.title),
    safe(masker, call.sub_agent ?? ''),
  )
  return made('tool.call', { ...call, id, title, ...(named && { sub_agent }) })
}

/**
 * The arguments of a call of an engine tool, with every string and every
 * name mended and masked. Arguments that nest deeper than the canonical form
 * takes fail with a `CanonicalError` at the root, and give no arguments.
 * Why: the step does not walk them whole, so it cannot say that they hold
 * no secret. Why at the root: a place inside them is written from their
 * names, and a secret can lie across names in a form that no masking knows.
 */
export const toolArguments = (
  masker: Masker,
  value: unknown,
): Result.Result<SafeArguments, CanonicalError> =>
  Result.map(
    safeJson(masker, value),
    (changed) => ({ arguments: changed }) as SafeArguments,
  )

export const safeJson = (masker: Masker, value: unknown) => {
  const changed = eachText(value, (text) => safe(masker, text))
  return changed === tooDeepMark
    ? Result.fail(new CanonicalError({ at: '', message: tooDeep }))
    : Result.succeed(changed)
}
