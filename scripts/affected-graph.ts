import { globSync, readFileSync } from 'node:fs'
import { posix, sep } from 'node:path'
import { importsOf } from '../packages/engine/test/guards/source.ts'

export const engine = 'packages/engine'

export function affected(changed: string[]) {
  const files = globSync(['src/**/*.ts', 'test/**/*.ts', 'src/**/*.mjs'], {
    cwd: engine,
  }).map((file) => file.split(sep).join('/'))
  return graph(changed, files, (file) =>
    readFileSync(`${engine}/${file}`, 'utf8'),
  )
}

export function graph(
  changed: string[],
  names: string[],
  read: (file: string) => string,
) {
  const distance = new Map<string, number>()
  const files = new Set(names.sort())
  const tests = [...files]
    .filter((file) => file.startsWith('test/') && file.endsWith('.test.ts'))
    .sort()
  const broaden: string[] = []
  const reverse = new Map<string, string[]>()
  for (const file of files) {
    const text = read(file)
    if (
      changed.length &&
      !file.startsWith('test/guards/') &&
      /\bimport\s*\((?!\s*['"][^'"]+['"]\s*\))/.test(text)
    )
      broaden.push(`Unresolved dynamic import: ${file}`)
    for (const { specifier } of importsOf(text)) {
      if (!specifier.startsWith('.')) continue
      const dependency = posix.join(posix.dirname(file), specifier)
      const users = reverse.get(dependency) ?? []
      users.push(file)
      reverse.set(dependency, users)
    }
  }

  const paths: Record<string, string[]> = {}
  for (const edit of changed) {
    const start = edit.slice(engine.length + 1)
    if (
      !edit.startsWith(`${engine}/`) ||
      !files.has(start) ||
      start.startsWith('test/setup/') ||
      start.startsWith('test/fixtures/') ||
      start.startsWith('src/store/migrations/')
    ) {
      broaden.push(`Shared, missing or unknown input: ${edit}`)
      continue
    }
    const seen = new Map([[start, [start]]])
    for (const [file, path] of seen) {
      if (path.length < (distance.get(file) ?? Infinity))
        distance.set(file, path.length)
      for (const user of reverse.get(file) ?? []) {
        if (!seen.has(user)) seen.set(user, [...path, user])
      }
    }
    const affected = tests.filter((test) => seen.has(test))
    if (!affected.length) broaden.push(`No importing test: ${edit}`)
    for (const test of affected) {
      const path = seen.get(test) ?? []
      if (path.length < (paths[test]?.length ?? Infinity)) paths[test] = path
    }
  }
  // Guards read files directly, including modules they never import.
  const selected = tests.filter(
    (test) =>
      broaden.length ||
      paths[test] ||
      (changed.length && test.startsWith('test/guards/')),
  )
  const nearest = (a: string, b: string) =>
    (distance.get(a) ?? Infinity) - (distance.get(b) ?? Infinity)
  const callers = [...files]
    .filter((file) => (distance.get(file) ?? 0) > 1 && !paths[file])
    .sort(nearest)
  return {
    tests,
    paths,
    broaden,
    selected,
    callers,
    rankedTests: [...selected].sort(nearest),
  }
}
