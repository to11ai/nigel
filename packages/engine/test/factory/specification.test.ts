import { ok } from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { assert, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { fakeTickets } from '../../../../scripts/fake-tickets.ts'
import { readDefinitionDir } from '../../src/definition/read.ts'
import { decideGate } from '../../src/engine/answer.ts'
import { createTask } from '../../src/engine/create.ts'
import { moveTask } from '../../src/engine/move.ts'
import { answerQuestion } from '../../src/engine/questions.ts'
import { Blobs } from '../../src/runner/blobs.ts'
import { runnerGone } from '../../src/runs/leases.ts'
import { readContent } from '../../src/store/content.ts'
import { Database } from '../../src/store/database.ts'
import type { PayloadOf } from '../../src/store/event-types.ts'
import { sha256 } from '../../src/store/hash.ts'
import { removePayload } from '../../src/store/removal.ts'
import { withTask } from '../../src/store/with-task.ts'
import {
  approve,
  eventsOf,
  newTask,
  queuedRun,
  readOpenGate,
  reject,
} from '../helpers/engine.ts'
import { runWithFakes, untilTask } from '../helpers/execution.ts'
import {
  call,
  claim,
  report,
  submit,
  verifyStopped,
} from '../helpers/runner.ts'
import { applyFiles } from '../helpers/snapshots.ts'
import { alice, withStore } from '../helpers/store.ts'

const root = resolve(import.meta.dirname, '../../../..')
const feature = Effect.gen(function* () {
  const files = yield* readDefinitionDir(resolve(root, '.nigel'), { root })
  const { project } = yield* applyFiles(files)
  const { id } = yield* createTask(newTask(project, { start: 'grill' }))
  return id
})
const decisions = {
  base: 'abcdef0123456789abcdef0123456789abcdef01',
  interview: JSON.stringify({
    reserved: ['path'],
    decisions: { path: '/health', status: '200' },
  }),
}

it.effect(
  'a fresh interview recovers discoveries and answers from both rounds',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* feature
        const run = yield* queuedRun(task)
        const { sessions } = yield* runWithFakes(
          (_, prompt) => {
            if (prompt.includes('# Stage: spec')) return [{ type: 'hang' }]
            if (prompt.includes('Use 200.'))
              return [
                {
                  type: 'call',
                  name: 'submit_result',
                  args: { result: decisions },
                },
              ]
            const second = prompt.includes('Use /health.')
            return [
              {
                type: 'call',
                name: 'post_update',
                args: { text: second ? 'No conflicts.' : 'Found the router.' },
              },
              {
                type: 'call',
                name: 'ask',
                args: {
                  questions: [
                    { text: second ? 'Which status?' : 'Which path?' },
                  ],
                },
              },
            ]
          },
          {
            provider: (fake) => ({ ...fake, name: 'local' }),
            warmPeriod: 1000,
          },
        )
        for (const [index, text] of ['Use /health.', 'Use 200.'].entries()) {
          yield* untilTask(
            task,
            (t) =>
              t.runs[run]?.state === 'paused' &&
              t.runs[run]?.attempt === index + 1,
          )
          yield* answerQuestion({
            task,
            writer: 'person',
            actor: alice,
            question: index + 1,
            text,
          })
        }
        yield* untilTask(task, (t) => t.runs[run]?.state === 'succeeded')
        for (const text of [
          'Found the router.',
          'Which path?',
          'Use /health.',
          'No conflicts.',
          'Which status?',
          'Use 200.',
        ]) {
          assert.include(sessions[2]?.messages[0], text)
        }
        assert.deepStrictEqual(
          (yield* eventsOf(task))
            .map((e) => e.type)
            .filter(
              (type) => type === 'update.posted' || type === 'question.asked',
            ),
          [
            'update.posted',
            'question.asked',
            'update.posted',
            'question.asked',
          ],
        )
      }),
    ),
)

const next = Effect.fnUntraced(function* (stage: string) {
  const attempt = yield* claim({ providers: ['local'] })
  assert.isDefined(attempt)
  assert.strictEqual(attempt.stage, stage)
  return attempt
})

it.effect(
  'an oversized interview or document can be corrected before the draft check',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        yield* feature
        const grill = yield* next('grill')
        const limit = '🟢'.repeat(8192)
        assert.deepInclude(
          yield* submit(grill, { ...decisions, interview: `${limit}x` }),
          {
            ok: false,
            fault: 'result_invalid',
          },
        )
        assert.isTrue(
          (yield* submit(grill, { ...decisions, interview: limit })).ok,
        )
        yield* report(grill, { state: 'succeeded' })
        const author = yield* next('spec')
        assert.deepInclude(yield* submit(author, { document: `${limit}x` }), {
          ok: false,
          fault: 'result_invalid',
        })
        assert.isTrue((yield* submit(author, { document: limit })).ok)
        yield* report(author, { state: 'succeeded' })
        const check = yield* next('check_spec')
        for (const name of ['INTERVIEW', 'SPEC']) {
          assert.strictEqual(
            check.spec.variables.find((v) => v.name === name)?.value,
            limit,
          )
        }
      }),
    ),
)

it.effect(
  'settled decisions go straight to a draft and only the reviewed document can be approved',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* feature
        const grill = yield* next('grill')
        ok(grill.spec.kind === 'agent')
        assert.sameMembers(
          grill.spec.skills.map((s) => s.name),
          ['grill-with-docs', 'grilling', 'domain-modeling'],
        )
        assert.isTrue((yield* submit(grill, decisions)).ok)
        yield* report(grill, { state: 'succeeded' })
        const dir = mkdtempSync(join(tmpdir(), 'draft-'))
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
        )
        const gate = 'spec_approval'
        const round = Effect.fnUntraced(function* (document: string) {
          const author = yield* next('spec')
          ok(author.spec.kind === 'agent')
          assert.deepStrictEqual(
            author.spec.skills.map((s) => s.name),
            ['to-spec'],
          )
          assert.isTrue((yield* submit(author, { document })).ok)
          yield* report(author, { state: 'succeeded' })
          const artifact = (yield* eventsOf(task)).findLast(
            (e) => e.type === 'artifact.added',
          )?.payload as PayloadOf<'artifact.added'>
          ok('document' in artifact)
          assert.strictEqual(
            yield* readContent(yield* Database, task, artifact.document.digest),
            document,
          )
          const check = yield* next('check_spec')
          ok(check.spec.kind === 'action')
          const result = join(dir, `result-${check.run}`)
          execFileSync('sh', ['-ec', check.spec.command], {
            cwd: root,
            env: {
              PATH: process.env.PATH,
              NIGEL_RESULT_FILE: result,
              ...Object.fromEntries(
                check.spec.variables.map((v) => [v.name, v.value]),
              ),
            },
          })
          const file = JSON.parse(readFileSync(result, 'utf8'))
          assert.deepStrictEqual(file, {
            structural: 'pass',
            semanticReview: 'required',
            findings: [],
          })
          yield* report(check, {
            state: 'succeeded',
            result: { ok: true, exit_code: 0, file },
          })
          const review = yield* next('spec_review')
          ok(review.spec.kind === 'agent')
          assert.notStrictEqual(review.spec.agent, author.spec.agent)
          const context = yield* call(review, 'get_task', {})
          ok('task' in context)
          assert.deepInclude(context.task.results, {
            grill: { value: decisions, trust: 'agent' },
            spec: { value: { document }, trust: 'agent' },
          })
          assert.isEmpty(review.spec.secrets)
          assert.deepStrictEqual(review.spec.permissions, [
            { kind: 'read', match: '*', decision: 'allow' },
            { kind: 'search', match: '*', decision: 'allow' },
            { kind: 'think', match: '*', decision: 'allow' },
            { kind: '*', match: '*', decision: 'deny' },
          ])
          assert.isTrue((yield* submit(review, { findings: [] })).ok)
          yield* report(review, { state: 'succeeded' })
          const open = yield* readOpenGate(task, gate)
          assert.strictEqual(open.subject, document)
          return open
        })
        const draft = `## Problem Statement
No health probe
## Solution
GET /health
## User Stories
1. As an operator I can check availability.
## Implementation Decisions
Return 200
## Testing Decisions
Probe the route
## Out of Scope
Database status
## Further Notes
No authentication`
        const first = yield* round(draft)
        yield* reject(task, gate, 'Specify response body.')
        const current = yield* round(`${draft}\nEmpty response body`)
        assert.deepInclude(
          yield* decideGate({
            task,
            gate,
            decision: 'approved',
            digest: first.digest,
            writer: 'person',
            actor: alice,
            board: 'api',
            shown: 'client',
          }),
          { refused: 'digest_mismatch' },
        )
        assert.deepStrictEqual(yield* readOpenGate(task, gate), current)
        yield* approve(task, gate)
        const tickets = yield* next('tickets')
        ok(tickets.spec.kind === 'agent')
        assert.deepStrictEqual(
          tickets.spec.skills.map((s) => s.name),
          ['to-tickets'],
        )
        assert.isEmpty(tickets.spec.secrets)
        const context = yield* call(tickets, 'get_task', {})
        ok('task' in context)
        assert.deepInclude(context.task.results, {
          spec: { value: { document: current.subject }, trust: 'agent' },
        })
      }).pipe(Effect.scoped),
    ),
)

const ticketing = Effect.fnUntraced(function* (base = decisions.base) {
  const task = yield* feature
  for (const [stage, value] of [
    ['grill', { ...decisions, base }],
    ['spec', { document: 'Return 200.' }],
  ] as const) {
    const run = yield* next(stage)
    assert.isTrue((yield* submit(run, value)).ok)
    yield* report(run, { state: 'succeeded' })
  }
  yield* report(yield* next('check_spec'), {
    state: 'succeeded',
    result: {
      ok: true,
      exit_code: 0,
      file: { structural: 'pass', semanticReview: 'required', findings: [] },
    },
  })
  const review = yield* next('spec_review')
  assert.isTrue((yield* submit(review, { findings: [] })).ok)
  yield* report(review, { state: 'succeeded' })
  yield* approve(task, 'spec_approval')
  return task
})

it.effect('the ticketer can edit only the exact workspace breakdown', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* ticketing()
      const run = yield* queuedRun(task)
      yield* runWithFakes(
        (_, __, session) => {
          assert.isDefined(session.env.NIGEL_FILES)
          const workspace = dirname(session.env.NIGEL_FILES)
          const output = `${workspace}/breakdown.json`
          return [
            ...[
              'breakdown.json',
              output,
              '/other/workspace/breakdown.json',
              `${workspace}/nested/breakdown.json`,
              `${workspace}/../breakdown.json`,
              `${workspace}/nested/../breakdown.json`,
              `${workspace}/breakdown.json.bak`,
              `${workspace}/other.json`,
            ].map((subject) => ({
              type: 'permission' as const,
              id: subject,
              kind: 'edit' as const,
              title: 'Write breakdown.json',
              subject,
              allow:
                subject === output
                  ? [
                      {
                        type: 'write' as const,
                        path: 'breakdown.json',
                        text: '{}',
                      },
                    ]
                  : [],
              deny: [],
            })),
            { type: 'call', name: 'submit_result', args: { result: {} } },
          ]
        },
        { provider: (fake) => ({ ...fake, name: 'local' }) },
      )
      yield* untilTask(task, (t) => t.runs[run]?.state === 'succeeded')
      assert.deepStrictEqual(
        (yield* eventsOf(task))
          .filter((e) => e.type === 'permission.decided')
          .map((e) => (e.payload as PayloadOf<'permission.decided'>).decision),
        ['allow', 'allow', 'deny', 'deny', 'deny', 'deny', 'deny', 'deny'],
      )
    }),
  ),
)

const probe = {
  id: 'probe',
  title: 'Add probe',
  kind: 'implementation',
  blockedBy: [],
}
const split = Effect.fnUntraced(function* (
  criterion: string,
  blockedBy: string[] = [],
) {
  const tickets = yield* next('tickets')
  const body = `## What to build\nAdd GET /health.\n## Acceptance criteria\n- [ ] ${criterion}`
  const text = JSON.stringify({
    version: 1,
    parent: { blockedBy: [] },
    existing: [],
    tickets: [
      { ...probe, blockedBy, body, pullRequests: 1 },
      ...(blockedBy.includes('route')
        ? [{ ...probe, id: 'route', title: 'Add route', body, pullRequests: 1 }]
        : []),
    ],
  })
  const input = {
    path: 'breakdown.json',
    digest: sha256(text),
    size: Buffer.byteLength(text),
  }
  assert.isTrue((yield* submit(tickets, {})).ok)
  yield* report(tickets, { state: 'succeeded', files: [input] })
  const check = yield* next('check_tickets')
  ok(check.spec.kind === 'action')
  assert.deepStrictEqual(check.spec.files, [input])
  const dir = mkdtempSync(join(tmpdir(), 'split-'))
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
  )
  writeFileSync(join(dir, input.path), text)
  const result = join(dir, 'result')
  const { status } = spawnSync('sh', ['-ec', check.spec.command], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      NIGEL_FILES: dir,
      NIGEL_RESULT_FILE: result,
    },
  })
  ok(status !== null)
  const file = JSON.parse(readFileSync(result, 'utf8'))
  yield* report(check, {
    state: 'succeeded',
    result: { ok: status === 0, exit_code: status, file },
  })
  return {
    text,
    input,
    cursor: check.spec.catalogue.find((entry) => entry.path === input.path)
      ?.cursor,
    file,
    status,
  }
})

it.effect('a cyclic breakdown stops before ticket approval', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* ticketing()
      const { file, status } = yield* split('Return 200.', ['probe'])
      assert.equal(status, 1)
      assert.match(file.findings.join(' '), /cycle.*probe/)
      assert.deepStrictEqual((yield* eventsOf(task)).at(-1), {
        type: 'task.needs_decision',
        payload: { stage: 'check_tickets', reason: 'stopped' },
      })
    }).pipe(Effect.scoped),
  ),
)

it.effect(
  'identical summaries cannot transfer approval to a revised body or a later replacement',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* ticketing()
        const gate = 'tickets_approval'
        yield* split('Return 200.')
        const first = yield* readOpenGate(task, gate)
        yield* reject(task, gate, 'Specify the body.')
        const { input, cursor, status, file } = yield* split(
          'Return 200 without a body.',
        )
        assert.equal(status, 0)
        assert.deepStrictEqual(file.summary, {
          parentBlockers: [],
          tickets: [probe],
        })
        assert.isDefined(cursor)
        const current = yield* readOpenGate(task, gate)
        assert.deepStrictEqual(current.subject, {
          result: { ...file, ok: true, exit_code: 0 },
          files: [{ ...input, cursor, stage: 'tickets', trust: 'agent' }],
        })
        assert.deepInclude(
          yield* decideGate({
            task,
            gate,
            decision: 'approved',
            digest: first.digest,
            writer: 'person',
            actor: alice,
            board: 'api',
            shown: 'client',
          }),
          { refused: 'digest_mismatch' },
        )
        assert.deepStrictEqual(yield* readOpenGate(task, gate), current)
        yield* approve(task, gate)
        yield* withTask(task, ({ append }) =>
          append({
            type: 'artifact.added',
            actor: alice,
            payload: {
              stage: 'tickets',
              path: input.path,
              digest: sha256('new'),
              size: 3,
              replaces: cursor,
            },
          }),
        )
        const stop = yield* next('publish')
        assert.deepStrictEqual(stop.spec.files, [input])
        yield* report(stop, {
          state: 'succeeded',
          result: { ok: true, exit_code: 0, file: { status: 'published' } },
        })
        assert.deepStrictEqual((yield* eventsOf(task)).at(-1), {
          type: 'task.needs_decision',
          payload: { stage: 'publish', reason: 'stopped' },
        })
      }).pipe(Effect.scoped),
    ),
)

it.effect(
  'a withdrawn breakdown needs fresh approval before another claim',
  () =>
    withStore(() =>
      Effect.gen(function* () {
        const task = yield* ticketing()
        const { cursor } = yield* split('Return 200.')
        assert.isDefined(cursor)
        yield* approve(task, 'tickets_approval')
        yield* removePayload(task, cursor, 'Withdraw the split.', alice)
        assert.isUndefined(yield* claim({ providers: ['local'] }))
        yield* moveTask({
          task,
          stage: 'tickets',
          actor: alice,
          writer: 'person',
        })
        const revised = yield* split('Return 204.')
        assert.isUndefined(yield* claim({ providers: ['local'] }))
        yield* approve(task, 'tickets_approval')
        const publication = yield* next('publish')
        assert.deepStrictEqual(publication.spec.files, [revised.input])
        assert.equal(
          publication.spec.variables.find((v) => v.name === 'APPROVAL')?.value,
          '2',
        )
      }).pipe(Effect.scoped),
    ),
)

it.effect('a move cannot use an earlier publication for a new approval', () =>
  withStore(() =>
    Effect.gen(function* () {
      const task = yield* ticketing()
      const move = (stage: string) =>
        moveTask({ task, stage, actor: alice, writer: 'person' })
      yield* split('Return 200.')
      yield* approve(task, 'tickets_approval')
      yield* report(yield* next('publish'), {
        state: 'succeeded',
        result: {
          ok: true,
          exit_code: 0,
          file: {
            status: 'published',
            approval: 1,
            repository: 'acme/api',
            parent: 10,
            tickets: { probe: 11 },
          },
        },
      })
      yield* move('tickets')
      yield* split('Return 204.')
      yield* approve(task, 'tickets_approval')
      yield* move('documents')
      assert.isUndefined(yield* claim({ providers: ['local'] }))
      assert.deepStrictEqual((yield* eventsOf(task)).at(-1)?.payload, {
        stage: 'documents',
        reason: 'file_fault',
        files: [{ fault: 'missing', paths: ['approved_by: tickets_approval'] }],
      })
    }).pipe(Effect.scoped),
  ),
)

it.effect.each([
  'removed before publication',
  'removed after claim',
  'removed before recovery',
  'mixed',
  'README.md',
  'GLOSSARY.md',
  'docs/adr/0001-probe.md',
])('publish only the approved split against fake GitHub: %s', (change) =>
  withStore(() =>
    Effect.gen(function* () {
      const cwd = mkdtempSync(join(tmpdir(), 'feature-'))
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(cwd, { recursive: true, force: true })),
      )
      const git = (...args: string[]) =>
        execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
      git('init', '-q', '-b', 'main')
      git('config', 'user.name', 'alice')
      git('config', 'user.email', 'alice@example.org')
      git('commit', '--allow-empty', '-qm', 'Base')
      const base = git('rev-parse', 'HEAD')
      const task = yield* ticketing(base)
      mkdirSync(join(cwd, 'docs/adr'), { recursive: true })
      writeFileSync(join(cwd, change), 'Health probe')
      git('add', change)
      if (change === 'mixed') {
        writeFileSync(join(cwd, 'GLOSSARY.md'), 'Probe')
        git('add', 'GLOSSARY.md')
      }
      git('commit', '-qm', 'Explain the probe')
      const head = git('rev-parse', 'HEAD')
      git('branch', `task/${task}`)
      git('checkout', '-q', '--detach', base)
      const github = fakeTickets(cwd)
      const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'))
      const path = join(cwd, `${task}.json`)
      const handoff = {
        base,
        head,
        repository: 'acme/api',
        parent: 10,
        ticket: 12,
        changesDesign: true,
        body: `## Summary
Closes #12. Part of #10.
## Evidence
Before: Missing term.
After: Defined probe.
## Design
Define probe.
## Merge Danger
Door: two-way
Blast Radius: documents`,
      }
      const destination = { handoff, head, number: 13, pulls: [] }
      writeFileSync(path, JSON.stringify(destination))
      const { text, cursor } = yield* split('Return 200. ✓', ['route'])
      assert.isDefined(cursor)
      const blobs = yield* Blobs
      const replacement = text.replace('200', '404')
      for (const content of [text, replacement])
        yield* blobs.put(task, Stream.succeed(Buffer.from(content)))
      yield* approve(task, 'tickets_approval')
      yield* withTask(task, ({ append }) =>
        append({
          type: 'artifact.added',
          actor: alice,
          payload: {
            stage: 'tickets',
            path: 'breakdown.json',
            digest: sha256(replacement),
            size: Buffer.byteLength(replacement),
            replaces: cursor,
          },
        }),
      )
      const delivered: string[] = []
      const run = yield* queuedRun(task)
      if (change === 'removed before publication')
        yield* removePayload(task, cursor, 'Withdraw the split.', alice)
      const inFlight = change === 'removed after claim'
      let workspace = ''
      const { sandboxes, sessions } = yield* runWithFakes([], {
        blobs,
        provider: (fake) => ({ ...fake, name: 'local' }),
        answer: (command, { env }) => {
          if (command.startsWith('git clone ')) {
            workspace = mkdtempSync(join(cwd, 'workspace-'))
            execFileSync('git', [
              'clone',
              '-q',
              '--single-branch',
              '--branch',
              'main',
              cwd,
              workspace,
            ])
            if (inFlight) return { takes: 1000 }
          }
          if (command.includes('case "$NIGEL_STAGE"')) {
            execFileSync('sh', ['-ec', command], {
              cwd: workspace,
              env: { ...env, PATH: process.env.PATH },
              stdio: 'pipe',
            })
          }
          if (!command.startsWith('node scripts/')) return {}
          const bytes = sandboxes
            .at(-1)
            ?.files.get(`${env.NIGEL_FILES}/breakdown.json`)
          ok(bytes)
          delivered.push(new TextDecoder().decode(bytes))
          writeFileSync(join(workspace, 'breakdown.json'), bytes)
          const result = join(workspace, 'result')
          const action = command
            .replace('scripts/', `${root}/scripts/`)
            .replace('/etc/nigel/requests', cwd)
          const run = spawnSync('sh', ['-ec', action], {
            cwd: workspace,
            env: {
              ...env,
              PATH: process.env.PATH,
              NIGEL_FILES: workspace,
              NIGEL_RESULT_FILE: result,
              LOSE:
                !inFlight && delivered.length === 1 ? 'create Add route' : '',
            },
          })
          ok(run.status !== null)
          return {
            takes: delivered.length === 1 ? 5000 : 0,
            end: { kind: 'exited', code: run.status },
            result: read(result),
          }
        },
      })
      const stopped = untilTask(
        task,
        (t) => t.state === 'needs_decision' || t.state === 'finished',
      )
      if (change === 'removed before publication') {
        assert.equal((yield* stopped).state, 'needs_decision')
        assert.deepInclude((yield* eventsOf(task)).at(-1)?.payload, {
          stage: 'publish',
          reason: 'file_fault',
        })
        assert.isEmpty(delivered)
        assert.isEmpty(read(github).calls)
        return
      }
      if (inFlight) {
        yield* untilTask(task, () => workspace !== '', 'hold')
        assert.isEmpty(read(github).calls)
        yield* removePayload(task, cursor, 'Withdraw the split.', alice)
        assert.equal((yield* stopped).state, 'needs_decision')
        assert.deepInclude((yield* eventsOf(task)).at(-1)?.payload, {
          stage: 'documents',
          reason: 'file_fault',
        })
        assert.deepStrictEqual(delivered, [text])
        assert.deepStrictEqual(read(github).calls, [
          'read',
          'create Add route',
          'create Add probe',
          'parent i11 i10',
          'parent i12 i10',
          'block i12 i11',
        ])
        assert.isEmpty(read(path).pulls)
        return
      }
      yield* untilTask(task, () => delivered.length === 1)
      assert.deepStrictEqual(delivered, [text])
      assert.deepStrictEqual(read(github).calls, ['read', 'create Add route'])
      if (change === 'removed before recovery')
        yield* removePayload(task, cursor, 'Withdraw the split.', alice)
      yield* runnerGone('runner-1')
      yield* verifyStopped({ run, attempt: 1 })
      const recovered = yield* stopped
      if (change === 'removed before recovery') {
        assert.equal(recovered.state, 'needs_decision')
        assert.deepInclude((yield* eventsOf(task)).at(-1)?.payload, {
          stage: 'publish',
          reason: 'file_fault',
        })
        assert.deepStrictEqual(delivered, [text])
        assert.deepStrictEqual(read(github).calls, ['read', 'create Add route'])
        return
      }
      if (change === 'mixed') {
        assert.equal(recovered.state, 'needs_decision')
        assert.deepInclude((yield* eventsOf(task)).at(-1)?.payload, {
          stage: 'documents',
          reason: 'stopped',
        })
      } else assert.equal(recovered.state, 'finished')
      assert.deepStrictEqual(delivered, [text, text, text])
      assert.isEmpty(sessions)
      const { issues, calls } = read(github)
      assert.deepStrictEqual(calls, [
        'read',
        'create Add route',
        'read',
        'create Add probe',
        'parent i11 i10',
        'parent i12 i10',
        'block i12 i11',
      ])
      assert.include(issues[3].body, 'Return 200. ✓')
      assert.deepStrictEqual(issues[3].blockedBy.nodes, [{ id: 'i11' }])
      const { pulls } = read(path)
      if (change === 'README.md' || change === 'mixed') assert.isEmpty(pulls)
      else {
        assert.lengthOf(pulls, 1)
        assert.deepInclude(pulls[0], {
          branch: `task/${task}`,
          head,
          number: 13,
          state: 'open',
        })
      }
    }).pipe(Effect.scoped),
  ),
)
