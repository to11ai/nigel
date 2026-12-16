import { pathFault } from '../file-path.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { processGraph } from './graph.ts'

// One problem per repeated path, at the first repeat, naming every item.
export const files: CrossCheck = ({ read }) => {
  const problems: Problem[] = []
  for (const [name, agent] of Object.entries(read.agents)) {
    for (const [index, rule] of (agent.permissions ?? []).entries()) {
      if (!rule?.workspace) continue
      const file = `agents/${name}.md`
      const path = `/permissions/${index}`
      if (rule.kind !== undefined && rule.kind !== 'edit') {
        problems.push({
          level: 'error',
          code: 'workspace_edit',
          file,
          path: `${path}/kind`,
          message: 'Only an edit rule may set workspace: true.',
        })
      }
      if (rule.match === undefined) continue
      const fault = pathFault(rule.match)
      if (fault || /[*?[\]{}]/u.test(rule.match)) {
        problems.push({
          level: 'error',
          code: 'workspace_edit',
          file,
          path: `${path}/match`,
          message:
            fault?.message ?? 'Use one exact workspace path without wildcards.',
        })
      }
    }
  }
  const graph = processGraph(read)
  for (const reader of graph.stages) {
    const { stage, path } = reader
    const selectors =
      stage.kind === 'approval'
        ? stage.approval?.files
        : stage.kind === 'agent' || stage.kind === 'run'
          ? stage.files
          : undefined
    const at = stage.kind === 'approval' ? `${path}/approval` : path
    for (const [index, item] of (selectors ?? []).entries()) {
      if (typeof item === 'object' && 'approved_by' in item) {
        const name = item.approved_by
        if (name === undefined) continue
        const gate = graph.stage(name)
        if (gate === undefined && graph.mayStandUnread(name)) continue
        if (
          gate?.stage.kind !== 'approval' ||
          !gate.stage.approval?.files ||
          graph.needsForRead(reader, gate) === false
        ) {
          problems.push({
            level: 'error',
            code: 'file_selector',
            file: 'project.yaml',
            path: `${at}/files/${index}/approved_by`,
            message: `${quoted(reader.name)} must follow an approval with files named ${quoted(name)}`,
          })
        }
        continue
      }
      const selector =
        typeof item === 'string'
          ? item
          : item && 'path' in item
            ? item.path
            : undefined
      if (selector === undefined) continue
      const fault = pathFault(selector)
      if (
        fault ||
        /[?[\]{}$`]|^!/u.test(selector) ||
        selector.split('/').some((part) => part !== '**' && part.includes('**'))
      ) {
        problems.push({
          level: 'error',
          code: 'file_selector',
          file: 'project.yaml',
          path: `${at}/files/${index}${typeof item === 'string' ? '' : '/path'}`,
          message:
            fault?.message ??
            'Use a task path with * within a component or ** as a whole component. No shell expansions or exclusions.',
        })
      }
    }
    if (stage.kind !== 'agent' && stage.kind !== 'run') continue
    const places = new Map<string, number[]>()
    for (const [index, artifact] of (stage.artifacts ?? []).entries()) {
      if (artifact?.kind !== 'file' || artifact.file === undefined) continue
      const fault = pathFault(artifact.file)
      if (fault !== undefined) {
        problems.push({
          level: 'error',
          code: 'file_path',
          file: 'project.yaml',
          path: `${path}/artifacts/${index}/file`,
          message: fault.message,
        })
      }
      const indices = places.get(artifact.file) ?? []
      indices.push(index)
      places.set(artifact.file, indices)
    }
    for (const [name, indices] of places) {
      if (indices.length < 2) continue
      const items = listed(
        indices.map((index) => String(index + 1)),
        'and',
      )
      problems.push({
        level: 'error',
        code: 'file_twice',
        file: 'project.yaml',
        path: `${path}/artifacts/${indices[1]}/file`,
        message: `a stage declares each file once; ${quoted(name)} stands in items ${items} of artifacts`,
      })
    }
  }
  return problems
}
