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

const options = [
  flag('--help', 'Show help', '-h'),
  flag('--version', 'Show the version', '-V'),
  flag('--json', 'Write one JSON document'),
  flag('--no-color', 'Disable colour'),
]

interface Command {
  name: string
  description: string
  arguments: {
    name: string
    type: string
    required: boolean
    default: string | null
  }[]
  examples: string[]
  commands: Command[]
  options: (ReturnType<typeof flag> | typeof timeoutOption)[]
}

const test = {
  options,
  name: 'test',
  description: 'Run definition cases offline with fake runs',
  arguments: [
    { name: 'dir', type: 'directory', required: false, default: '.nigel' },
  ],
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
const wait = {
  options: [...options, timeoutOption],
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
  examples: ['nigel task wait api#42', 'nigel task wait api#42 --timeout 30s'],
  commands: [],
}
const task = {
  options,
  name: 'task',
  description: 'Check task progress',
  arguments: [],
  examples: ['nigel task wait --help'],
  commands: [wait],
}
const root = {
  options,
  name: '',
  description: 'Work with nigel processes',
  arguments: [],
  examples: ['nigel test --help'],
  commands: [test, task],
}

export function parse(argv: string[]) {
  const flags = new Set<string>()
  const args: string[] = []
  let literal = false
  let error: string | undefined
  let timeout: number | undefined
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
          command += ` ${arg}`
          current = next
        }
      }
    } else if (arg === '--') literal = true
    else {
      const available = current.options
      const option = available.find(
        (o) => o.name === arg || o.aliases.includes(arg),
      )
      if (!option) {
        const hint = didYouMean(
          arg,
          available.flatMap((o) => [o.name, ...o.aliases]),
        )
        error ??= `Unknown option.${hint ? ` ${hint}` : ''}`
      } else {
        if (flags.has(option.name) && !option.repeatable)
          error ??= `Repeated option ${option.name}.`
        flags.add(option.name)
        if (option === timeoutOption) {
          timeout = parseDuration(argv[i + 1] ?? '')
          if (timeout === undefined)
            error ??= 'Expected a duration such as 30s after --timeout.'
          else i++
        }
      }
    }
  }
  const [value] = args
  if (args.length > current.arguments.length) error ??= 'Too many arguments.'
  else if (current === test && value === '') error ??= 'Expected a directory.'
  else if (
    current === wait &&
    (value === undefined
      ? !flags.has('--help') && !flags.has('--version')
      : !isId('tsk', value) && !/^.+#[1-9][0-9]{0,9}$/u.test(value))
  )
    error ??= 'Expected a task id or project#number.'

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
    options: current.options,
    requiredTogether: [],
    examples: current.examples,
    commands: current.commands.map(({ name, description }) => ({
      name,
      description,
    })),
  }
  return {
    flags,
    error,
    help,
    showHelp: current.commands.length > 0 || flags.has('--help'),
    dir: current === test ? (value ?? test.arguments[0]?.default) : undefined,
    waiting: current === wait,
    id: current === wait ? value : undefined,
    timeout,
  }
}
