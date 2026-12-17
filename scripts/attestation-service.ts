import { isDeepStrictEqual as same } from 'node:util'
import { MessageChannel, MessagePort } from 'node:worker_threads'
import { recordProblem } from './attestation.ts'
import { deriveAttestation } from './derive-attestation.ts'
import { object } from './review.ts'

type Key = { repository: string; pr: number; entry: number; round: number }

function identity({ repository, pr, entry, round }: Record<string, unknown>) {
  return { repository, pr, entry, round }
}

function validKey(key: unknown): key is Key {
  return (
    object(key) &&
    same(key, identity(key)) &&
    typeof key.repository === 'string' &&
    /^[\w.-]+\/[\w.-]+$/.test(key.repository) &&
    [key.pr, key.entry, key.round].every(
      (n) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0,
    )
  )
}

// The trusted host hands out separate capabilities. A message cannot name its role.
export function serveAttestations(
  publisher: MessagePort,
  reader: MessagePort,
  current: (key: Key) => unknown,
) {
  const records = new Map<
    string,
    Record<string, unknown> | 'conflict' | 'removed'
  >()

  function handle(port: MessagePort, request: Record<string, unknown>) {
    const { action, record, key } = request
    if (action !== 'lookup' && port !== publisher) return 'forbidden'
    if (!validKey(key)) return 'invalid'
    if (action !== 'lookup' && action !== 'publish' && action !== 'reconcile')
      return 'invalid'
    if (
      action !== 'lookup' &&
      (!object(record) || recordProblem(record) || !same(identity(record), key))
    )
      return 'invalid'
    const id = JSON.stringify(identity(key))
    const stored = records.get(id)
    if (typeof stored === 'string') return stored
    if (!stored && action !== 'publish') return 'missing'
    // Why: a source outage cannot undo a conflict already known to the service.
    if (stored && action !== 'lookup' && !same(stored, record)) {
      records.set(id, 'conflict')
      return 'conflict'
    }
    const fresh = current(key)
    if (fresh === 'removed') {
      records.set(id, 'removed')
      return 'removed'
    }
    if (!object(fresh) || recordProblem(fresh) || !same(identity(fresh), key))
      return 'unavailable'
    if (!same(stored ?? record, fresh)) {
      records.set(id, 'conflict')
      return 'conflict'
    }
    if (action === 'lookup') return stored
    if (action === 'reconcile') return 'reconciled'
    if (stored) return 'duplicate'
    records.set(id, structuredClone(fresh))
    return 'published'
  }

  for (const port of [publisher, reader]) {
    port.on('message', (request) => {
      if (!object(request) || !(request.reply instanceof MessagePort)) return
      const reply = request.reply
      try {
        reply.postMessage(handle(port, request))
      } catch {
        reply.postMessage('unavailable')
      } finally {
        reply.close()
      }
    })
  }
}

function send(port: MessagePort, request: object) {
  return new Promise<unknown>((resolve) => {
    const { port1, port2 } = new MessageChannel()
    const timer = setTimeout(() => port1.close(), 5000)
    port1.once('close', () => {
      clearTimeout(timer)
      resolve(undefined)
    })
    port1.once('message', (result) => {
      resolve(result)
      port1.close()
    })
    port.postMessage({ ...request, reply: port2 }, [port2])
  })
}

export async function lookup(port: MessagePort, key: Key) {
  const result = await send(port, { action: 'lookup', key })
  if (result === 'missing' || result === 'conflict' || result === 'removed')
    return result
  return object(result) && !recordProblem(result) && same(identity(result), key)
    ? result
    : 'unavailable'
}

export async function publish(port: MessagePort, input: string) {
  const record = deriveAttestation(input)
  if (!record) return 'incomplete'
  const key = identity(record)
  if (!validKey(key)) return 'incomplete'
  const result = await send(port, { action: 'publish', key, record })
  if (
    result === 'published' ||
    result === 'duplicate' ||
    result === 'forbidden' ||
    result === 'conflict' ||
    result === 'removed'
  )
    return result
  if (result !== undefined) return 'unavailable'
  const found = await send(port, { action: 'reconcile', key, record })
  if (
    found === 'removed' ||
    found === 'conflict' ||
    found === 'reconciled' ||
    found === 'forbidden'
  )
    return found
  return 'unavailable'
}
