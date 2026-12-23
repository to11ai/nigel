import { once } from 'node:events'
import { watch } from 'node:fs'

export async function directorySignal(
  directory: string,
  ready: () => boolean,
  limit: number,
) {
  const signal =
    /* external deadline: child never publishes its file */ AbortSignal.timeout(
      limit,
    )
  const watcher = watch(directory)
  try {
    // Why watch first: publication may precede the wait or race the first read.
    while (!ready()) await once(watcher, 'change', { signal })
  } finally {
    watcher.close()
  }
}
