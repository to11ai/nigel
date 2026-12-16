import { assert, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ContentCheck } from '../../src/api/content.ts'

const local = {
  token: 'synthetic-bearer',
  stored: new Map([['A', 'sample /value']]),
  declared: ['A', 'B'],
  environment: {
    A: 'shadowed-value',
    B: 'fallback-value',
    C: 'unrelated-value',
  },
}

it.effect(
  'uses one fresh local snapshot for all the content of a request',
  () =>
    Effect.gen(function* () {
      let reads = 0
      const { check } = ContentCheck.local(
        Effect.sync(() => {
          reads++
          return reads === 1
            ? local
            : { ...local, stored: new Map([['A', 'rotated-value']]) }
        }),
      )
      const request = check({
        title: 'synthetic-bearer and sample%20%2fvalue',
        body: 'shadowed-value unrelated-value rotated-value',
        payload: [{ nested: 'fallback-value sample /value' }, null, 2, true],
      })
      assert.deepEqual(yield* request, {
        content: {
          title: '*** and ***',
          body: 'shadowed-value unrelated-value rotated-value',
          payload: [{ nested: '*** ***' }, null, 2, true],
        },
        masking: { replacements: 4 },
      })
      assert.equal(
        (yield* request).content.body,
        'shadowed-value unrelated-value ***',
      )
      assert.equal(reads, 2)
    }),
)

it.effect(
  'refuses unavailable masking without blocking a read or an action without a comment',
  () =>
    Effect.gen(function* () {
      const { check } = ContentCheck.local(Effect.fail('synthetic-bearer'))
      const error = yield* Effect.flip(check({ comment: 'hello' }))
      assert.equal(error.status, 503)
      assert.equal(error.code, 'masking_unavailable')
      assert.notInclude(JSON.stringify(error), local.token)
      assert.deepEqual(yield* check({}), { content: {} })
      assert.deepEqual(yield* check({ comment: undefined }), {
        content: { comment: undefined },
      })
    }),
)

it.effect(
  'refuses unsafe names, labels and definition files without exposing caller text',
  () =>
    Effect.gen(function* () {
      const { check } = ContentCheck.local(Effect.succeed(local))
      for (const input of [
        { labels: ['safe', local.token] },
        { files: { [`tests/${local.token}`]: 'ok' } },
        { files: { 'private.yaml': `key: ${local.token}` } },
        { payload: { private: [{ [local.token]: 1 }] } },
      ]) {
        const error = yield* Effect.flip(check(input))
        assert.equal(error.status, 422)
        assert.equal(error.code, 'secret_in_input')
        assert.notInclude(error.message, 'nigel secret set')
        assert.equal(error.field, Object.keys(input)[0])
        assert.notInclude(JSON.stringify(error), local.token)
        assert.notInclude(JSON.stringify(error), 'private')
      }
    }),
)

it.effect('rejects zeros and repaired collisions before reading secrets', () =>
  Effect.gen(function* () {
    const { check } = ContentCheck.local(Effect.die('unexpected read'))
    for (const input of [
      { text: 'synthetic-bearer\0' },
      { payload: { 'bad\0key': 1 } },
      { files: { '\ud800': 'one', '�': 'two' } },
      { payload: [{ '\ud801': 1, '\ud800': 2 }] },
    ]) {
      const error = yield* Effect.flip(check(input))
      assert.equal(error.code, 'invalid_input')
      assert.equal(error.status, 422)
    }
  }),
)

it.effect(
  'only an explicit override keeps suspected tokens and never bypasses known secrets',
  () =>
    Effect.gen(function* () {
      const { check } = ContentCheck.local(Effect.succeed(local))
      const suspect = `sk-${'example'.repeat(5)}`
      const input = { payload: [{ private: suspect }], note: local.token }
      const error = yield* Effect.flip(check(input))
      assert.equal(error.code, 'possible_secret')
      assert.equal(error.field, 'payload')
      assert.notInclude(JSON.stringify(error), suspect)
      assert.notInclude(JSON.stringify(error), 'private')
      assert.deepEqual(yield* check(input, true), {
        content: { payload: input.payload, note: '***' },
        masking: { replacements: 1 },
      })
      const refused = yield* Effect.flip(
        check({ files: { 'project.yaml': local.token } }, true),
      )
      assert.equal(refused.code, 'secret_in_input')
      assert.deepEqual(yield* check({ text: 'fine\ud800' }), {
        content: { text: 'fine�' },
      })
    }),
)

it.effect('flags common token shapes without echoing the pasted text', () =>
  Effect.gen(function* () {
    const { check } = ContentCheck.local(Effect.succeed(local))
    const suffix = 'example'.repeat(5)
    for (const suspect of [
      ...[
        'sk_live_',
        'sk_test_',
        'rk_live_',
        'AIza',
        'glpat-',
        'npm_',
        'xapp-',
        'xoxe-',
      ].map((prefix) => prefix + suffix),
      ...['AKIA', 'ASIA'].map((prefix) => prefix + 'EXAMPLE0'.repeat(2)),
      `eyJ${suffix}.eyJ${suffix}.${suffix}`,
      '-----BEGIN ENCRYPTED PRIVATE KEY-----',
      '-----BEGIN DSA PRIVATE KEY-----',
    ]) {
      const error = yield* Effect.flip(check({ comment: `sample: ${suspect}` }))
      assert.equal(error.code, 'possible_secret')
      assert.equal(error.field, 'comment')
      assert.notInclude(error.message, 'nigel secret set')
      assert.notInclude(JSON.stringify(error), suspect)
    }
    const text = `sk_test_${'a'.repeat(19)} eyJ${suffix}.example`
    assert.deepEqual(yield* check({ text }), { content: { text } })
  }),
)

it.effect(
  'checks token boundaries in definition files and counts overlapping spans once',
  () =>
    Effect.gen(function* () {
      const { check } = ContentCheck.local(
        Effect.succeed({
          ...local,
          stored: new Map([
            ['A', 'abcdefgh'],
            ['B', 'efghijkl'],
          ]),
        }),
      )
      const files = { 'task-abcdefghijklmnopqrst.yaml': 'plain text' }
      assert.deepEqual(
        yield* check({
          files: { 'task-qrstuvwxyzqrstuvwxyz.yaml': 'plain text' },
        }),
        {
          content: {
            files: { 'task-qrstuvwxyzqrstuvwxyz.yaml': 'plain text' },
          },
        },
      )
      assert.equal(
        (yield* Effect.flip(check({ files }))).code,
        'secret_in_input',
      )
      assert.deepEqual(yield* check({ comment: '*** abcdefghijkl' }), {
        content: { comment: '*** ***' },
        masking: { replacements: 1 },
      })
    }),
)
