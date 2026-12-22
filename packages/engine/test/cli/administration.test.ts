import { assert, it } from '@effect/vitest'
import { invoke, local } from './task.ts'

const id = 'tsk_01m904g9m0fparxt416r4hcvva'
const manual = ['result', id, 'plan']
const remove = ['remove-payload', id, 'e7.12345678']

it('shows both result forms and checks owner arguments before connecting', async () => {
  const offline = { env: { NIGEL_URL: 'invalid' } }
  const help = await invoke(['result'], offline)
  assert.equal(help.code, 0)
  assert.include(
    help.stdout.join(''),
    'result <id> <stage> --result <json> --comment <text>',
  )
  assert.include(help.stdout.join(''), 'result show')
  for (const [command, options] of [
    ['move', ['--comment']],
    ['result', ['--result', '--comment']],
    ['remove-payload', ['--reason']],
    ['list', ['--state', '--project']],
  ] as const) {
    const response = await invoke([command, '--help', '--json'], offline)
    assert.equal(response.code, 0)
    const parsed = JSON.parse(response.stdout.join(''))
    for (const name of options)
      assert.deepInclude(
        parsed.options.map((o: { name: string }) => o.name),
        name,
      )
    if (command === 'result' || command === 'remove-payload')
      assert.deepEqual(parsed.requiredOptions, options)
  }
  for (const args of [
    ['--state', 'list'],
    ['move', id],
    ['move', id, 'plan', '--comment', ' '],
    [...manual, '--result', '{}'],
    [...manual, '--comment', 'Checked'],
    [...manual, '--comment', 'Checked', '--result', '{'],
    ['result', 'show', id, 'plan', '--result', '{}', '--comment', 'Checked'],
    remove,
    [...remove, '--reason', ' '],
    [...remove, '--reason', 'one', '--reason', 'two'],
  ]) {
    const failure = await invoke([...args, '--json'], offline)
    assert.equal(failure.code, 2, args.join(' '))
    assert.equal(JSON.parse(failure.stdout.join('')).error.code, 'usage')
  }
})

it('never repeats a write after a lost reply', async () => {
  const requests: string[] = []
  await using server = await local((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.destroy()
  })
  for (const args of [
    ['move', id, 'plan'],
    [...manual, '--comment', 'Checked', '--result', 'null'],
    [...remove, '--reason', 'Private'],
  ]) {
    const result = await invoke([...args, '--json'], {
      env: { NIGEL_URL: server.url, NIGEL_TOKEN: 'local' },
    })
    assert.equal(result.code, 1)
    assert.include(JSON.parse(result.stdout.join('')).error, {
      code: 'outcome_unknown',
      task: id,
    })
  }
  assert.deepEqual(
    requests,
    ['move', 'result', 'remove-payload'].map(
      (action) => `POST /tasks/${id}/${action}`,
    ),
  )
})
