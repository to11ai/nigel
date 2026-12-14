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
const timeoutOption = {
  ...flag(
    '--timeout',
    'Wait up to <duration> (ms, s, m, h or d; default: indefinitely)',
  ),
  type: 'duration',
  default: null,
}
const taskArgument = [
  {
    name: 'id',
    type: 'task id or project#number',
    required: true,
    default: null,
  },
]
const wait = {
  name: 'wait',
  description:
    'Wait for one outcome. Exit: 0 finished, 1 fault or usage, 2 cancelled, 3 needs decision, 4 waiting for a person, 5 timeout.',
  arguments: taskArgument,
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
  arguments: taskArgument,
  options: [...globalOptions, headOption],
  examples: [
    'nigel task verify api#42',
    `nigel task verify api#42 --head e3.12345678:${'ab'.repeat(32)}`,
  ],
  commands: [],
}
const task = {
  name: 'task',
  description: 'Check task progress',
  arguments: [],
  options: globalOptions,
  examples: ['nigel task wait --help'],
  commands: [wait, verify],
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
  commands: [validate, test, task],
}

export function parse(argv: string[]) {
  const flags = new Set<string>()
  const args: string[] = []
  const switches: string[] = []
  let literal = false
  let error: string | undefined
  let timeout: number | undefined
  let head: { cursor: string; hash: string } | undefined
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
  const [value] = args
  if (args.length > current.arguments.length) error ??= 'Too many arguments.'
  else if (current.arguments === taskArgument) {
    if (
      value === undefined
        ? !flags.has('--help') && !flags.has('--version')
        : !isId('tsk', value) && !/^.+#[1-9][0-9]{0,9}$/u.test(value)
    )
      error ??= 'Expected a task id or project#number.'
  } else if (value === '') error ??= 'Expected a directory.'
  const usage = [
    command,
    ...(current.commands.length ? ['[command]'] : []),
    ...current.arguments.map((a) =>
      a.required ? `<${a.name}>` : `[<${a.name}>]`,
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
    id: current.arguments === taskArgument ? value : undefined,
    head,
    timeout,
  }
}
