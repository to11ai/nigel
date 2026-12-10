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

// Whether a text holds a zero character, which the database refuses.
export function holdsZero(text: string): boolean {
  return text.includes('\u0000')
}

// What a message says of a text that is refused for its zero character.
export const zeroRefused = 'holds a zero character, which nigel cannot store'

// What holds the zero character of a JSON value, as a message names it.
export function zeroHolder(found: { readonly name: boolean }): string {
  return found.name ? 'a name of the map' : 'the text'
}

// What a text holds that nigel cannot store, or nothing: a zero character,
// which the database refuses, or half of a character pair, which the
// canonical form of an event refuses.
export function unstorable(
  text: string,
): 'a zero character' | 'half of a character pair' | undefined {
  if (holdsZero(text)) return 'a zero character'
  return text.isWellFormed() ? undefined : 'half of a character pair'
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
// most two letters apart, and fewer than half of its letters. The nearest
// one is named, and of those the first.
export function didYouMean(
  given: string,
  words: ReadonlyArray<string>,
): string | undefined {
  return nearWords(words)(given)
}

// `didYouMean` for many given words with the same words, which it sorts
// once. Why: a file can hold thousands of unknown names and thousands of
// names of stages, and comparing every pair takes minutes. The words are
// walked as a tree of their beginnings: a beginning more than two letters
// away from every beginning of the given word is left with all the words
// that start with it.
export function nearWords(
  words: ReadonlyArray<string>,
): (given: string) => string | undefined {
  // Each word in lower case once, with the first place that it has.
  const places = new Map<string, number>()
  for (const [index, word] of words.entries()) {
    const lower = word.toLowerCase()
    if (!places.has(lower)) places.set(lower, index)
  }
  const sorted = [...places.keys()].sort()
  // The rows of the table, one for each letter of a word, kept for the
  // next given word. A row holds only the cells near its diagonal (see
  // `band`). Why: a row as long as the given word for each letter of a
  // long name takes gigabytes.
  const rows: Array<Int32Array> = []
  return (given) => {
    const lower = given.toLowerCase()
    const row = (depth: number) => {
      let at = rows[depth]
      if (at === undefined) {
        at = new Int32Array(band)
        rows[depth] = at
      }
      return at
    }
    const top = row(0)
    for (let column = 0; column <= Math.min(near, lower.length); column++) {
      top[column + near] = Math.min(column, far)
    }
    let nearest = -1
    let best = near
    // The word walked last, and how many of its letters the rows hold.
    let previous = ''
    let held = 0
    for (let index = 0; index < sorted.length; ) {
      const word = sorted[index] as string
      let depth = Math.min(held, common(previous, word))
      let least = 0
      while (depth < word.length && least <= best) {
        least = step(row(depth), row(depth + 1), depth, word, lower)
        depth++
      }
      previous = word
      held = depth
      if (least > best) {
        index = pastBeginning(sorted, index, word.slice(0, depth))
        continue
      }
      const distance =
        Math.abs(word.length - lower.length) > near
          ? far
          : (row(word.length)[lower.length - word.length + near] ?? far)
      const place = places.get(word) ?? index
      if (
        distance < best ||
        (distance === best && (nearest === -1 || place < nearest))
      ) {
        nearest = place
        best = distance
      }
      index++
    }
    const word = words[nearest]
    if (word === undefined) return undefined
    if (best * 2 >= Math.max(given.length, word.length)) return undefined
    return `Did you mean ${quoted(word)}?`
  }
}

// How many letters apart a word may be to be named, and the count that
// stands for anything further.
const near = 2
const far = near + 1
// The cells of a row of the table that can be `near` or less: the columns
// at most `near` from its diagonal. The cell of `column` in the row for
// `line` letters stands at `column - line + near`.
const band = 2 * near + 1

// The row of the table for the first `depth + 1` letters of `word` from
// the row for its first `depth` letters: the number of letters to add,
// remove or change to turn them into each beginning of `given`, or `far`
// for more than `near`. Only the cells at most `near` from the diagonal
// can be `near` or less, and only they are counted. It gives the least
// number of the row, which no longer beginning of the word goes below.
function step(
  above: Int32Array,
  into: Int32Array,
  depth: number,
  word: string,
  given: string,
): number {
  const letter = word[depth]
  const line = depth + 1
  const cell = (row: Int32Array, at: number, column: number) =>
    Math.abs(at - column) > near ? far : (row[column - at + near] ?? far)
  let least = far
  const from = Math.max(0, line - near)
  const to = Math.min(given.length, line + near)
  for (let column = from; column <= to; column++) {
    const value =
      column === 0
        ? Math.min(line, far)
        : Math.min(
            cell(above, depth, column) + 1,
            cell(into, line, column - 1) + 1,
            cell(above, depth, column - 1) +
              (given[column - 1] === letter ? 0 : 1),
            far,
          )
    into[column - line + near] = value
    least = Math.min(least, value)
  }
  return least
}

// The number of letters at the start that two words share.
function common(a: string, b: string): number {
  let length = 0
  while (length < a.length && length < b.length && a[length] === b[length]) {
    length++
  }
  return length
}

// The first place after `index` in the sorted words whose word does not
// start with `beginning`, which the word at `index` starts with.
function pastBeginning(
  sorted: ReadonlyArray<string>,
  index: number,
  beginning: string,
): number {
  let low = index + 1
  let high = sorted.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if ((sorted[middle] as string).startsWith(beginning)) low = middle + 1
    else high = middle
  }
  return low
}
