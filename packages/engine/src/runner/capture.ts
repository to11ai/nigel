import { constants, crc32, deflateRawSync } from 'node:zlib'
import { Effect, Stream } from 'effect'
import { defaults } from '../store/defaults.ts'
import { type Masker, textStream } from './step.ts'

const mark = Buffer.from('\n[Remaining transcript left out]\n')
const markedEnd = deflateRawSync(mark)
const header = Buffer.from('1f8b08000000000000ff', 'hex')

// One gzip member. A sync flush ends a non-final deflate block on a byte
// boundary, so a block that would crowd out the last line can be discarded
// without rewinding a compressor or keeping the original text.
export const captureTranscript = Effect.fnUntraced(function* (
  raw: Stream.Stream<Uint8Array>,
  masker: Masker,
  cap: number = defaults.runner.transcriptBytes,
) {
  const safe = textStream(masker)
  const blocks: Buffer[] = [header]
  const trailer = Buffer.alloc(8)
  let remaining = cap - header.length - trailer.length - markedEnd.length
  let checksum = 0
  let size = 0
  function add(text: Buffer, block: Buffer) {
    // A small deflate result can still point at the entire output buffer.
    blocks.push(Buffer.from(block))
    remaining -= block.length
    checksum = crc32(text, checksum)
    size = (size + text.length) >>> 0
  }
  let pending = ''
  let full = false
  const units = 32 * 1024
  function write(text: string, last = false) {
    pending += text
    while (pending.length >= units || (last && pending.length)) {
      const first = (pending.codePointAt(0) ?? 0) > 0xffff ? 2 : 1
      let end = Math.min(units, pending.length)
      while (true) {
        const unit = pending.charCodeAt(end)
        if (unit >= 0xdc00 && unit <= 0xdfff) end--
        const bytes = Buffer.from(pending.slice(0, end))
        const block = deflateRawSync(bytes, {
          finishFlush: constants.Z_SYNC_FLUSH,
        })
        if (block.length <= remaining) {
          add(bytes, block)
          pending = pending.slice(end)
          break
        }
        if (end === first) {
          full = true
          pending = ''
          return
        }
        end = Math.max(first, Math.floor(end / 2))
      }
    }
  }
  // Keep draining after the cap so the adapter never waits for a reader.
  yield* Stream.runForEach(raw, (bytes) =>
    Effect.gen(function* () {
      for (let i = 0; !full && i < bytes.length; i += units) {
        write(safe.read(bytes.subarray(i, i + units)))
        if (i + units < bytes.length) yield* Effect.yieldNow
      }
    }),
  )
  if (!full) write(safe.end(), true)
  if (full) add(mark, markedEnd)
  else blocks.push(deflateRawSync(''))
  trailer.writeUInt32LE(checksum)
  trailer.writeUInt32LE(size, 4)
  blocks.push(trailer)
  return Stream.fromIterable(blocks)
})
