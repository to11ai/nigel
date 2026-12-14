import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const send = (/** @type {object} */ frame) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)

writeFileSync('pid', String(process.pid))
const scenario = process.env.CASE
let pending
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id, result } = JSON.parse(line)
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 2)
    assert.equal(process.env.CLAUDE_CODE_EXECUTABLE, '/checked/claude')
    assert.equal(process.env.PATH, undefined)
    assert.equal(
      process.env.CLAUDE_CONFIG_DIR,
      process.cwd().replace(/workspace$/, 'config'),
    )
    if (scenario === 'broken') {
      process.stdout.write('not JSON\n')
      continue
    }
    if (scenario === 'unmatched') {
      send({ id: 'other', result: {} })
      continue
    }
    if (scenario === 'missing-version') {
      send({
        id,
        result: {
          protocolVersion: 2,
          info: { name: 'peer' },
          capabilities: { session: { mcp: { http: {} } } },
        },
      })
      continue
    }
    const http = scenario === 'bad-http' ? true : {}
    process.stderr.write('x'.repeat(1024 * 1024), () =>
      send({
        id,
        result: {
          protocolVersion: scenario === 'v1' ? 1 : 2,
          info: {
            name: 'peer',
            version: scenario === 'wrong-version' ? '1.0.0' : '0.117.1',
          },
          capabilities:
            scenario === 'no-http' ? {} : { session: { mcp: { http } } },
        },
      }),
    )
  } else if (id === 'permission') {
    assert.deepEqual(result, { outcome: { outcome: 'cancelled' } })
    send({ id: pending, result: { sessionId: 'root' } })
  } else {
    assert.equal(method, 'session/new')
    assert.equal(params.cwd, process.cwd())
    if (scenario !== 'hold') {
      assert.deepEqual(params.mcpServers, [
        {
          type: 'http',
          name: 'nigel',
          url: 'http://localhost/mcp',
          headers: [{ name: 'Authorization', value: 'Bearer test' }],
        },
      ])
    }
    if (scenario === 'gone') process.exit(0)
    if (scenario === 'login') {
      send({ id, error: { code: -32000, message: 'refused' } })
      continue
    }
    if (scenario === 'bad-session') {
      send({ id, result: {} })
      continue
    }
    send({
      method: 'session/update',
      params: {
        sessionId: 'root',
        update: { sessionUpdate: 'state_update', state: 'idle' },
      },
    })
    if (scenario === 'hold' || scenario === 'pending') {
      writeFileSync('pending', String(process.pid))
      setInterval(() => {}, 1000)
    } else {
      pending = id
      send({
        id: 'permission',
        method: 'session/request_permission',
        params: {
          sessionId: 'root',
          title: 'Check',
          options: [{ optionId: 'once', name: 'Allow', kind: 'allow_once' }],
        },
      })
    }
  }
}
