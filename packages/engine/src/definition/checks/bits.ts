// A set of small whole numbers, one bit each. The graph of the process
// keeps what each stage follows from as such a set of the places of the
// stages in their level. Why bits: a chain of a thousand stages, the most
// that a process holds, has half a million pairs of a stage and one that it
// follows from. As bits they take 125 KB, and one step of a check compares
// 32 of them.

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
// The smallest number of the set, or -1 when it is empty.
export function firstBit(bits: Bits): number {
  for (let word = 0; word < bits.length; word++) {
    const value = bits[word] ?? 0
    if (value !== 0) return word * 32 + (31 - Math.clz32(value & -value))
  }
  return -1
}

// Every number of the set, the smallest first.
export function* eachBit(bits: Bits): Generator<number> {
  for (let word = 0; word < bits.length; word++) {
    let value = bits[word] ?? 0
    while (value !== 0) {
      const low = value & -value
      yield word * 32 + (31 - Math.clz32(low))
      value ^= low
    }
  }
}

// The smallest number that both sets hold, or -1 when they share none.
export function firstCommonBit(a: Bits, b: Bits): number {
  const words = Math.min(a.length, b.length)
  for (let word = 0; word < words; word++) {
    const value = (a[word] ?? 0) & (b[word] ?? 0)
    if (value !== 0) return word * 32 + (31 - Math.clz32(value & -value))
  }
  return -1
}

export function sameBits(a: Bits, b: Bits): boolean {
  if (a.length !== b.length) return false
  for (let word = 0; word < a.length; word++) {
    if (a[word] !== b[word]) return false
  }
  return true
}
