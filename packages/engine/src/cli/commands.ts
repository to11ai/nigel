import { Result, Schema } from 'effect'
import { parseDuration } from '../definition/duration.ts'
import { validDestinations } from '../definition/file-path.ts'
import { stageNamePattern } from '../definition/stage.ts'
import { didYouMean } from '../definition/words.ts'
import { secretNamePattern } from '../local/secrets.ts'
import { defaults } from '../store/defaults.ts'
import { isId } from '../store/ids.ts'
import { engineVersion } from '../store/snapshots.ts'
import { TaskState } from '../store/task.ts'

export const release = { name: 'nigel', version: engineVersion }

function flag(name: string, description: string, ...aliases: string[]) {
  return {
    name,
    aliases,
    description,
    type: 'boolean',
    default: false,
    repeatable: false,
  }
}

const globalOptions = [
  flag('--help', 'Show help', '-h'),
  flag('--version', 'Show the version', '-V'),
  flag('--json', 'Write one JSON document'),
  flag('--no-color', 'Disable colour'),
]

const directory = [
  { name: 'dir', type: 'directory', required: false, default: '.nigel' },
]
const validate = {
  name: 'validate',
  description: 'Check a definition offline without running cases',
  arguments: directory,
  options: [
    ...globalOptions,
    flag('--strict', 'Fail on warnings and unchecked findings too'),
    flag('--verbose', 'List stages, harnesses and action repeatability', '-v'),
  ],
  examples: ['nigel validate', 'nigel validate ./example --strict'],
  commands: [],
}
const test = {
  name: 'test',
  description: 'Run definition cases offline with fake runs',
  arguments: directory,
  options: globalOptions,
  examples: ['nigel test', 'nigel test ./example'],
  commands: [],
}
const projectOption = {
  ...flag(
    '--project',
    'Target an existing <id or name> and rename it if the definition name differs',
  ),
  type: 'project id or name',
  default: null,
}
const apply = {
  name: 'apply',
  description:
    'Validate and apply immediately by definition name without running cases',
  arguments: directory,
  options: [...globalOptions, projectOption],
  examples: ['nigel apply', 'nigel apply ./example --project api'],
  commands: [],
}
const timeoutOption = {
  ...flag(
    '--timeout',
    'Wait up to <duration> (ms, s, m, h or d; default: indefinitely)',
  ),
  type: 'duration',
  default: null,
}
const taskId = {
  name: 'id',
  type: 'task id or project#number',
  required: true,
  default: null,
}
const wait = {
  name: 'wait',
  description:
    'Wait for one outcome. Exit: 0 finished, 1 fault or usage, 2 cancelled, 3 needs decision, 4 waiting for a person, 5 timeout.',
  arguments: [taskId],
  options: [...globalOptions, timeoutOption],
  examples: ['nigel task wait api#42', 'nigel task wait api#42 --timeout 30s'],
  commands: [],
}
const headOption = {
  ...flag(
    '--head',
    'Also check a saved <cursor>:<hash> (64 hexadecimal digits)',
  ),
  type: 'cursor:hash',
  default: null,
}
const verify = {
  name: 'verify',
  description:
    'Check the retained thread for consistency, not the truth of its claims.',
  arguments: [taskId],
  options: [...globalOptions, headOption],
  examples: [
    'nigel task verify api#42',
    `nigel task verify api#42 --head e3.12345678:${'ab'.repeat(32)}`,
  ],
  commands: [],
}
const signal = {
  name: 'signal',
  description: 'Report an external event at an inspected signal gate',
  arguments: [
    taskId,
    { name: 'gate', type: 'gate name', required: true, default: null },
  ],
  options: [
    ...globalOptions,
    {
      ...flag('--digest', 'Require the opening digest from task show'),
      type: 'digest',
      default: null,
    },
    {
      ...flag('--payload', 'Supply the complete JSON evidence'),
      type: 'json',
      default: null,
    },
    {
      ...flag(
        '--payload-file',
        'Read JSON from <path>; use - for standard input',
      ),
      type: 'path',
      default: null,
    },
  ],
  examples: [
    `nigel task signal api#42 published --digest ${'ab'.repeat(32)} --payload-file evidence.json`,
  ],
  commands: [],
}
const list = {
  name: 'list',
  description: `List the ${defaults.inspection.recentTasks} newest matching tasks, newest first`,
  arguments: [],
  options: [
    ...globalOptions,
    {
      ...projectOption,
      type: 'name',
      description: 'Filter by current project name',
    },
    {
      ...flag('--state', `Filter by state: ${TaskState.literals.join(', ')}`),
      type: 'state',
      default: null,
    },
  ],
  examples: [
    'nigel task list',
    'nigel task list --project api --state open --json',
  ],
  commands: [],
}
const questionArgs = [
  taskId,
  {
    name: 'number',
    type: 'positive question number',
    required: true,
    default: null,
  },
]
const bodyFileOption = {
  ...flag(
    '--body-file',
    'Read <path> instead of text; use - for standard input',
  ),
  type: 'path',
  default: null,
}
const answer = {
  name: 'answer',
  description:
    'Answer one question, or omit the number at an interactive terminal outside CI and JSON mode to walk open questions',
  arguments: [
    ...questionArgs.map((arg) => ({ ...arg, required: arg.name !== 'number' })),
    { name: 'text', type: 'literal answer', required: false, default: null },
  ],
  options: [...globalOptions, bodyFileOption],
  examples: [
    'nigel task answer api#42 3 "Use blue"',
    'nigel task answer api#42 3 --body-file -',
    'nigel task answer api#42',
  ],
  commands: [],
}
const postComment = {
  name: 'comment',
  description:
    'Post without confirmation. At a terminal, omit text to type a comment or use /edit.',
  arguments: [
    taskId,
    { name: 'text', type: 'literal comment', required: false, default: null },
  ],
  options: [...globalOptions, bodyFileOption],
  examples: [
    'nigel task comment api#42 "Check the logs"',
    'nigel task comment api#42 --body-file -',
  ],
  commands: [],
}
const redirect = {
  name: 'redirect',
  description:
    'Interrupt the inspected agent run and skip its open questions. Omit text at a terminal to type or use /edit. Declining exits with 1.',
  arguments: [
    taskId,
    { name: 'text', type: 'instruction', required: false, default: null },
  ],
  options: [
    ...globalOptions,
    bodyFileOption,
    {
      ...flag(
        '--run',
        'Require <run-id> from task show --json (default: current run)',
      ),
      type: 'run id',
      default: null,
    },
    flag(
      '--yes',
      'Confirm only the redirect (required with --body-file -, in CI, in JSON or without a terminal)',
      '-y',
    ),
    flag(
      '--follow',
      'Watch after confirmation, without --json. Ctrl+C stops watching (exit 130)',
      '-f',
    ),
  ],
  examples: [
    'nigel task redirect api#42 "Use HTTPS"',
    'nigel task redirect api#42 --body-file - --yes -f',
  ],
  commands: [],
}
const skip = {
  name: 'skip',
  description: 'Close one question without an answer',
  arguments: questionArgs,
  options: globalOptions,
  examples: ['nigel task skip api#42 3'],
  commands: [],
}
const show = {
  name: 'show',
  description: 'Inspect a task and see who can act next',
  arguments: [taskId],
  options: [
    ...globalOptions,
    flag(
      '--verbose',
      'Show the original body, full questions, files, usage, steering delivery and cursors',
      '-v',
    ),
  ],
  examples: ['nigel task show api#42', 'nigel task show api#42 --verbose'],
  commands: [],
}
const recentCount = 20
const tail = {
  name: 'tail',
  description:
    'Read recent task activity. Choose one of --lines, --after or --from-start.',
  arguments: [taskId],
  options: [
    ...globalOptions.map((o) =>
      o.name === '--json'
        ? flag('--json', 'Write one complete event per line without a snapshot')
        : o,
    ),
    {
      ...flag(
        '--lines',
        `Read the last <number> matching events (default ${recentCount}, zero skips history)`,
        '-n',
      ),
      type: 'count',
      default: recentCount,
    },
    {
      ...flag('--after', 'Start strictly after <cursor>'),
      type: 'cursor',
      default: null,
    },
    flag('--from-start', 'Read all retained history'),
    flag(
      '--follow',
      'Watch until drained. Ctrl+C stops watching (exit 130)',
      '-f',
    ),
    flag('--verbose', 'Include command output and internal events', '-v'),
    flag(
      '--raw',
      'Print stored text directly on redirected stdout only, without --json',
    ),
  ],
  examples: [
    'nigel task tail api#42',
    'nigel task tail api#42 -n 5 --json',
    'nigel task tail api#42 -n 0 -f',
  ],
  commands: [],
}
const files = {
  name: 'files',
  description: 'List every current file, producing stage and size',
  arguments: [taskId],
  options: [
    ...globalOptions,
    flag('--verbose', 'Include cursors, trust and SHA-256 digests', '-v'),
  ],
  examples: ['nigel task files api#42', 'nigel task files api#42 --verbose'],
  commands: [],
}
const download = {
  name: 'download',
  description: 'Verify a file, the current catalogue or an approval’s files',
  constraints: {
    exactlyOneOf: ['path', '--cursor', '--all', '--approval'],
    requires: {
      '--all': ['--output'],
      '--approval': ['--output'],
      '--digest': ['--approval'],
    },
    incompatible: [
      ['--output -', '--json'],
      ['--output -', '--all'],
      ['--output -', '--approval'],
    ],
  },
  arguments: [
    taskId,
    {
      name: 'path',
      type: 'current file path (omit with another selector)',
      required: false,
      default: null,
    },
  ],
  options: [
    ...globalOptions,
    {
      ...flag('--cursor', 'Select an exact attachment instead of a path'),
      type: 'cursor',
      default: null,
    },
    flag('--all', 'Save all current files to a new directory with -o'),
    {
      ...flag('--approval', 'Save files at <gate> to a new directory with -o'),
      type: 'gate',
      default: null,
    },
    {
      ...flag('--digest', 'Require this opening digest with --approval'),
      type: 'digest',
      default: null,
    },
    {
      ...flag(
        '--output',
        'Save to a new directory or a single file (default: basename in current directory); - streams one file to a pipe without JSON. Check exit status for late failures.',
        '-o',
      ),
      type: 'file or directory',
      default: null,
    },
    flag(
      '--force',
      'Replace a regular file without asking (default: ask at a terminal)',
    ),
  ],
  examples: [
    'nigel task download api#42 out/report.bin',
    'nigel task download api#42 --cursor ea.12345678 -o saved.bin',
    'nigel task download api#42 --all -o files',
    'nigel task download api#42 --approval review -o evidence',
  ],
  commands: [],
}
const resultShow = {
  name: 'show',
  description: 'Read the complete current stage result and its source',
  arguments: [
    taskId,
    { name: 'stage', type: 'stage name', required: true, default: null },
  ],
  options: globalOptions,
  examples: ['nigel task result show api#42 check'],
  commands: [],
}
const approvalShow = {
  name: 'show',
  description:
    'Review the complete approval subject and its exact file versions',
  arguments: [
    taskId,
    { name: 'gate', type: 'gate name', required: true, default: null },
  ],
  options: globalOptions,
  examples: ['nigel task approval show api#42 review'],
  commands: [],
}
function decisionCommand(name: 'approve' | 'reject', action: string) {
  return {
    name,
    description: `${action} the exact opening after review or by digest`,
    arguments: approvalShow.arguments,
    options: [
      ...globalOptions,
      {
        ...flag(
          '--digest',
          'Full lowercase opening digest instead of review (required without a prompt)',
        ),
        type: 'digest',
        default: null,
      },
      {
        ...flag(
          '--note',
          name === 'reject'
            ? 'Optional reason (prompt offers /edit)'
            : 'Optional approval note',
        ),
        type: 'text',
        default: null,
      },
      flag(
        '--follow',
        'Watch after the decision (incompatible with --json)',
        '-f',
      ),
    ],
    examples: [
      `nigel task ${name} api#42 review`,
      `nigel task ${name} api#42 review --digest ${'ab'.repeat(32)} --json`,
    ],
    commands: [],
  }
}
const approve = decisionCommand('approve', 'Approve')
const reject = decisionCommand('reject', 'Reject')

const approvalCommands = {
  name: 'approval',
  description: 'Inspect open approvals',
  arguments: [],
  options: globalOptions,
  examples: approvalShow.examples,
  commands: [approvalShow],
}
const commentOption = {
  ...flag(
    '--comment',
    'Save <text> with the change. Use --comment -- <text> for a leading dash.',
  ),
  type: 'text',
  default: null,
}
const keepPossible = flag(
  '--keep-possible-secrets',
  'Keep suspected text after checking it is safe. Known secrets are still masked.',
)
const move = {
  name: 'move',
  description:
    'Move to a stage, ending live runs. Closing a gate requires --comment.',
  arguments: resultShow.arguments,
  options: [...globalOptions, commentOption, keepPossible],
  examples: ['nigel task move api#42 plan --comment "Revise the plan"'],
  commands: [],
}
const result = {
  name: 'result',
  description:
    'Hand in a result for a failed stage, or use show to inspect one',
  arguments: resultShow.arguments,
  options: [
    ...globalOptions,
    {
      ...flag('--result', 'Supply the complete JSON result'),
      type: 'json',
      default: null,
    },
    commentOption,
    keepPossible,
  ],
  examples: [
    `nigel task result api#42 plan --result '{"plan":"Go"}' --comment "Checked by hand"`,
    ...resultShow.examples,
  ],
  commands: [resultShow],
}
const removePayload = {
  name: 'remove-payload',
  description:
    'Remove one event payload as owner and report affected copies and readers',
  arguments: [
    taskId,
    { name: 'cursor', type: 'event cursor', required: true, default: null },
  ],
  options: [
    ...globalOptions,
    {
      ...flag(
        '--reason',
        'Explain the removal. Use --reason -- <text> for a leading dash.',
      ),
      type: 'text',
      default: null,
    },
    keepPossible,
  ],
  examples: [
    'nigel task remove-payload api#42 e7.12345678 --reason "Private information"',
  ],
  commands: [],
}
const recovery = {
  name: 'recovery',
  description:
    'Inspect local execution holds. Accepting risk releases one hold without proving execution stopped.',
  arguments: [taskId],
  options: [
    ...globalOptions,
    {
      ...flag(
        '--accept-risk',
        'Accept residual risk for this inspection cursor with --note',
      ),
      type: 'cursor',
      default: null,
    },
    {
      ...flag('--note', 'Explain why you accept the risk'),
      type: 'text',
      default: null,
    },
  ],
  examples: [
    'nigel task recovery api#42',
    'nigel task recovery api#42 --accept-risk e7.12345678 --note "Checked the host"',
  ],
  commands: [],
}
const retry = {
  name: 'retry',
  description:
    'Retry one inspected failure. Check the outside system first if the outcome is unknown.',
  arguments: [taskId],
  options: [
    ...globalOptions,
    {
      ...flag(
        '--failure',
        'Require this failure cursor (default: inspect the current failure)',
      ),
      type: 'cursor',
      default: null,
    },
    commentOption,
    flag(
      '--yes',
      'Confirm a possible duplicate effect without prompting',
      '-y',
    ),
    flag('--follow', 'Watch after retrying (incompatible with --json)', '-f'),
  ],
  examples: [
    'nigel task retry api#42',
    'nigel task retry api#42 --failure e7.12345678 --comment "Checked" -f',
  ],
  commands: [],
}
const raise = {
  name: 'raise',
  description: 'Set the total active time limit above the time already used',
  arguments: [taskId],
  options: [
    ...globalOptions,
    {
      ...flag('--duration', 'Required total active time (ms, s, m, h or d)'),
      type: 'duration',
      required: true,
      default: null,
    },
    commentOption,
    flag(
      '--follow',
      'Watch after confirmation (without --json). Ctrl+C stops watching (exit 130)',
      '-f',
    ),
  ],
  examples: ['nigel task raise api#42 --duration 2h'],
  commands: [],
}
const cancel = {
  name: 'cancel',
  description:
    'Cancel the whole task. It cannot resume. Declining exits with 1.',
  arguments: [taskId],
  options: [
    ...globalOptions,
    commentOption,
    flag(
      '--yes',
      'Confirm without prompting (required in CI, JSON or without a terminal)',
      '-y',
    ),
  ],
  examples: [
    'nigel task cancel api#42',
    'nigel task cancel api#42 --comment "Duplicate" --yes',
  ],
  commands: [],
}
const createValues = [
  { ...projectOption, description: 'Select a project by <id or name>' },
  { ...flag('--title', 'Set the task title'), type: 'text', default: null },
  {
    ...flag('--body', 'Set the description instead of --body-file'),
    type: 'text',
    default: null,
  },
  {
    ...bodyFileOption,
    description:
      'Read <path> instead of text. Standard input (-) requires --project and --title.',
  },
  {
    ...flag('--file', 'Stream a local file to a task path (repeatable)'),
    type: 'task-path=local-source',
    repeatable: true,
    default: null,
  },
  {
    ...flag('--label', 'Add a label (repeatable)'),
    type: 'text',
    repeatable: true,
    default: null,
  },
  {
    ...flag(
      '--needs',
      'Wait for a task (repeatable). Use stable task ids for recovery across renames.',
    ),
    type: 'task id or project#number',
    repeatable: true,
    default: null,
  },
  {
    ...flag('--start', 'Start at this stage instead of the project default'),
    type: 'stage',
    default: null,
  },
  {
    ...flag(
      '--creation-ref',
      'Recover with the original project id and lowercase UUID v4 (default: generate one)',
    ),
    type: 'uuid',
    default: null,
  },
]
const create = {
  name: 'create',
  description:
    'Create a task. Supply --project and --title or fill in missing values at a terminal.',
  arguments: [],
  options: [
    ...globalOptions,
    ...createValues,
    flag('--follow', 'Watch after creation (without --json)', '-f'),
  ],
  examples: [
    'nigel task create --project api --title "Plan"',
    'nigel task create --project api --title -- "- Plan"',
    'nigel task create',
  ],
  commands: [],
}
const task = {
  name: 'task',
  description:
    'Create a task, check progress, respond to questions or cancel a task',
  arguments: [],
  options: globalOptions,
  examples: ['nigel task wait --help'],
  commands: [
    create,
    list,
    show,
    move,
    result,
    removePayload,
    approvalCommands,
    approve,
    reject,
    files,
    download,
    tail,
    wait,
    verify,
    answer,
    skip,
    postComment,
    redirect,
    signal,
    recovery,
    retry,
    raise,
    cancel,
  ],
}
interface Command {
  name: string
  description: string
  arguments: ((typeof directory)[number] | typeof taskId)[]
  options: (
    | ReturnType<typeof flag>
    | typeof timeoutOption
    | (typeof tail.options)[number]
  )[]
  examples: string[]
  commands: Command[]
}
const apiPort = 4646
const up = {
  name: 'up',
  description:
    'Run a local deployment in the foreground. Check dependencies with nigel doctor. Press Ctrl+C to stop.',
  arguments: [],
  options: [
    ...globalOptions,
    flag(
      '--trusted-local',
      'Trust every project to run as your OS user, with access to files, credentials and named environment values. Required without remembered consent in CI, with --json or with redirected input or output.',
    ),
    {
      ...flag('--data', 'Use <dir> instead of NIGEL_DATA or ~/.nigel'),
      type: 'directory',
      default: null,
    },
    {
      ...flag('--port', `Listen on API port <number> (default: ${apiPort})`),
      type: 'number',
      default: apiPort,
    },
    {
      ...flag(
        '--runs',
        `Share <number> concurrent runs across projects (default: ${defaults.runner.places})`,
      ),
      type: 'number',
      default: defaults.runner.places,
    },
  ],
  examples: ['nigel up --trusted-local'],
  commands: [],
}

const secretSet = {
  name: 'set',
  description:
    'Store or replace a local secret offline. Pipe the UTF-8 value on standard input, never as an argument. Whitespace is preserved.',
  arguments: [
    {
      name: 'name',
      type: 'secret name matching [A-Za-z_][A-Za-z0-9_]*',
      required: true,
      default: null,
    },
  ],
  options: globalOptions,
  examples: ['nigel secret set API_KEY < private-file'],
  commands: [],
}
const secretList = {
  name: 'list',
  description:
    'List stored names and whether each value meets the masking threshold. Excludes environment-only credentials.',
  arguments: [],
  options: globalOptions,
  examples: ['nigel secret list', 'nigel secret list --json'],
  commands: [],
}
const secretRemove = {
  name: 'remove',
  description:
    'Remove only the stored file. The server may fall back to its startup environment. Revoke leaked credentials at their source.',
  arguments: secretSet.arguments,
  options: globalOptions,
  examples: ['nigel secret remove API_KEY'],
  commands: [],
}
const secret = {
  name: 'secret',
  description: 'Manage local secrets in NIGEL_DATA or ~/.nigel',
  arguments: [],
  options: globalOptions,
  examples: [
    ...secretSet.examples,
    ...secretList.examples,
    ...secretRemove.examples,
  ],
  commands: [secretSet, secretList, secretRemove],
}

const root: Command = {
  name: '',
  description: 'Work with nigel processes',
  arguments: [],
  options: globalOptions,
  examples: ['nigel test --help'],
  commands: [
    {
      name: 'init',
      description:
        'Write a tested starting definition in a new or empty directory',
      arguments: directory,
      options: globalOptions,
      examples: ['nigel init', 'nigel init ./example'],
      commands: [],
    },
    {
      name: 'doctor',
      description:
        'Check local requirements and NIGEL_DATA (default: ~/.nigel) offline. No service or model login checks.',
      arguments: [],
      options: globalOptions,
      examples: ['nigel doctor'],
      commands: [],
    },
    validate,
    test,
    up,
    apply,
    task,
    secret,
  ],
}

export function parse(argv: string[], tty = false) {
  const flags = new Set<string>()
  const args: string[] = []
  const switches: string[] = []
  let data: string | undefined
  let port = apiPort
  let capacity: number = defaults.runner.places
  let literal = false
  let error: string | undefined
  let timeout: number | undefined
  let head: { cursor: string; hash: string } | undefined
  let duration: number | undefined
  let bodyFile: string | undefined
  let run: string | undefined
  let comment: string | undefined
  let reason: string | undefined
  let manual: Schema.Json | undefined
  let failure: string | undefined
  let project: string | undefined
  let state: TaskState | undefined
  let title: string | undefined
  let body: string | undefined
  let start: string | undefined
  let creationRef: string | undefined
  const mappings: { path: string; source: string }[] = []
  const labels: string[] = []
  const needs: string[] = []
  let lines: number | undefined
  let after: string | undefined
  let cursor: string | undefined
  let approval: string | undefined
  let digest: string | undefined
  let payload: string | undefined
  let payloadFile: string | undefined
  let note: string | undefined
  let output: string | undefined
  let current: Command = root
  let command = release.name
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (literal || !arg.startsWith('-') || arg === '-') {
      if (
        !current.commands.length ||
        (current === result && (args.length > 0 || arg !== 'show'))
      )
        args.push(arg)
      else {
        const next: Command | undefined = current.commands.find(
          (c) => c.name === arg,
        )
        if (!next) {
          const hint = didYouMean(
            arg,
            current.commands.map((c) => c.name),
          )
          error ??= `Unknown command.${hint ? ` ${hint}` : ''}`
        } else {
          current = next
          command += ` ${arg}`
        }
      }
    } else if (arg === '--') literal = true
    else {
      switches.push(arg)
      if (arg === '--data' || arg === '--port' || arg === '--runs') {
        if (current !== up) {
          error ??= `Use ${arg} after up.`
          continue
        }
        const value = argv[i + 1]
        if (!value?.trim() || value.startsWith('-') || value.includes('\0')) {
          error ??= `Expected a value after ${arg}.`
          continue
        }
        i++
        const number = Number(value)
        if (arg === '--data') data = value
        else if (
          !/^\d+$/u.test(value) ||
          !Number.isSafeInteger(number) ||
          number < 1 ||
          (arg === '--port' && number > 65535)
        )
          error ??=
            arg === '--port'
              ? 'Expected --port from 1 to 65535.'
              : 'Expected a positive integer after --runs.'
        else if (arg === '--port') port = number
        else capacity = number
        continue
      }
      if (current === create && createValues.some((o) => o.name === arg)) {
        if (argv[i + 1] === '--') {
          literal = true
          i++
        }
        const value = argv[i + 1]
        if (
          value === undefined ||
          (!literal && value.startsWith('-') && value !== '-') ||
          (arg !== '--body' && !value.trim()) ||
          value.includes('\0')
        ) {
          error ??= `Expected a value after ${arg}.`
          continue
        }
        i++
        switch (arg) {
          case '--project':
            project = value
            break
          case '--title':
            title = value
            break
          case '--body':
            body = value
            break
          case '--body-file':
            bodyFile = value
            break
          case '--start':
            start = value
            break
          case '--file': {
            const split = value.indexOf('=')
            if (split < 1 || split === value.length - 1)
              error ??= 'Expected task-path=local-source after --file.'
            else
              mappings.push({
                path: value.slice(0, split),
                source: value.slice(split + 1),
              })
            break
          }
          case '--label':
            labels.push(value)
            break
          case '--needs':
            needs.push(value)
            break
          case '--creation-ref':
            creationRef = value
            break
        }
        continue
      }
      if (
        current === tail &&
        (arg === '--lines' || arg === '-n' || arg === '--after')
      ) {
        const value = argv[i + 1]
        if (!value || value.startsWith('-'))
          error ??= `Expected a value after ${arg}.`
        else {
          i++
          if (arg === '--after') after = value
          else if (/^\d+$/u.test(value) && Number.isSafeInteger(Number(value)))
            lines = Number(value)
          else error ??= 'Expected a non-negative whole number after --lines.'
        }
      } else if (
        current === signal &&
        ['--digest', '--payload', '--payload-file'].includes(arg)
      ) {
        const value = argv[i + 1]
        if (
          !value ||
          value.includes('\0') ||
          (value.startsWith('-') &&
            value !== '-' &&
            !(arg === '--payload' && /^-\d/u.test(value)))
        )
          error ??= `Expected a value after ${arg}.`
        else {
          i++
          if (arg === '--digest') digest = value
          else if (arg === '--payload') payload = value
          else payloadFile = value
        }
      } else if (
        ['--cursor', '--approval', '--digest', '--output', '-o'].includes(arg)
      ) {
        if (
          current !== download &&
          !(arg === '--digest' && (current === approve || current === reject))
        ) {
          error ??= `Use ${arg} after task download.`
          continue
        }
        const value = argv[i + 1]
        if (!value || (value.startsWith('-') && value !== '-'))
          error ??= `Expected a value after ${arg}.`
        else {
          i++
          if (arg === '--cursor') cursor = value
          else if (arg === '--approval') approval = value
          else if (arg === '--digest') digest = value
          else output = value
        }
      } else if (current === redirect && arg === '--run') {
        run = argv[i + 1]
        if (!run || !isId('run', run))
          error ??= 'Expected a run id after --run.'
        else i++
      } else if (arg === bodyFileOption.name) {
        if (
          current !== answer &&
          current !== postComment &&
          current !== redirect
        ) {
          error ??= 'Use --body-file after task answer, comment or redirect.'
          continue
        }
        const path = argv[i + 1]
        if (!path || (path.startsWith('-') && path !== '-'))
          error ??= 'Expected a path or - after --body-file.'
        else {
          bodyFile = path
          i++
        }
      }
      if (arg === timeoutOption.name) {
        if (current !== wait) {
          error ??= 'Use --timeout after task wait.'
          continue
        }
        timeout = parseDuration(argv[i + 1] ?? '')
        if (timeout === undefined)
          error ??= 'Expected a duration such as 30s after --timeout.'
        else i++
      } else if (arg === headOption.name) {
        if (current !== verify) {
          error ??= 'Use --head after task verify.'
          continue
        }
        const saved = argv[i + 1] ?? ''
        const separator = saved.lastIndexOf(':')
        const hash = saved.slice(separator + 1)
        if (separator < 1 || !/^[0-9a-fA-F]{64}$/u.test(hash))
          error ??=
            'Expected <cursor>:<hash> with 64 hexadecimal digits after --head.'
        else {
          head = { cursor: saved.slice(0, separator), hash: hash.toLowerCase() }
          i++
        }
      } else if (
        (current === retry && arg === '--failure') ||
        (current === recovery && arg === '--accept-risk')
      ) {
        const value = argv[i + 1]
        if (!value?.trim() || value.startsWith('-') || value.includes('\0'))
          error ??= `Expected a cursor after ${arg}.`
        else {
          if (current === retry) failure = value
          else cursor = value
          i++
        }
      } else if (arg === '--duration' && current === raise) {
        duration = parseDuration(argv[i + 1] ?? '')
        if (duration === undefined)
          error ??= 'Expected a duration such as 30s after --duration.'
        else i++
      } else if (current === result && arg === '--result') {
        const decoded = Schema.decodeResult(Schema.fromJsonString(Schema.Json))(
          argv[i + 1] ?? '',
        )
        if (Result.isFailure(decoded))
          error ??= 'Provide valid JSON after --result.'
        else {
          manual = decoded.success
          i++
        }
      } else if (
        arg === commentOption.name ||
        arg === '--note' ||
        (current === removePayload && arg === '--reason')
      ) {
        if (
          arg === '--note' &&
          current !== approve &&
          current !== reject &&
          current !== recovery
        ) {
          error ??= 'Use --note after task approve, reject or recovery.'
          continue
        }
        if (
          arg === commentOption.name &&
          current !== cancel &&
          current !== move &&
          current !== result &&
          current !== retry &&
          current !== raise
        ) {
          error ??=
            'Use --comment after task cancel, move, result, retry or raise.'
          continue
        }
        if (argv[i + 1] === '--') {
          literal = true
          i++
        }
        const value = argv[i + 1]
        if (
          !value?.trim() ||
          (!literal && value.startsWith('-')) ||
          value.includes('\0')
        )
          error ??= `Expected nonblank text after ${arg}.`
        else {
          if (arg === '--note') note = value
          else if (arg === '--reason') reason = value
          else comment = value
          i++
        }
      } else if (arg === '--state') {
        if (current !== list) {
          error ??= 'Use --state after task list.'
          continue
        }
        const value = argv[i + 1]
        if (Schema.is(TaskState)(value)) {
          state = value
          i++
        } else
          error ??= `Expected one of ${TaskState.literals.join(', ')} after --state.`
      } else if (arg === projectOption.name) {
        if (current !== apply && current !== list) {
          error ??= 'Use --project after apply, task create or task list.'
          continue
        }
        project = argv[i + 1]
        if (
          !project?.trim() ||
          project.startsWith('-') ||
          project.includes('\0')
        )
          error ??=
            current === list
              ? 'Expected a project name after --project.'
              : 'Expected a project id or name after --project.'
        else i++
      }
    }
  }
  const { options } = current
  for (const arg of switches) {
    const option = options.find(
      (o) => o.name === arg || o.aliases.includes(arg),
    )
    if (!option) {
      const hint = didYouMean(
        arg,
        options.flatMap((o) => [o.name, ...o.aliases]),
      )
      error ??= `Unknown option.${hint ? ` ${hint}` : ''}`
    } else {
      if (flags.has(option.name) && !option.repeatable)
        error ??= `Repeated option ${option.name}.`
      flags.add(option.name)
    }
  }
  const [value, second, text] = args
  const walk = current === answer && second === undefined && !bodyFile
  const numbered = (current === answer && !walk) || current === skip
  const message = current === postComment || current === redirect
  const decision = current === approve || current === reject
  const keep = flags.has(keepPossible.name) ? { keepPossibleSecrets: true } : {}
  const bareResult =
    current === result &&
    !args.length &&
    !flags.has(keepPossible.name) &&
    !flags.has('--result') &&
    !flags.has('--comment')
  const singleTask =
    decision ||
    current === wait ||
    current === signal ||
    current === verify ||
    current === tail ||
    current === show ||
    current === files ||
    current === download ||
    message ||
    current === cancel ||
    current === approvalShow ||
    current === recovery ||
    current === raise ||
    current === move ||
    current === removePayload ||
    (current === result && !bareResult) ||
    current === retry ||
    current === resultShow
  const execute = !flags.has('--help') && !flags.has('--version')
  if (current === create) {
    if (mappings.length > defaults.tools.paths || !validDestinations(mappings))
      error ??= 'Use distinct, valid task paths within the file limit.'
    if (literal && args.length)
      error ??= 'Put all options before -- and only the final value after it.'
    if (flags.has('--follow') && flags.has('--json'))
      error ??= 'Cannot use --follow with --json.'
    if (bodyFile && body !== undefined)
      error ??= 'Choose --body or --body-file.'
    if (execute && bodyFile === '-' && (!project || !title))
      error ??=
        'Provide --project and --title with --body-file - or use a file path for guided creation.'
    if (start && !stageNamePattern.test(start))
      error ??= 'Expected a stage name.'
    if (
      needs.some(
        (need) =>
          !isId('tsk', need) &&
          !/^[a-z0-9][a-z0-9-]*#[1-9][0-9]{0,9}$/u.test(need),
      )
    )
      error ??= 'Expected a task id or project#number after --needs.'
    if (
      creationRef &&
      (!project ||
        !isId('prj', project) ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(
          creationRef,
        ))
    )
      error ??=
        'Use --creation-ref with a lowercase UUID v4 and --project <id>.'
  }
  if (current === secretSet || current === secretRemove) {
    if (value === undefined ? execute : !secretNamePattern.test(value))
      error ??= 'Expected a secret name matching [A-Za-z_][A-Za-z0-9_]*.'
    if (args.length > 1)
      error ??=
        current === secretSet
          ? 'Supply the value only on standard input.'
          : 'Expected one secret name.'
  } else if (args.length > current.arguments.length)
    error ??= 'Too many arguments.'
  else if (singleTask || numbered || walk) {
    if (current === result && execute && (manual === undefined || !comment))
      error ??= 'Provide --result and a nonblank --comment.'
    if (current === removePayload && execute && (!second?.trim() || !reason))
      error ??= 'Provide an event cursor and a nonblank --reason.'
    if (current === signal) {
      if (second === undefined ? execute : !stageNamePattern.test(second))
        error ??= 'Expected a gate name.'
      if (digest === undefined ? execute : !/^[0-9a-f]{64}$/u.test(digest))
        error ??= 'Provide the full lowercase SHA-256 digest with --digest.'
      if ((payload && payloadFile) || (execute && !payload && !payloadFile))
        error ??= 'Choose exactly one of --payload or --payload-file.'
    }
    if (current === recovery && execute && Boolean(cursor) !== Boolean(note))
      error ??= 'Use --accept-risk and --note together.'
    if (current === raise && execute && duration === undefined)
      error ??= 'Provide the new total with --duration.'
    if (
      (current === retry || current === raise || decision) &&
      flags.has('--follow') &&
      flags.has('--json')
    )
      error ??= 'Cannot use --follow with --json.'
    if (current === tail) {
      if (
        ['--from-start', '--after', '--lines'].filter((f) => flags.has(f))
          .length > 1
      )
        error ??= 'Choose one of --lines, --after or --from-start.'
      if (flags.has('--raw') && flags.has('--json'))
        error ??= 'Cannot use --raw with --json.'
      if (flags.has('--raw') && tty)
        error ??= 'Use --raw only with redirected output.'
    }
    if (
      value === undefined
        ? execute
        : !isId('tsk', value) && !/^.+#[1-9][0-9]{0,9}$/u.test(value)
    )
      error ??= 'Expected a task id or project#number.'
    if (current === download) {
      const all = flags.has('--all')
      const selectors = [second, cursor, all, approval].filter(Boolean).length
      if (second === '' || selectors > 1 || (execute && !selectors))
        error ??= 'Choose one file path, --cursor, --all or --approval.'
      if (approval && !stageNamePattern.test(approval))
        error ??= 'Expected a gate name.'
      if (digest && (!approval || !/^[0-9a-f]{64}$/u.test(digest)))
        error ??=
          'Use --digest with --approval and a full lowercase SHA-256 digest.'
      if ((all || approval) && (output === '-' || (execute && !output)))
        error ??= 'Use -o <directory> with --all or --approval.'
      if (output === '-' && (tty || flags.has('--json')))
        error ??= 'Use -o - only with redirected stdout and without --json.'
    }
    if (decision && digest && !/^[0-9a-f]{64}$/u.test(digest))
      error ??= 'Expected a full lowercase SHA-256 digest after --digest.'
    if (
      (current === resultShow ||
        current === result ||
        current === move ||
        current === approvalShow ||
        decision) &&
      (second === undefined ? execute : !stageNamePattern.test(second))
    )
      error ??=
        current === approvalShow || decision
          ? 'Expected a gate name.'
          : 'Expected a stage name.'
    if (
      numbered &&
      (second === undefined ? execute : !/^[1-9]\d{0,9}$/u.test(second))
    )
      error ??= 'Expected a positive question number.'
    if (message && second !== undefined && (bodyFile || !second.trim()))
      error ??= 'Provide either nonblank text or --body-file <path>.'
    if (current === redirect && flags.has('--json') && flags.has('--follow'))
      error ??= 'Cannot follow a redirect with --json.'
    if (
      current === answer &&
      !walk &&
      (text === undefined ? execute && !bodyFile : bodyFile || !text.trim())
    )
      error ??= 'Provide either nonblank text or --body-file <path>.'
  } else if (value === '') error ??= 'Expected a directory.'
  const usage = [
    command,
    ...(current.commands.length && current !== result ? ['[command]'] : []),
    ...(current === answer
      ? ['<id> [<number> (<text> | --body-file <path>)]']
      : current.arguments.map((a) =>
          a.required
            ? `<${a.name}>`
            : message
              ? '[<text> | --body-file <path>]'
              : current === download
                ? '(<path> | --cursor <cursor> | --all -o <directory> | --approval <gate> [--digest <digest>] -o <directory>)'
                : `[<${a.name}>]`,
        )),
    ...(current === raise ? ['--duration <duration>'] : []),
    ...(current === result ? ['--result <json> --comment <text>'] : []),
    ...(current === removePayload ? ['--reason <text>'] : []),
    ...(current === signal
      ? ['--digest <digest> (--payload <json> | --payload-file <path>)']
      : []),
    '[options]',
  ].join(' ')
  const help = {
    ...release,
    command,
    description: current.description,
    usage,
    arguments: current.arguments,
    options,
    requiredTogether: current === recovery ? [['--accept-risk', '--note']] : [],
    ...(current === result && { requiredOptions: ['--result', '--comment'] }),
    ...(current === removePayload && { requiredOptions: ['--reason'] }),
    ...(current === move && { requiredWhenClosingGate: ['--comment'] }),
    ...(current === create && {
      requiredOutsideInteractive: ['--project', '--title'],
      requires: {
        '--creation-ref': '--project <id>',
        '--body-file -': ['--project', '--title'],
      },
      incompatible: [
        ['--body', '--body-file'],
        ['--follow', '--json'],
      ],
    }),
    ...(current === download && download.constraints),
    ...(current === signal && {
      requiredOptions: ['--digest'],
      exactlyOneOf: ['--payload', '--payload-file'],
    }),
    ...(decision && { requiredWithoutPrompt: ['--digest'] }),
    ...((current === retry || current === raise || decision) && {
      incompatible: [['--follow', '--json']],
    }),
    ...(current === postComment && {
      incompatible: [['text', bodyFileOption.name]],
    }),
    ...(current === redirect && {
      incompatible: [
        ['text', bodyFileOption.name],
        ['--json', '--follow'],
      ],
      requiredWithoutPrompt: ['--yes'],
      requiredWithStdin: ['--yes'],
      exactlyOneOfWithoutPrompt: ['text', bodyFileOption.name],
    }),
    ...(current === answer && {
      interactiveOnlyWithout: 'number',
      exactlyOneOfWhen: 'number',
      exactlyOneOf: ['text', bodyFileOption.name],
    }),
    examples: current.examples,
    commands: current.commands.map(({ name, description }) => ({
      name,
      description,
    })),
  }
  return {
    name: current.name,
    flags,
    error,
    local:
      current === up && execute && !error
        ? { data, port, capacity }
        : undefined,
    help,
    showHelp:
      (current === result ? bareResult : current.commands.length > 0) ||
      flags.has('--help'),
    dir:
      current.arguments === directory
        ? (value ?? directory[0]?.default)
        : undefined,
    walk: walk ? value : undefined,
    creation:
      current === create
        ? {
            project,
            title,
            body,
            bodyFile,
            start,
            labels,
            needs,
            creationRef,
            files: mappings,
          }
        : undefined,
    after,
    lines:
      (current === tail || current === create) &&
      after === undefined &&
      !flags.has('--from-start')
        ? (lines ?? recentCount)
        : undefined,
    id: singleTask ? value : undefined,
    secret:
      current === secretList
        ? { kind: 'list' as const }
        : current === secretSet && value
          ? { kind: 'set' as const, name: value }
          : current === secretRemove && value
            ? { kind: 'remove' as const, name: value }
            : undefined,
    change:
      current === move && second
        ? {
            kind: 'move' as const,
            input: { stage: second, ...(comment && { comment }), ...keep },
          }
        : current === result && second && manual !== undefined && comment
          ? {
              kind: 'result' as const,
              input: { stage: second, result: manual, comment, ...keep },
            }
          : current === removePayload && second && reason
            ? {
                kind: 'remove-payload' as const,
                input: { cursor: second, reason, ...keep },
              }
            : undefined,
    head,
    path: current === download ? second : undefined,
    cursor,
    approval: current === approvalShow ? second : approval,
    gate: decision ? second : undefined,
    note,
    digest,
    report:
      current === signal && second && digest
        ? { gate: second, digest, payload, payloadFile }
        : undefined,
    output,
    stage: current === resultShow ? second : undefined,
    comment: message ? second : comment,
    run,
    bodyFile,
    failure,
    submission:
      numbered && value !== undefined
        ? { id: value, question: Number(second), text, bodyFile }
        : undefined,
    project,
    filters: { ...(project && { project }), ...(state && { state }) },
    duration,
    timeout,
  }
}
