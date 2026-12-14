import { didYouMean } from '../definition/words.ts'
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

const test = {
  name: 'test',
  description: 'Run definition cases offline with fake runs',
  arguments: [
    { name: 'dir', type: 'directory', required: false, default: '.nigel' },
  ],
  examples: ['nigel test', 'nigel test ./example'],
  commands: [],
}
const root = {
  name: '',
  description: 'Work with nigel processes',
  arguments: [],
  examples: ['nigel test --help'],
  commands: [test],
}

export function parse(argv: string[]) {
  const flags = new Set<string>()
  const args: string[] = []
  let literal = false
  let error: string | undefined
  for (const arg of argv) {
    if (literal || !arg.startsWith('-') || arg === '-') args.push(arg)
    else if (arg === '--') literal = true
    else {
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
  }
  const [name, dir] = args
  const current = root.commands.find((c) => c.name === name) ?? root
  if (name !== undefined && current === root) {
    const hint = didYouMean(
      name,
      root.commands.map((c) => c.name),
    )
    error ??= `Unknown command.${hint ? ` ${hint}` : ''}`
  } else if (args.length > 1 + current.arguments.length)
    error ??= 'Too many arguments.'
  else if (dir === '') error ??= 'Expected a directory.'

  const command =
    current === root ? release.name : `${release.name} ${current.name}`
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
    flags,
    error,
    help,
    showHelp: current.commands.length > 0 || flags.has('--help'),
    dir: dir ?? current.arguments[0]?.default,
  }
}
