import { describe, expect, test } from 'vitest'
import { processGraph } from '../../src/definition/checks/graph.ts'
import { parseDefinition } from '../../src/definition/parse.ts'
import { changed } from '../helpers/changed.ts'

// The graph of the process, as later checks ask it which stage needs which
// for a read.

describe('needsForRead', () => {
  test('answers for two stages of one loop when the level of the loop is not checked', async () => {
    // `merged` needs a stage that does not exist, so the order of the top
    // of the process is not known. The order inside `build` is.
    const { read } = parseDefinition(
      await changed('project.yaml', 'needs: build\n', 'needs: buld\n'),
    )
    const graph = processGraph(read)
    const implement = graph.stage('implement')
    const check = graph.stage('check')
    if (implement === undefined || check === undefined) {
      throw new Error('the example has no implement or no check')
    }
    expect(graph.needsForRead(check, implement)).toBe(true)
    expect(graph.needsForRead(implement, check)).toBe(false)
  })
})
