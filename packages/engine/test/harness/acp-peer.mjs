import assert from 'node:assert/strict'
import { linkSync, renameSync, writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const send = (/** @type {object} */ frame) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`)

// Why: a reader between creation and write would probe pid zero.
writeFileSync('pid.tmp', String(process.pid))
renameSync('pid.tmp', 'pid')
for await (const line of createInterface({ input: process.stdin })) {
  const { method, params, id } = JSON.parse(line)
  if (method === 'initialize') {
    assert.equal(params.protocolVersion, 2)
    assert.equal(process.env.CLAUDE_CODE_EXECUTABLE, '/checked/claude')
    assert.equal(process.env.CLAUDE_CODE_DISABLE_ATTACHMENTS, '1')
    assert.equal(process.env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION, 'false')
    assert.equal(process.env.CLAUDE_CODE_DISABLE_TERMINAL_TITLE, '1')
    assert.equal(process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
    assert.equal(process.env.ATTEMPT, 'acp')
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
    linkSync('pid', 'pending')
    setInterval(() => {}, 1000)
  }
}
