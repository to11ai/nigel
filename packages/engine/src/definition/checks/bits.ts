// A set of small whole numbers, one bit each. The graph of the process
// keeps what each stage follows from as such a set of the places of the
// stages in their level. Why bits: a chain of ten thousand stages holds
// fifty million pairs of a stage and one that it follows from, which as
// sets of objects take gigabytes and as bits a few megabytes.

export type Bits = Uint32Array

// An empty set for the numbers from 0 to `size - 1`.
export function noBits(size: number): Bits {
  return new Uint32Array((size + 31) >>> 5)
}

export function addBit(bits: Bits, index: number): void {
  bits[index >>> 5] = (bits[index >>> 5] ?? 0) | (1 << (index & 31))
}

export function hasBit(bits: Bits, index: number): boolean {
  return (((bits[index >>> 5] ?? 0) >>> (index & 31)) & 1) === 1
}

// Adds every number of `from` to `into`, which has the same size.
export function addBits(into: Bits, from: Bits): void {
  for (let word = 0; word < into.length; word++) {
    into[word] = (into[word] ?? 0) | (from[word] ?? 0)
  }
}
