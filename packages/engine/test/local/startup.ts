import EmbeddedPostgres from 'embedded-postgres'
import { vi } from 'vitest'
import type { PostgresReason } from '../../../../scripts/checkpoint.ts'
import { currentTiming } from '../helpers/timing.ts'

function category(message: string): PostgresReason | undefined {
  if (
    message.includes('could not bind') ||
    message.includes('Address already in use')
  )
    return 'bind'
  if (
    message.includes('invalid permissions') ||
    message.includes('Permission denied')
  )
    return 'permissions'
  if (message.includes('shared memory segment')) return 'shared-memory'
  if (message.includes('No space left on device')) return 'storage'
  if (message.includes('lock file') && message.includes('already exists'))
    return 'lock'
  if (
    message.includes('configuration file "') ||
    message.includes('configuration parameter')
  )
    return 'configuration'
}

// The library rejects without a cause on early close. Classify stderr while
// the child is running, before cleanup can remove the cluster.
function observe(method: 'initialise' | 'start') {
  const original = EmbeddedPostgres.prototype[method]
  return vi
    .spyOn(EmbeddedPostgres.prototype, method)
    .mockImplementation(async function (this: EmbeddedPostgres) {
      const timing = currentTiming.getStore()
      if (!timing || timing.postgres) return original.call(this)
      const options = this['options']
      const log = options.onLog
      let reason: PostgresReason | undefined
      options.onLog = (message) => {
        reason ??= category(message)
        log(message)
      }
      try {
        await original.call(this)
      } catch (error) {
        timing.postgres ??= {
          phase: method === 'start' ? 'start' : 'initdb',
          reason: reason ?? (error === undefined ? 'early-close' : 'unknown'),
        }
        throw error
      } finally {
        options.onLog = log
      }
    })
}

export function observeStartup() {
  const observers = new DisposableStack()
  observers.use(observe('initialise'))
  observers.use(observe('start'))
  return observers
}
