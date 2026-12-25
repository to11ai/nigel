import { ifError, ok, strictEqual } from 'node:assert/strict'
import { spawnSync } from 'node:child_process'

type Workspace = { cwd: string; env: NodeJS.ProcessEnv }

export function runCommand(
  bin: string,
  args: string[],
  { cwd, env }: Workspace,
) {
  const child =
    /* external deadline: stop a stalled factory command */ spawnSync(
      bin,
      args,
      {
        cwd,
        env,
        encoding: 'utf8',
        timeout: 4000,
        killSignal: 'SIGKILL',
      },
    )
  ifError(child.error)
  ok(child.status !== null, `${bin} terminated by ${child.signal}`)
  return { status: child.status, stdout: child.stdout, stderr: child.stderr }
}

export function outputOf(bin: string, args: string[], workspace: Workspace) {
  const child = runCommand(bin, args, workspace)
  strictEqual(child.status, 0, child.stderr)
  return child.stdout
}
