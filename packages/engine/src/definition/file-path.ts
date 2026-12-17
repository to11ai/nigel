import { eventLimits } from './limits.ts'
import { quoted } from './words.ts'

/** A file cannot also be a directory for another input. */
export function validDestinations(files: readonly { path: string }[]) {
  const paths = new Set(files.map((file) => file.path))
  if (paths.size !== files.length) return false
  for (const path of paths) {
    if (destinationFault(path, paths)) return false
  }
  return true
}

export function destinationFault(path: string, paths: ReadonlySet<string>) {
  const fault = pathFault(path)
  if (fault) return fault
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
    const parent = path.slice(0, i)
    if (paths.has(parent))
      return {
        message: `${quoted(parent)} is already an input file and cannot be a directory.`,
      }
  }
  return undefined
}

// The first rule that a path breaks. Why no `.` either: `out/./a` would
// name the file of `out/a` a second time. Why no `\` or drive letter:
// Windows would read `..\a` or `C:/a` outside the workspace.
export function pathFault(path: string) {
  if (/[\\\p{Cc}]/u.test(path)) {
    return { message: 'The path holds no \\ and no control character.' }
  }
  if (/^[A-Za-z]:/u.test(path)) {
    return {
      message:
        'The path does not start with a drive letter and a colon, such as C:.',
    }
  }
  if (path.startsWith('/')) {
    return {
      message:
        'The path is relative to the workspace: it does not start with /.',
    }
  }
  const parts = path.split('/')
  if (parts.includes('..')) return { message: 'The path holds no part `..`.' }
  if (parts.includes('.')) return { message: 'The path holds no part `.`.' }
  if (parts.includes('')) {
    return {
      message:
        'The path holds no empty part: no two / in a row and no / at its end.',
    }
  }
  const { pathBytes } = eventLimits
  if (Buffer.byteLength(path, 'utf8') > pathBytes) {
    return {
      limit: true,
      message: `A path holds at most ${pathBytes} bytes, counted in its UTF-8 form.`,
    }
  }
  return undefined
}
