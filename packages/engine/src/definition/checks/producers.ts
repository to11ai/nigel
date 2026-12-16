import { type ExpressionRead, reachOf } from '../expression.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { processGraph } from './graph.ts'
import { expressionNames } from './names.ts'

// Used for an incomplete selection, both at validation and after a
// recovery policy narrows it. A dynamic name can reach every result.
export function hiddenResults(
  reads: readonly ExpressionRead[],
  selected: ReadonlySet<string>,
) {
  const hidden = new Set<string>()
  for (const each of reads) {
    const results = reachOf(each)?.results
    if (results === 'all') return 'all'
    if (typeof results === 'object' && !selected.has(results.stage))
      hidden.add(results.stage)
  }
  return hidden.size ? hidden : undefined
}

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
    if (stage.kind !== 'agent' || stage.reads === undefined) continue
    const at = `${path}/reads`
    const selected = new Set<string>()
    // A discarded item leaves the selection unknown, not one producer shorter.
    if (!stage.reads.includes(undefined)) selections.set(path, selected)
    for (const [index, name] of stage.reads.entries()) {
      const item = `${at}/${index}`
      if (name === undefined) continue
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
    const hidden = hiddenResults(reads, selected)
    if (!hidden) continue
    // An unknown result already has its own diagnostic.
    if (hidden !== 'all') {
      for (const name of hidden) if (!graph.stage(name)) hidden.delete(name)
      if (!hidden.size) continue
    }
    problems.push({
      level: 'error',
      code: 'undeclared_read',
      file: 'project.yaml',
      path,
      message:
        hidden === 'all'
          ? `this value of "with" can read every result, but ${quoted(stage.name)} does not select every producer`
          : `this value of "with" reads ${listed([...hidden].map(quoted), 'and')} outside the producers that ${quoted(stage.name)} selects`,
    })
  }
  return problems
}
