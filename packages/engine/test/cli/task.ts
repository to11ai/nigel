import { once } from 'node:events'
import { createServer, type RequestListener } from 'node:http'
import { type CliIo, runCli } from '../../src/cli/run.ts'

export async function invoke(args: string[], settings: Partial<CliIo> = {}) {
  const stdout: string[] = []
  const stderr: string[] = []
  const code = await runCli(['task', ...args], {
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line),
    ...settings,
  })
  return { code, stdout, stderr }
}

export async function local(handler: RequestListener) {
  const server = createServer(handler).listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error('No port')
  return {
    url: `http://127.0.0.1:${address.port}`,
    [Symbol.asyncDispose]: () => server[Symbol.asyncDispose](),
  }
}
