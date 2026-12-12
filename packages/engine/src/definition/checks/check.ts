import type { ReadDefinition } from '../parse.ts'
import type { Problem } from '../problem.ts'

// What a cross-check is given. A cross-check reads only what the parser
// read, and never a file. Why an object: a later input, such as the names
// of the stored secrets, is a new key and changes no check.
export interface CrossCheckInput {
  readonly read: ReadDefinition
  // The names of the secrets that the deployment has stored. Without them
  // nothing is said about stored secrets.
  readonly storedSecrets?: ReadonlyArray<string> | undefined
  readonly subAgents?: ReadonlySet<string> | undefined
}

// One cross-check: how the files of a definition fit together. It returns
// its problems with a file and a path and without a position, which
// `validateDefinition` adds. It leaves out a part that was not read, so it
// never repeats a fault of parsing. It does not throw.
export type CrossCheck = (input: CrossCheckInput) => ReadonlyArray<Problem>

// A function of a read definition that makes its answer once for each read
// definition, so that the checks share what costs effort to make, such as
// the graph of the process, and no check calls another.
export function oncePerDefinition<T>(
  make: (read: ReadDefinition) => T,
): (read: ReadDefinition) => T {
  const made = new WeakMap<ReadDefinition, T>()
  return (read) => {
    if (made.has(read)) return made.get(read) as T
    const answer = make(read)
    made.set(read, answer)
    return answer
  }
}
