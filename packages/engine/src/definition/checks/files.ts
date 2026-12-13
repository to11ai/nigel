import { pathFault } from '../file-path.ts'
import type { Problem } from '../problem.ts'
import { listed, quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'
import { everyStage } from './stages.ts'

// One problem per repeated path, at the first repeat, naming every item.
export const files: CrossCheck = ({ read }) => {
  const problems: Problem[] = []
  for (const { stage, path } of everyStage(read.project)) {
    if (stage.kind !== 'agent' && stage.kind !== 'run') continue
    for (const [index, item] of (stage.files ?? []).entries()) {
      const selector = typeof item === 'string' ? item : item?.path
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
          path: `${path}/files/${index}${typeof item === 'string' ? '' : '/path'}`,
          message:
            fault?.message ??
            'Use a task path with * within a component or ** as a whole component. No shell expansions or exclusions.',
        })
      }
    }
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
