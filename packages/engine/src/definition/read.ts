// Reads a definition folder on disk into the map of files that parsing takes.
// It reads with the file module of Node.js: the file system module of Effect
// is not stable.

import { Buffer, isUtf8 } from 'node:buffer'
import { constants, type Stats } from 'node:fs'
import {
  lstat,
  open,
  opendir,
  readdir,
  readFile,
  realpath,
  stat,
} from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Effect, Schema } from 'effect'
import { definitionLimits, limitPassed } from './limits.ts'
import type { DefinitionFiles } from './parse.ts'
import { Problem } from './problem.ts'

/**
 * A definition folder was refused. `problems` holds what the author can fix:
 * a link that points outside the root, or a limit on the files that the folder
 * passes.
 */
export class DefinitionReadError extends Schema.TaggedError<DefinitionReadError>()(
  'DefinitionReadError',
  {
    message: Schema.String,
    problems: Schema.Array(Problem),
  },
) {}

/**
 * The file system failed while a definition folder was read. `code` is the
 * code of Node.js, such as `ENOENT` for a missing folder or `EACCES` for a
 * missing permission. It is missing when what was thrown has none.
 */
export class DefinitionFolderError extends Schema.TaggedError<DefinitionFolderError>()(
  'DefinitionFolderError',
  {
    code: Schema.optional(Schema.String),
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export interface ReadOptions {
  /**
   * The folder that a link may point into. It is the definition folder itself
   * when none is named.
   */
  readonly root?: string
}

// The entries at the top of a definition folder that are read. `project.yml`
// is read so that parsing can name it when `project.yaml` is missing; parsing
// refuses a file under `processes/`. Every other entry, `tests/` included, is
// left alone.
const topFiles = ['project.yaml', 'project.yml']
const topFolders = [
  'agents',
  'environments',
  'signals',
  'schemas',
  'skills',
  'processes',
]

/**
 * Reads the files of the definition in `dir`, each by its path inside the
 * folder with `/` between the parts. A link is followed when its real target
 * lies inside the root. Reading counts the files and their bytes, and the
 * folders and links that it passes through, while it reads, and it stops at
 * the first limit that the folder passes.
 */
export const readDefinitionDir = Effect.fnUntraced(function* (
  dir: string,
  options: ReadOptions = {},
) {
  const rootNamed = resolve(options.root ?? dir)
  const root = yield* io(rootNamed, () => realpath(rootNamed))
  const top = yield* io(dir, () => realpath(dir))

  const files: Record<string, string> = {}
  const problems: Array<Problem> = []
  const countFile = fileCounter()
  // The folders and links that the walk has passed through.
  let passed = 0

  const refused = (problems: ReadonlyArray<Problem>) =>
    new DefinitionReadError({
      message: `the definition in ${dir} was not read`,
      problems,
    })
  // Reading stops at the first limit that the folder passes.
  const refuse = (limit: Problem) => refused([...problems, limit])

  // Counts one folder or link. Why: the ancestors of a folder stop a link
  // in a circle, but separate links can lead to the same folder again.
  const pass = () =>
    Effect.gen(function* () {
      passed += 1
      if (passed > definitionLimits.foldersAndLinks) {
        return yield* refuse(limitPassed('foldersAndLinks'))
      }
    })

  const readOne = (path: string, real: string, stats: Stats) =>
    Effect.gen(function* () {
      const limit = countFile(path, stats.size)
      if (limit) return yield* refuse(limit)
      files[path] = yield* io(real, () => readFile(real, 'utf8'))
    })

  // Reads the entry at `path` inside the definition. `real` is where it lies
  // on disk, and `folders` holds the real paths of the folders above it, so a
  // link to one of them is not followed in a circle.
  const walk = (
    path: string,
    real: string,
    folders: ReadonlySet<string>,
  ): Effect.Effect<void, DefinitionReadError | DefinitionFolderError> =>
    Effect.gen(function* () {
      const entry = yield* io(real, () => lstat(real))
      if (entry.isSymbolicLink()) {
        yield* pass()
        const target = yield* io(real, () => realpath(real))
        if (!inside(root, target)) {
          problems.push(linkOutside(path, rootNamed))
          return
        }
        return yield* follow(path, target, folders)
      }
      return yield* follow(path, real, folders)
    })

  const follow = (
    path: string,
    real: string,
    folders: ReadonlySet<string>,
  ): Effect.Effect<void, DefinitionReadError | DefinitionFolderError> =>
    Effect.gen(function* () {
      const stats = yield* io(real, () => stat(real))
      if (stats.isFile()) return yield* readOne(path, real, stats)
      if (!stats.isDirectory() || folders.has(real)) return
      yield* pass()
      const names = yield* io(real, () => readdir(real))
      for (const name of names.sort()) {
        yield* walk(
          `${path}/${name}`,
          join(real, name),
          new Set([...folders, real]),
        )
      }
    })

  for (const name of [...topFiles, ...topFolders].sort()) {
    const real = join(top, name)
    if (yield* entryAt(real)) yield* walk(name, real, new Set([top]))
  }

  if (problems.length > 0) return yield* refused(problems)
  return files as DefinitionFiles
})

function entryAt(path: string) {
  return io(path, () =>
    lstat(path).catch((error: unknown) =>
      isMissing(error) ? undefined : Promise.reject(error),
    ),
  )
}

function fileCounter() {
  let count = 0
  let total = 0
  return (path: string, bytes: number) => {
    if (++count > definitionLimits.files) return limitPassed('files')
    if (Buffer.byteLength(path, 'utf8') > definitionLimits.pathBytes)
      return limitPassed('pathBytes', path)
    if (bytes > definitionLimits.fileBytes)
      return limitPassed('fileBytes', path)
    total += bytes
    return total > definitionLimits.totalBytes
      ? limitPassed('totalBytes')
      : undefined
  }
}

// Unlike the definition walk, this walk follows no links, even inside the
// root. Count invalid entries too, before sorting or reporting them.
export const readCaseFiles = Effect.fnUntraced(function* (dir: string) {
  const top = yield* io(dir, () => realpath(dir))
  const folder = join(top, 'tests')
  const files: Record<string, string> = {}
  const problems: Problem[] = []
  const fault = (file: string, code: string, message: string) => {
    problems.push({ file, path: '/', level: 'error', code, message })
  }
  const stats = yield* entryAt(folder)
  if (!stats) {
    fault('tests', 'empty_suite', `no cases found in ${folder}`)
    return { files, problems }
  }
  if (!stats.isDirectory()) {
    fault(
      'tests',
      'case_folder',
      `${folder} must be a directory, not a link or file`,
    )
    return { files, problems }
  }
  const names = yield* io(folder, async () => {
    const names: string[] = []
    for await (const entry of await opendir(folder)) {
      names.push(entry.name)
      if (names.length > definitionLimits.files) break
    }
    return names.sort()
  })
  if (names.length === 0)
    fault('tests', 'empty_suite', `no cases found in ${folder}`)
  if (names.length > definitionLimits.files) {
    fault('tests', 'limit', `case suite: ${limitPassed('files').message}`)
    return { files, problems }
  }
  const countFile = fileCounter()
  for (const name of names) {
    const file = `tests/${name}`
    const real = join(folder, name)
    const entry = yield* entryAt(real)
    if (!entry) {
      fault(file, 'case_file', `the case changed while reading ${folder}`)
      continue
    }
    if (!entry.isFile() || !name.endsWith('.yaml')) {
      fault(file, 'case_file', `only regular .yaml files belong in ${folder}`)
      continue
    }
    const limit = countFile(file, entry.size)
    if (limit) {
      problems.push({ ...limit, file, message: `case suite: ${limit.message}` })
      break
    }
    const bytes = yield* io(real, () => readCase(real, entry, folder, stats))
    if (bytes === undefined)
      fault(file, 'case_file', `the case changed while reading ${folder}`)
    else if (!isUtf8(bytes))
      fault(file, 'case_file', 'A case must be UTF-8 text.')
    else files[file] = bytes.toString('utf8')
  }
  return { files, problems }
})

// Read only the regular file counted by the walk, and at most the bytes
// counted for it. A size change must not turn a prefix into a valid case.
async function readCase(
  path: string,
  entry: Stats,
  folder: string,
  directory: Stats,
) {
  const handle = await open(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch((error: unknown) => {
    if (codeOf(error) === 'ELOOP' || isMissing(error)) return undefined
    throw error
  })
  if (!handle) return undefined
  try {
    const opened = await handle.stat()
    const parent = await lstat(folder)
    if (
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino ||
      opened.size !== entry.size ||
      !parent.isDirectory() ||
      parent.dev !== directory.dev ||
      parent.ino !== directory.ino
    )
      return undefined
    const bytes = Buffer.alloc(entry.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes.subarray(offset))
      if (!bytesRead) return undefined
      offset += bytesRead
    }
    if ((await handle.stat()).size !== entry.size) return undefined
    return bytes
  } finally {
    await handle.close()
  }
}

// Runs one call of the file module. What it throws becomes the error.
function io<A>(
  path: string,
  call: () => Promise<A>,
): Effect.Effect<A, DefinitionFolderError> {
  return Effect.tryPromise({
    try: call,
    catch: (cause) =>
      new DefinitionFolderError({
        code: codeOf(cause),
        message: `${path} could not be read`,
        cause,
      }),
  })
}

// The code that Node.js gives an error of the file system, such as `ENOENT`.
function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : undefined
}

function isMissing(error: unknown): boolean {
  return codeOf(error) === 'ENOENT'
}

function inside(root: string, target: string): boolean {
  const path = relative(root, target)
  return path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)
}

// A link has no position: it is not text that a line could point into.
function linkOutside(file: string, root: string): Problem {
  return {
    level: 'error',
    code: 'link_outside',
    file,
    path: '/',
    message: `the link points outside ${root}; a definition may only link to files inside it`,
  }
}
