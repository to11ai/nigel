// The words that the messages of problems share.

// A key or a value in quotes, as a message names it: `"prompt"`.
export function quoted(word: string | undefined): string {
  return JSON.stringify(word ?? '')
}

// A number as a message writes it: `1,000`.
export function counted(value: number): string {
  return value.toLocaleString('en-US')
}

// Bytes in KB or in MB. A KB is 1024 bytes and a MB 1024 KB, as the limits
// count them.
export function kilobytes(bytes: number): string {
  return `${bytes / 1024} KB`
}

export function megabytes(bytes: number): string {
  return `${bytes / (1024 * 1024)} MB`
}

// Milliseconds in seconds: `1 s`.
export function seconds(milliseconds: number): string {
  return `${milliseconds / 1000} s`
}

// `a`, `a or b`, `a, b or c`, and the same with `and`.
export function listed(
  words: ReadonlyArray<string>,
  conjunction: 'and' | 'or',
): string {
  const last = words.at(-1) ?? ''
  return words.length < 2
    ? last
    : `${words.slice(0, -1).join(', ')} ${conjunction} ${last}`
}

// `Did you mean "prompt"?` when one of the words is near the given one: at
// most two letters apart, and fewer than half of its letters.
export function didYouMean(
  given: string,
  words: ReadonlyArray<string>,
): string | undefined {
  let nearest: string | undefined
  let best = Number.POSITIVE_INFINITY
  for (const word of words) {
    const distance = editDistance(given.toLowerCase(), word.toLowerCase())
    if (distance < best) {
      nearest = word
      best = distance
    }
  }
  if (nearest === undefined || best > 2) return undefined
  if (best * 2 >= Math.max(given.length, nearest.length)) return undefined
  return `Did you mean ${quoted(nearest)}?`
}

// The number of letters to add, remove or change to turn one word into the
// other.
function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      const change = a[i - 1] === b[j - 1] ? 0 : 1
      current[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (current[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + change,
      )
    }
    previous = current
  }
  return previous[b.length] ?? 0
}
