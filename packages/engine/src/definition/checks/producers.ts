import { reachOf } from '../expression.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { processGraph } from './graph.ts'
import { expressionNames } from './names.ts'

export const producers: CrossCheck = ({ read }) => {
  const graph = processGraph(read)
  const selections = new Map<string, Set<string>>()
  const problems: Array<Problem> = []
  const invalid = (path: string, message: string) => {
    problems.push({
      level: 'error',
      code: 'invalid_reads',
      file: 'project.yaml',
      path,
      message,
    })
  }
  for (const { stage, path } of graph.stages) {
    const names = read.readsAt(path)
    if (names === undefined || stage.kind === undefined) continue
    const at = `${path}/reads`
    if (stage.kind !== 'agent') {
      invalid(at, 'only an agent stage can declare "reads"')
      continue
    }
    if (!Array.isArray(names)) {
      invalid(at, '"reads" takes a list of stage names')
      continue
    }
    const selected = new Set<string>()
    selections.set(path, selected)
    for (const [index, name] of names.entries()) {
      const item = `${at}/${index}`
      if (typeof name !== 'string') {
        invalid(item, 'each producer name must be text')
        continue
      }
      const producer = graph.stage(name)
      if (producer === undefined && !graph.mayStandUnread(name)) {
        invalid(item, `no stage has the name ${quoted(name)}`)
      } else if (producer?.stage.kind === 'loop') {
        invalid(item, `the loop ${quoted(name)} has no result of its own`)
      } else if (producer !== undefined) {
        selected.add(name)
      }
    }
  }
  if (selections.size === 0) return problems
  // Count once: a dynamic name reaches every producer, even in a process
  // with many such expressions. Only distinct producer names enter a set.
  const producerCount = graph.stages.filter(
    ({ stage }) => stage.kind !== 'loop',
  ).length
  for (const { key, path, stage, reads } of expressionNames(read).expressions) {
    if (key !== 'with') continue
    const selected = selections.get(stage.path)
    if (selected === undefined || selected.size === producerCount) continue
    const hidden = new Set<string>()
    let all = false
    for (const each of reads) {
      const results = reachOf(each)?.results
      if (results === 'all') {
        all = true
        break
      }
      if (
        typeof results === 'object' &&
        each.stage !== undefined &&
        !selected.has(results.stage)
      ) {
        hidden.add(results.stage)
      }
    }
    if (!all && hidden.size === 0) continue
    problems.push({
      level: 'error',
      code: 'undeclared_read',
      file: 'project.yaml',
      path,
      message: all
        ? `this value of "with" can read every result, but ${quoted(stage.name)} does not select every producer`
        : `this value of "with" reads ${listed([...hidden].map(quoted), 'and')} outside the producers that ${quoted(stage.name)} selects`,
    })
  }
  return problems
}
