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
    type: Text.annotate({
      description:
        'The harness that runs the agent, as text, such as claude-code.',
    }),
    model: Schema.optionalKey(
      Text.annotate({
        description: 'The model that the harness uses, as text.',
      }),
    ),
    // The name of the secret that holds the credential of the model.
    auth: Schema.optionalKey(
      Text.annotate({
        description:
          'The name of the secret that holds the credential of the model, as text.',
      }),
    ),
  }).annotate({ description: 'The harness that runs the agent.' }),
  capabilities: Schema.optionalKey(
    Schema.Struct({
      files: Schema.optionalKey(
        Schema.Literals(['none', 'read', 'write']).annotate({
          description:
            'File access: none, read (including listing and search) or write (including read).',
        }),
      ),
      shell: Schema.optionalKey(
        Schema.Boolean.annotate({
          description: 'Whether the agent may use a shell, as a boolean.',
        }),
      ),
      web: Schema.optionalKey(
        Schema.Literals(['none', 'search', 'fetch', 'both']).annotate({
          description: 'Web access: none, search, fetch or both.',
        }),
      ),
      enforcement: Schema.optionalKey(
        Schema.Literals(['report', 'required']).annotate({
          description:
            'Report gaps in sandbox enforcement or require evidence for every restriction.',
        }),
      ),
      delegation: Schema.optionalKey(
        Schema.Literals(['auto', 'off', 'required']).annotate({
          description:
            'Native delegation to sub-agents: auto, off or required.',
        }),
      ),
    }).annotate({ description: 'The capabilities of the agent, as a map.' }),
  ),
  environment: Text.annotate({
    description:
      'The name of the environment file that the runs of the agent use, as text.',
  }),
  // The budget of one run.
  budget: Budget.pipe(
    Schema.annotateEncoded({
      description: 'The budget of one run: its tokens and its time.',
    }),
  ),
  // Ordered rules that answer when a tool call needs a decision.
  permissions: listOf(
    Schema.Struct({
      kind: ToolKind.annotate({
        description:
          'The kind of tool call that the rule matches: read, edit, delete, move, search, execute, think, fetch, other, or * for all.',
      }),
      match: Text.annotate({
        description:
          'The text that the tool call must match, as text, such as "rm -rf*".',
      }),
      workspace: Schema.optionalKey(
        Schema.Literal(true).annotate({
          description:
            'For edit only: match one exact relative path or its absolute spelling in this workspace.',
        }),
      ),
      decision: Schema.Literals(['allow', 'deny', 'ask']).annotate({
        description: 'What the rule answers: allow, deny, or ask a person.',
      }),
    }),
  ).pipe(
    Schema.annotateEncoded({
      description:
        'Ordered rules that answer when a tool call needs a decision.',
    }),
  ),
  skills: listOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'The names of the skills under skills/ that the agent gets, as text.',
    }),
  ),
  // Secrets that the harness gets, besides the one that `auth` names.
  secrets: listOf(Text).pipe(
    Schema.annotateEncoded({
      description:
        'The names of the secrets that the harness gets besides the one that auth names, as text.',
    }),
  ),
}).annotate({ place: 'an agent file', ...laterPlaces('agentFile') })

// An agent: its front matter, and the body of its file as its instructions.
export type Agent = typeof AgentFile.Type & { readonly instructions: string }

// The request with defaults, not a grant. Only omission selects the adapter baseline.
export function requestedCapabilities(choices: Agent['capabilities']) {
  if (choices === undefined) return undefined
  return {
    files: 'none',
    shell: false,
    web: 'none',
    enforcement: 'report',
    delegation: 'off',
    ...choices,
  } as const
}

// An unavailable required delegation leaves no valid choice.
export function delegationFor(
  choices: Agent['capabilities'],
  qualified: boolean,
) {
  const policy = requestedCapabilities(choices)?.delegation ?? 'auto'
  const enabled = policy !== 'off' && qualified
  return policy === 'required' && !enabled ? undefined : enabled
}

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
