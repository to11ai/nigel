import { parentPort, workerData } from 'node:worker_threads'
import { serveAttestations } from '../attestation-service.ts'

let current: unknown
parentPort?.on('message', (value) => {
  current = value
  parentPort?.postMessage('ready')
})
serveAttestations(workerData.publishPort, workerData.lookupPort, () => {
  if (current === 'throw') throw new Error('source offline')
  return current
})
