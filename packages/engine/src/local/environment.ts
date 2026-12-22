import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { CliIo } from '../cli/run.ts'

export const defaultPath = '/usr/bin:/bin'

export function localData(io: CliIo, override?: string) {
  const path =
    override ??
    io.env?.NIGEL_DATA ??
    io.dataDir?.() ??
    join(homedir(), '.nigel')
  return path.trim() && !path.includes('\0') ? resolve(path) : undefined
}
