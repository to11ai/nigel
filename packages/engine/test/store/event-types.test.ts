import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { Exit, Schema } from 'effect'
import { describe, expect, test } from 'vitest'
import { eventTypes } from '../../src/store/event-types.ts'
import { publishedPayloadSchemas } from '../../src/store/json-schema.ts'
import { readers } from '../../src/store/readers.ts'
import { engineRoot } from '../guards/source.ts'

// The JSON Schemas of the payloads are committed under schemas/events, one
// file for each type and version. Run the tests in update mode
// (`pnpm --filter @nigel/engine test -u`) to write them again from the code.
const registered = Object.entries(eventTypes).map(([type, entry]) => ({
  type,
  entry,
  file: `${type}.v${entry.v}.json`,
}))

type JsonObject = { readonly [keyword: string]: unknown }

describe('the registry of event types', () => {
  test('holds comment.added, a process event whose text is content', () => {
    const { payload: _, ...entry } = eventTypes['comment.added']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['text'],
      endsAttempt: false,
    })
  })

  test('holds question.asked, a process event whose text is content', () => {
    const { payload, ...entry } = eventTypes['question.asked']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['text'],
      endsAttempt: false,
    })
    const fits = Schema.is(payload)
    expect(fits({ number: 1, text: 'Which port?' })).toBe(true)
    expect(fits({ number: 0, text: 'Which port?' })).toBe(false)
    expect(fits({ number: 1 })).toBe(false)
  })

  test('holds redirect.requested, a process event whose text is content', () => {
    const { payload, ...entry } = eventTypes['redirect.requested']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['text'],
      endsAttempt: false,
    })
    expect(Schema.is(payload)({ text: 'Use port 8080.' })).toBe(true)
  })

  test('holds question.answered, a process event whose text is content', () => {
    const { payload, ...entry } = eventTypes['question.answered']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['text'],
      endsAttempt: false,
    })
    const fits = Schema.is(payload)
    expect(fits({ number: 1, text: '8080.' })).toBe(true)
    expect(fits({ number: 0, text: '8080.' })).toBe(false)
    expect(fits({ number: 1 })).toBe(false)
  })

  test('holds question.skipped and answer.refused, process events without content', () => {
    const { payload: skipped, ...skip } = eventTypes['question.skipped']
    const { payload: refused, ...refusal } = eventTypes['answer.refused']
    for (const entry of [skip, refusal]) {
      expect(entry).toEqual({
        class: 'process',
        v: 1,
        content: [],
        endsAttempt: false,
      })
    }
    const skips = Schema.is(skipped)
    expect(skips({ number: 1, reason: 'person' })).toBe(true)
    expect(skips({ number: 1, reason: 'bored' })).toBe(false)
    expect(skips({ number: 1 })).toBe(false)
    const refuses = Schema.is(refused)
    for (const state of ['answered', 'skipped', 'closed']) {
      expect(refuses({ number: 1, state })).toBe(true)
    }
    expect(refuses({ number: 1, state: 'open' })).toBe(false)
  })

  test('holds gate.answered, a process event whose note and payload are content', () => {
    const { payload, ...entry } = eventTypes['gate.answered']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['note', 'payload'],
      endsAttempt: false,
    })
    const fits = Schema.is(payload)
    const answer = {
      gate: 'plan_approval',
      entry: 1,
      state: 'rejected',
      digest: 'a'.repeat(64),
      role: 'approver',
      board: 'cli',
      shown: 'none',
    }
    expect(fits(answer)).toBe(true)
    expect(fits({ ...answer, note: 'Too broad.' })).toBe(true)
    expect(
      fits({ ...answer, state: 'received', payload: { merged: true } }),
    ).toBe(true)
    expect(fits({ ...answer, state: 'received', payload: null })).toBe(true)
    // The board, how the subject was shown and the digest take only the
    // forms of 0.1.
    expect(fits({ ...answer, board: 'slack' })).toBe(false)
    expect(fits({ ...answer, shown: 'board' })).toBe(false)
    expect(fits({ ...answer, digest: 'a'.repeat(63) })).toBe(false)
    // The refusals of the gate: one item for each person, and the member is
    // left out when nobody was refused.
    const refusals = [
      { actor: { kind: 'user', id: 'alice' }, count: 2 },
      { actor: { kind: 'user', id: 'bob' }, count: 1 },
    ]
    expect(fits({ ...answer, refusals })).toBe(true)
    expect(fits({ ...answer, refusals: [] })).toBe(false)
    expect(fits({ ...answer, refusals: [{ ...refusals[0], count: 0 }] })).toBe(
      false,
    )
  })

  test('holds gate.refused, a process event whose digest is content', () => {
    const { payload, ...entry } = eventTypes['gate.refused']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['digest'],
      endsAttempt: false,
    })
    const fits = Schema.is(payload)
    for (const reason of [
      'not_open',
      'subject_removed',
      'digest_missing',
      'digest_mismatch',
    ]) {
      expect(fits({ gate: 'plan_approval', reason })).toBe(true)
    }
    expect(fits({ gate: 'plan_approval', reason: 'unknown_gate' })).toBe(false)
    // The digest that the caller sent, cut at 64 characters.
    const refused = { gate: 'plan_approval', reason: 'digest_mismatch' }
    expect(fits({ ...refused, digest: 'not a digest' })).toBe(true)
    expect(fits({ ...refused, digest: '😀'.repeat(64) })).toBe(true)
    expect(fits({ ...refused, digest: 'a'.repeat(65) })).toBe(false)
  })

  test('holds gate.expired, a process event of structure with the refusals of its gate', () => {
    const { payload, ...entry } = eventTypes['gate.expired']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: [],
      endsAttempt: false,
    })
    const fits = Schema.is(payload)
    const expired = { gate: 'plan_approval', entry: 1, reason: 'timeout' }
    expect(fits(expired)).toBe(true)
    expect(fits({ ...expired, reason: 'subject_removed' })).toBe(true)
    expect(fits({ ...expired, reason: 'moved' })).toBe(false)
    expect(fits({ ...expired, entry: 0 })).toBe(false)
    const refusals = [{ actor: { kind: 'user', id: 'alice' }, count: 1 }]
    expect(fits({ ...expired, refusals })).toBe(true)
    expect(fits({ ...expired, refusals: [] })).toBe(false)
  })

  test('holds gate_expired as a reason of task.needs_decision, and expire as a kind of background.failed', () => {
    const needs = Schema.is(eventTypes['task.needs_decision'].payload)
    expect(needs({ reason: 'gate_expired', stage: 'plan_approval' })).toBe(true)
    const failed = Schema.is(eventTypes['background.failed'].payload)
    expect(
      failed({ kind: 'expire', attempts: 8, fault: 'DatabaseError' }),
    ).toBe(true)
  })

  test('keeps the paths grouped by fault as content of task.needs_decision', () => {
    const { payload, content } = eventTypes['task.needs_decision']
    const fits = Schema.is(payload)
    const decision = (fault: string) => ({
      reason: 'file_fault',
      stage: 'plan',
      files: [{ fault, paths: ['out/a'] }],
    })
    expect(fits(decision('missing'))).toBe(true)
    expect(fits(decision('unknown'))).toBe(false)
    expect(content).toEqual(['files'])
  })

  test('holds artifact.added: a link that can have a title, a document that has one, or a file', () => {
    const { payload, ...entry } = eventTypes['artifact.added']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['title', 'url', 'document', 'path', 'digest'],
      references: ['document'],
      endsAttempt: false,
    })
    const document = {
      digest:
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
      size: 0,
    }
    const fits = Schema.is(payload)
    expect(fits({ url: 'https://example.com/acme/api/pull/1' })).toBe(true)
    expect(
      fits({ title: 'PR', url: 'https://example.com/acme/api/pull/1' }),
    ).toBe(true)
    // A link is an `http` or `https` address without white space, so no
    // board gets a link that runs a script when a person follows it.
    expect(fits({ url: 'http://example.com' })).toBe(true)
    for (const url of [
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'ftp://example.com/plan',
      ' https://example.com',
      'https:/example.com',
      'https://',
      'https://example.com/a b',
      'https://example.com\njavascript:alert(1)',
    ]) {
      expect(fits({ url }), url).toBe(false)
    }
    expect(fits({ title: 'Plan', document })).toBe(true)
    expect(fits({ document })).toBe(false)
    expect(fits({ title: 'Plan' })).toBe(false)
    expect(fits({ document: { digest: 'x', size: 0 } })).toBe(false)
    expect(fits({ document: { ...document, size: -1 } })).toBe(false)
    const file = {
      path: 'out/report.pdf',
      digest: document.digest,
      size: 7,
      stage: 'implement',
    }
    expect(fits(file)).toBe(true)
    expect(fits({ ...file, title: 'Report', replaces: 'e1a.0123abcd' })).toBe(
      true,
    )
    for (const wrong of [
      { ...file, digest: 'x' },
      { ...file, size: -1 },
      { ...file, size: 1.5 },
      { ...file, replaces: 'out/report.pdf' },
      { path: file.path, digest: file.digest, size: 7 },
    ]) {
      expect(fits(wrong), JSON.stringify(wrong)).toBe(false)
    }
  })

  test('holds run.started, whose one member names the runner', () => {
    const fits = Schema.is(eventTypes['run.started'].payload)
    expect(fits({ runner: 'runner-1' })).toBe(true)
    expect(fits({})).toBe(false)
    expect(fits({ runner: '' })).toBe(false)
  })

  test('holds the events that a runner appends, with the content that each names', () => {
    const entries = Object.fromEntries(
      (
        [
          'setup.output',
          'action.output',
          'agent.message',
          'tool.call',
          'usage',
          'harness.notice',
          'run.tools',
          'session.compacted',
          'permission.decided',
        ] as const
      ).map((type) => {
        const { payload: _, ...entry } = eventTypes[type]
        return [type, entry]
      }),
    )
    const stream = (content: ReadonlyArray<string>) => ({
      class: 'stream',
      v: 1,
      content,
      endsAttempt: false,
    })
    expect(entries).toEqual({
      'setup.output': stream(['text']),
      'action.output': stream(['text']),
      'agent.message': stream(['text']),
      'tool.call': stream(['title', 'sub_agent']),
      'permission.decided': {
        ...stream(['subject', 'title']),
        class: 'process',
      },
      usage: stream([]),
      'harness.notice': stream(['text']),
      'run.tools': { ...stream([]), class: 'process' },
      'session.compacted': { ...stream(['summary']), class: 'process' },
    })
    const output = Schema.is(eventTypes['setup.output'].payload)
    const line = {
      command: 'npm ci',
      phase: 'setup',
      stream: 'out',
      text: 'ok',
    }
    expect(output(line)).toBe(true)
    expect(output({ ...line, phase: 'run' })).toBe(false)
    expect(output({ ...line, stream: 'stdout' })).toBe(false)
    // The mark of output that was left out holds the bytes and nothing else.
    const { phase: _, ...block } = line
    for (const [type, whole] of [
      ['setup.output', line],
      ['action.output', block],
    ] as const) {
      const decode = Schema.decodeUnknownExit(eventTypes[type].payload, {
        onExcessProperty: 'error',
      })
      const fits = (payload: unknown) => Exit.isSuccess(decode(payload))
      expect(fits(whole)).toBe(true)
      expect(fits({ left_out: 2_097_152 })).toBe(true)
      expect(fits({ left_out: 0 })).toBe(false)
      expect(fits({ left_out: 1.5 })).toBe(false)
      expect(fits({ ...whole, left_out: 1 })).toBe(false)
    }
    // The output of an action has no phase.
    expect(
      Exit.isSuccess(
        Schema.decodeUnknownExit(eventTypes['action.output'].payload, {
          onExcessProperty: 'error',
        })(line),
      ),
    ).toBe(false)
    const call = Schema.is(eventTypes['tool.call'].payload)
    const started = {
      id: 't1',
      kind: 'execute',
      title: 'ls',
      status: 'started',
    }
    expect(call(started)).toBe(true)
    expect(call({ ...started, kind: '*' })).toBe(false)
    expect(call({ ...started, status: 'cancelled' })).toBe(false)
    // A harness that reports less leaves the rest out.
    const usage = Schema.is(eventTypes.usage.payload)
    expect(usage({})).toBe(true)
    expect(usage({ cost: { usd: 0.1, source: 'harness' } })).toBe(true)
    expect(usage({ tokens: [{ model: 'm', kind: 'input', count: -1 }] })).toBe(
      false,
    )
  })

  test('holds update.posted, a process event whose text is content', () => {
    const { payload, ...entry } = eventTypes['update.posted']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['text'],
      endsAttempt: false,
    })
    const decode = Schema.decodeUnknownExit(payload, {
      onExcessProperty: 'error',
    })
    expect(Exit.isSuccess(decode({ text: 'Tests pass now.' }))).toBe(true)
    expect(Exit.isSuccess(decode({ text: 'x', run: 'y' }))).toBe(false)
  })

  test('holds follow_up.added, a process event whose key, title and reason are content', () => {
    const { payload, ...entry } = eventTypes['follow_up.added']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['key', 'title', 'reason'],
      endsAttempt: false,
    })
    const decode = Schema.decodeUnknownExit(payload, {
      onExcessProperty: 'error',
    })
    const added = {
      key: 'flaky-login-test',
      title: 'The login test is flaky',
      reason: 'It fails one run in ten.',
      stage: 'implement',
    }
    expect(Exit.isSuccess(decode(added))).toBe(true)
    expect(Exit.isSuccess(decode({ ...added, key: '' }))).toBe(false)
    const { stage: _, ...withoutStage } = added
    expect(Exit.isSuccess(decode(withoutStage))).toBe(false)
  })

  test('holds memory.recorded, a process event whose key and text are content and whose stage and replaces are structure', () => {
    const { payload, ...entry } = eventTypes['memory.recorded']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['key', 'text'],
      endsAttempt: false,
    })
    const decode = Schema.decodeUnknownExit(payload, {
      onExcessProperty: 'error',
    })
    const recorded = {
      key: 'tests',
      text: 'The tests need `--run`.',
      stage: 'implement',
    }
    expect(Exit.isSuccess(decode(recorded))).toBe(true)
    expect(
      Exit.isSuccess(decode({ ...recorded, replaces: 'e1f.0a1b2c3d' })),
    ).toBe(true)
    expect(Exit.isSuccess(decode({ ...recorded, replaces: 'plan' }))).toBe(
      false,
    )
    expect(Exit.isSuccess(decode({ ...recorded, key: '' }))).toBe(false)
    expect(Exit.isSuccess(decode({ ...recorded, text: '' }))).toBe(false)
    const { stage: _, ...withoutStage } = recorded
    expect(Exit.isSuccess(decode(withoutStage))).toBe(false)
  })

  test('holds result.rejected, whose errors are content', () => {
    const { payload, ...entry } = eventTypes['result.rejected']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['errors'],
      endsAttempt: false,
    })
    const fits = Schema.is(payload)
    expect(
      fits({ errors: [{ path: '/plan', message: 'must be string' }] }),
    ).toBe(true)
    expect(fits({ errors: [] })).toBe(false)
  })

  test.each([
    {
      type: 'run.started',
      class: 'process',
      content: [],
      endsAttempt: false,
    },
    {
      type: 'run.ended',
      class: 'process',
      content: ['result'],
      endsAttempt: true,
    },
    {
      type: 'run.lease_expired',
      class: 'process',
      content: [],
      endsAttempt: true,
    },
    {
      type: 'run.over',
      class: 'process',
      content: [],
      endsAttempt: false,
    },
    {
      type: 'run.released',
      class: 'process',
      content: [],
      endsAttempt: true,
    },
    {
      type: 'run.retried',
      class: 'process',
      content: [],
      endsAttempt: true,
    },
    {
      type: 'agent.message',
      class: 'stream',
      content: ['text'],
      endsAttempt: false,
    },
  ] as const)('holds $type, a $class event', ({ type, ...expected }) => {
    const { payload: _, ...entry } = eventTypes[type]
    expect(entry).toEqual({ ...expected, v: 1 })
  })

  test('holds task.created, a process event whose title and body are content', () => {
    const { payload, ...entry } = eventTypes['task.created']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['title', 'body'],
      endsAttempt: false,
    })
    const created = {
      title: 'Add a health check',
      body: 'GET /health answers 200.',
      labels: ['agent'],
      needs: ['tsk_01m904g9m0fparxt416r4hcvvb'],
      number: 2,
      definition: { version: 1, digest: 'a'.repeat(64) },
      start: 'planning',
    }
    const decode = Schema.decodeUnknownExit(payload, {
      onExcessProperty: 'error',
    })
    expect(Exit.isSuccess(decode(created))).toBe(true)
    expect(Exit.isSuccess(decode({ ...created, stage: 'plan' }))).toBe(false)
    const { start: _, ...withoutStart } = created
    expect(Exit.isSuccess(decode(withoutStart))).toBe(false)
    expect(
      Exit.isSuccess(
        decode({ ...created, definition: { version: 1, digest: 'a' } }),
      ),
    ).toBe(false)
  })

  test('holds result.submitted, a process event whose result is content', () => {
    const { payload, ...entry } = eventTypes['result.submitted']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['result'],
      endsAttempt: false,
    })
    const decode = Schema.decodeUnknownExit(payload, {
      onExcessProperty: 'error',
    })
    expect(
      Exit.isSuccess(decode({ stage: 'planning', result: { ok: true } })),
    ).toBe(true)
    expect(Exit.isSuccess(decode({ stage: 'planning' }))).toBe(false)
    expect(
      Exit.isSuccess(decode({ stage: 'planning', result: 1, run: 'x' })),
    ).toBe(false)
  })

  test('holds payload.removed, a process event whose reason is content', () => {
    const { payload, ...entry } = eventTypes['payload.removed']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: ['reason'],
      endsAttempt: false,
    })
    const removed = {
      cursor: 'e2.a80a2346',
      type: 'result.submitted',
      reason: 'A secret leaked.',
      kept: { stage: 'planning' },
      emptied: [
        { what: 'title' },
        { what: 'body' },
        { what: 'result', stage: 'planning' },
        { what: 'run_result', run: 'run_01m904j938e4ysf3bc1z9s07zj' },
      ],
      deleted: {
        contents: 1,
        transcripts: [{ run: 'run_01m904j938e4ysf3bc1z9s07zj', attempt: 1 }],
      },
      prompts: [{ run: 'run_01m904j938e4ysf3bc1z9s07zj', attempt: 1 }],
      runs: ['run_01m904j938e4ysf3bc1z9s07zj'],
    }
    const decode = Schema.decodeUnknownExit(payload, {
      onExcessProperty: 'error',
    })
    expect(Exit.isSuccess(decode(removed))).toBe(true)
    expect(Exit.isSuccess(decode({ ...removed, cursor: 'x' }))).toBe(false)
    expect(
      Exit.isSuccess(decode({ ...removed, emptied: [{ what: 'stage' }] })),
    ).toBe(false)
    expect(
      Exit.isSuccess(
        decode({ ...removed, deleted: { contents: -1, transcripts: [] } }),
      ),
    ).toBe(false)
  })

  test.each(['task.finished', 'task.cancelled'] as const)(
    'holds %s, a process event without members',
    (type) => {
      const { payload, ...entry } = eventTypes[type]
      expect(entry).toEqual({
        class: 'process',
        v: 1,
        content: [],
        endsAttempt: false,
      })
      const decode = Schema.decodeUnknownExit(payload, {
        onExcessProperty: 'error',
      })
      expect(Exit.isSuccess(decode({}))).toBe(true)
      expect(Exit.isSuccess(decode({ reason: 'done' }))).toBe(false)
    },
  )

  test('holds retention.applied, a process event that says what it deleted', () => {
    const { payload, ...entry } = eventTypes['retention.applied']
    expect(entry).toEqual({
      class: 'process',
      v: 1,
      content: [],
      endsAttempt: false,
    })
    const decode = Schema.decodeUnknownExit(payload, {
      onExcessProperty: 'error',
    })
    const applied = { deleted: { stream_events: 3, transcripts: 1 } }
    expect(Exit.isSuccess(decode(applied))).toBe(true)
    expect(Exit.isSuccess(decode({ deleted: { stream_events: 3 } }))).toBe(
      false,
    )
    expect(
      Exit.isSuccess(
        decode({ deleted: { stream_events: -1, transcripts: 0 } }),
      ),
    ).toBe(false)
    expect(
      Exit.isSuccess(
        decode({ deleted: { stream_events: 1, transcripts: 0, contents: 1 } }),
      ),
    ).toBe(false)
  })

  test.each(registered)('$type has a class and a version', ({ entry }) => {
    expect(['process', 'stream']).toContain(entry.class)
    expect(Number.isSafeInteger(entry.v) && entry.v >= 1).toBe(true)
  })

  test.each(registered)(
    'every content member of $type is a member of its schema',
    ({ file, entry }) => {
      const schema = publishedPayloadSchemas[file] as JsonObject
      const shapes = (schema.anyOf as ReadonlyArray<JsonObject>) ?? [schema]
      const members = shapes.flatMap((shape) =>
        Object.keys((shape.properties as object) ?? {}),
      )
      expect(entry.content.filter((name) => !members.includes(name))).toEqual(
        [],
      )
    },
  )
})

describe('the published JSON Schemas of the payloads', () => {
  test.each(registered)(
    'the committed schema of $type is the one the code generates',
    async ({ file }) => {
      await expect(
        `${JSON.stringify(publishedPayloadSchemas[file], null, 2)}\n`,
      ).toMatchFileSnapshot(`../../schemas/events/${file}`)
    },
  )

  test('each version has a schema and exactly the earlier versions have readers', () => {
    const schemas = ['vectors.json']
    const earlier = []
    for (const { type, entry } of registered) {
      for (let v = 1; v <= entry.v; v++) {
        const name = `${type}.v${v}`
        schemas.push(`${name}.json`)
        if (v < entry.v) earlier.push(name)
      }
    }
    expect(readdirSync(join(engineRoot, 'schemas/events')).sort()).toEqual(
      schemas.sort(),
    )
    expect(Object.keys(readers).sort()).toEqual(earlier.sort())
  })

  test.each(registered)(
    'the schema of $type names the dialect 2020-12 and has no $id',
    ({ file }) => {
      const schema = publishedPayloadSchemas[file]
      expect(schema?.$schema).toBe(
        'https://json-schema.org/draft/2020-12/schema',
      )
      expect(schema).not.toHaveProperty('$id')
    },
  )

  test.each(registered)(
    'the schema of $type refuses an unknown member',
    ({ file }) => {
      const open = mapsIn(publishedPayloadSchemas[file])
        .filter(({ schema }) => schema.additionalProperties !== false)
        .filter(({ schema }) => !isMapByName(schema))
        .map(({ at }) => at)
      expect(open).toEqual([])
      expect(mapsIn(publishedPayloadSchemas[file])).not.toEqual([])
    },
  )
})

// A map whose names the writer chooses, such as the values of variables by
// name: it names no member of its own, and every member has the schema of its
// value. Why it is allowed: it has no unknown member, because any name is a
// member, and its value is still checked.
const isMapByName = (schema: JsonObject) =>
  !('properties' in schema) &&
  typeof schema.additionalProperties === 'object' &&
  schema.additionalProperties !== null

interface Found {
  // Where the schema lies in the published file, as a JSON pointer.
  readonly at: string
  readonly schema: JsonObject
}

// Every schema inside a JSON Schema that names the members of an object, or
// that is an object without members, as a payload without members is.
function mapsIn(schema: unknown, at = ''): ReadonlyArray<Found> {
  if (typeof schema !== 'object' || schema === null) return []
  const inner = Object.entries(schema).flatMap(([keyword, value]) =>
    mapsIn(value, `${at}/${keyword}`),
  )
  const map =
    'properties' in schema || ('type' in schema && schema.type === 'object')
  return map ? [{ at, schema }, ...inner] : inner
}
