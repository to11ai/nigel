import { fixture } from './fixtures.ts'

// The example issue-to-pr with one text of one file replaced by another, and
// with files added or taken away (`undefined`).
export async function changed(
  file: string,
  from: string,
  to: string,
  more: Record<string, string | undefined> = {},
): Promise<Record<string, string>> {
  const files: Record<string, string | undefined> = {
    ...(await fixture('issue-to-pr')),
  }
  const text = files[file]
  if (text === undefined || !text.includes(from)) {
    throw new Error(`${file} of the fixture has no ${from}`)
  }
  files[file] = text.replace(from, to)
  Object.assign(files, more)
  return Object.fromEntries(
    Object.entries(files).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}
