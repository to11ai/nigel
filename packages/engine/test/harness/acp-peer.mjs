import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const send = (/** @type {object} */ frame) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)

writeFileSync('pid', String(process.pid))
if (process.env.CASE === 'noise') process.stdout.write('x'.repeat(1024 * 1024))
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line)
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 2)
    assert.equal(process.env.CLAUDE_CODE_EXECUTABLE, '/checked/claude')
    assert.equal(process.env.CASE, 'hold')
    assert.equal(process.env.PATH, undefined)
    assert.equal(
      process.env.CLAUDE_CONFIG_DIR,
      process.cwd().replace(/workspace$/, 'config'),
    )
    process.stderr.write('x'.repeat(1024 * 1024), () =>
      send({
        id,
        result: {
          protocolVersion: 2,
          info: { name: 'peer', version: '0.117.1' },
          capabilities: { session: { mcp: { http: {} } } },
        },
      }),
    )
  } else {
    assert.equal(method, 'session/new')
    assert.equal(params.cwd, process.cwd())
    send({
      method: 'session/update',
      params: {
        sessionId: 'root',
        update: { sessionUpdate: 'state_update', state: 'idle' },
      },
    })
    setInterval(() => {}, 1000)
  }
}
