import { Schema } from 'effect'
import { laterPlaces } from './later.ts'
import { Budget, listOf, Text } from './values.ts'

// The kinds of tool call that a permission rule matches, and `*` for all.
const ToolKind = Schema.Literals([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'other',
  '*',
])

// The front matter of `agents/<name>.md`.
export const AgentFile = Schema.Struct({
  harness: Schema.Struct({
    type: Text,
    model: Schema.optionalKey(Text),
    // The name of the secret that holds the credential of the model.
    auth: Schema.optionalKey(Text),
  }),
  environment: Text,
  // The budget of one run.
  budget: Budget,
  // Ordered rules that answer when a tool call needs a decision.
  permissions: listOf(
    Schema.Struct({
      kind: ToolKind,
      match: Text,
      decision: Schema.Literals(['allow', 'deny', 'ask']),
    }),
  ),
  skills: listOf(Text),
  // Secrets that the harness gets, besides the one that `auth` names.
  secrets: listOf(Text),
}).annotate({ place: 'an agent file', ...laterPlaces('agentFile') })

// An agent: its front matter, and the body of its file as its instructions.
export type Agent = typeof AgentFile.Type & { readonly instructions: string }

// Splits an agent file at its first two lines `---`. The front matter keeps
// the first `---`, so that its lines count from the top of the file. A file
// that does not start with front matter gives nothing. A byte-order mark
// before the first `---` stays in the front matter, whose reader drops it.
export function splitFrontMatter(
  text: string,
): { readonly frontMatter: string; readonly instructions: string } | undefined {
  const open = /^\uFEFF?---[ \t]*\r?\n/u.exec(text)
  if (open === null) return undefined
  const close = /^---[ \t]*(\r?\n|$)/mu.exec(text.slice(open[0].length))
  if (close === null) return undefined
  const end = open[0].length + close.index
  return {
    frontMatter: text.slice(0, end),
    instructions: text.slice(end + close[0].length),
  }
}
