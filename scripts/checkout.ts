import { execFileSync } from 'node:child_process'

export function checkout() {
  const env = { ...process.env }
  function git(...args: string[]) {
    return execFileSync('git', args, { encoding: 'utf8', env })
  }
  // Why: a hook can point Git at another checkout while the graph reads this one.
  const local = new Set(git('rev-parse', '--local-env-vars').split(/\r?\n/))
  for (const key of Object.keys(env))
    if (local.has(key.toUpperCase())) delete env[key]
  return { git, env }
}
