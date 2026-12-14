import { parseDuration } from '../definition/duration.ts'
import { didYouMean } from '../definition/words.ts'
import { isId } from '../store/ids.ts'
import { engineVersion } from '../store/snapshots.ts'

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
const wait = {
  name: 'wait',
  description:
    'Wait for one outcome. Exit: 0 finished, 1 fault or usage, 2 cancelled, 3 needs decision, 4 waiting for a person, 5 timeout.',
  arguments: [
    {
      name: 'id',
      type: 'task id or project#number',
      required: true,
      default: null,
    },
  ],
  options: [...globalOptions, timeoutOption],
  examples: ['nigel task wait api#42', 'nigel task wait api#42 --timeout 30s'],
  commands: [],
}
const show = {
  name: 'show',
  description: 'Inspect a task and see who can act next',
  arguments: wait.arguments,
  options: [
    ...globalOptions,
    flag(
      '--verbose',
      'Show the original body, full questions, files, usage and cursors',
      '-v',
    ),
  ],
  examples: ['nigel task show api#42', 'nigel task show api#42 --verbose'],
  commands: [],
}
const files = {
  name: 'files',
  description: 'List every current file, producing stage and size',
  arguments: wait.arguments,
  options: [
    ...globalOptions,
    flag('--verbose', 'Include cursors, trust and SHA-256 digests', '-v'),
  ],
  examples: ['nigel task files api#42', 'nigel task files api#42 --verbose'],
  commands: [],
}
const download = {
  name: 'download',
  description: 'Verify one file by current path or retained attachment cursor',
  constraints: {
    requiredOneOf: ['path', '--cursor'],
    incompatible: [
      ['path', '--cursor'],
      ['--output -', '--json'],
    ],
  },
  arguments: [
    ...wait.arguments,
    {
      name: 'path',
      type: 'current file path (omit with --cursor)',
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
    {
      ...flag(
        '--output',
        'Save to <file> (default: basename in current directory); - streams to a pipe without JSON. Check exit status for late failures.',
        '-o',
      ),
      type: 'file',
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
  ],
  commands: [],
}
const task = {
  name: 'task',
  description: 'Check task progress',
  arguments: [],
  options: globalOptions,
  examples: ['nigel task wait --help'],
  commands: [show, wait, files, download],
}
interface Command {
  name: string
  description: string
  arguments: ((typeof directory)[number] | (typeof wait.arguments)[number])[]
  options: (ReturnType<typeof flag> | typeof timeoutOption)[]
  examples: string[]
  commands: Command[]
}
const root = {
  name: '',
  description: 'Work with nigel processes',
  arguments: [],
  options: globalOptions,
  examples: ['nigel test --help'],
  commands: [validate, test, apply, task],
}

export function parse(argv: string[], tty = false) {
  const flags = new Set<string>()
  const args: string[] = []
  const switches: string[] = []
  let literal = false
  let error: string | undefined
  let timeout: number | undefined
  let project: string | undefined
  let cursor: string | undefined
  let output: string | undefined
  let current: Command = root
  let command = release.name
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? ''
    if (literal || !arg.startsWith('-') || arg === '-') {
      if (!current.commands.length) args.push(arg)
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
      if (
        current === download &&
        ['--cursor', '--output', '-o'].includes(arg)
      ) {
        const value = argv[i + 1]
        if (!value || (value.startsWith('-') && value !== '-'))
          error ??= `Expected a value after ${arg}.`
        else {
          i++
          if (arg === '--cursor') cursor = value
          else output = value
        }
      } else if (arg === timeoutOption.name) {
        if (current !== wait) {
          error ??= 'Use --timeout after task wait.'
          continue
        }
        timeout = parseDuration(argv[i + 1] ?? '')
        if (timeout === undefined)
          error ??= 'Expected a duration such as 30s after --timeout.'
        else i++
      } else if (arg === projectOption.name) {
        if (current !== apply) {
          error ??= 'Use --project after apply.'
          continue
        }
        project = argv[i + 1]
        if (!project?.trim() || project.startsWith('-'))
          error ??= 'Expected a project id or name after --project.'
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
  const [value, path] = args
  const taskCommand = task.commands.some((c) => c === current)
  const offline = flags.has('--help') || flags.has('--version')
  if (args.length > current.arguments.length) error ??= 'Too many arguments.'
  else if (taskCommand) {
    if (
      value === undefined
        ? !offline
        : !isId('tsk', value) && !/^.+#[1-9][0-9]{0,9}$/u.test(value)
    )
      error ??= 'Expected a task id or project#number.'
    if (current === download) {
      if (
        path === '' ||
        (path !== undefined && cursor !== undefined) ||
        (!offline && !path && !cursor)
      )
        error ??= 'Choose a file path or --cursor, not both.'
      if (output === '-' && (tty || flags.has('--json')))
        error ??= 'Use -o - only with redirected stdout and without --json.'
    }
  } else if (value === '') error ??= 'Expected a directory.'
  const usage = [
    command,
    ...(current.commands.length ? ['[command]'] : []),
    ...current.arguments.map((a) =>
      a.name === 'path'
        ? '(<path> | --cursor <cursor>)'
        : a.required
          ? `<${a.name}>`
          : `[<${a.name}>]`,
    ),
    '[options]',
  ].join(' ')
  const help = {
    ...release,
    command,
    description: current.description,
    usage,
    arguments: current.arguments,
    options,
    requiredTogether: [],
    ...(current === download && download.constraints),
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
    help,
    showHelp: current.commands.length > 0 || flags.has('--help'),
    dir:
      current.arguments === directory
        ? (value ?? directory[0]?.default)
        : undefined,
    id: taskCommand ? value : undefined,
    path,
    cursor,
    output,
    project,
    timeout,
  }
}
