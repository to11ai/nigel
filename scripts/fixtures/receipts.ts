import { existsSync, watch } from 'node:fs'
import { join } from 'node:path'

// The fake processes publish one empty file per milestone and never remove it.
export function receipts(directory: string, names: string[], limit: number) {
  return new Promise<void>((resolve, reject) => {
    const watcher = watch(directory, check)
    const deadline =
      /* external deadline: a peer process may exit without writing */ setTimeout(
        () => finish(new Error(`Missing receipts: ${names.filter(missing)}`)),
        limit,
      )
    function missing(name: string) {
      return !existsSync(join(directory, name))
    }
    function finish(error?: Error) {
      clearTimeout(deadline)
      watcher.close()
      if (error) reject(error)
      else resolve()
    }
    function check() {
      if (!names.some(missing)) finish()
    }
    watcher.once('error', finish)
    // Subscribe before checking for receipts that arrived during startup.
    check()
  })
}
