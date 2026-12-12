// Throwaway compiler for the two three-step factory shapes, not a v1 reader.
import { readFileSync } from 'node:fs'
import { evaluate } from '@marcbachmann/cel-js'
import Ajv from 'ajv/dist/2020.js'
import { parse } from 'yaml'
import { play } from './model.mjs'

export { play }

export function compile(yaml) {
  const {
    process: { start, stages },
  } = parse(yaml, { maxAliasCount: 0 })
  const loop = stages[start]?.loop
  const order = [start]
  while (order.length < Object.keys(stages).length) {
    const following = Object.keys(stages).filter(
      (k) => stages[k].needs === order.at(-1),
    )
    if (following.length !== 1 || order.includes(following[0]))
      throw Error('Expected a linear course')
    order.push(following[0])
  }
  if (
    order.length !== 3 ||
    stages[start].needs ||
    (loop && Object.keys(loop.stages).length !== 1)
  )
    throw Error('Unsupported factory shape')
  if (loop) order[0] = Object.keys(loop.stages)[0]
  const [producer, middle, last] = order
  const source = loop ? loop.stages[producer] : stages[producer]
  const final = stages[last]
  if (
    !source.agent ||
    !stages[middle].agent ||
    !final.run ||
    stages[middle].requires
  )
    throw Error('Expected two agents and one action')
  const check = new Ajv().compile(source.result)
  let field, contract
  const supported = {
    ci_build: ['verdict', 'succeeded'],
    video_render: ['result_available'],
  }
  function requirement(stage, boundary) {
    const entries = Object.entries(stage.requires ?? {})
    if (entries.length !== 1)
      throw Error('This experiment expects one binding per boundary')
    const [name, r] = entries[0]
    const prefix = boundary === 'pass' ? 'result.' : `task.results.${producer}.`
    if (
      !r.from.startsWith(prefix) ||
      r.before !== boundary ||
      Object.hasOwn(source, 'when') ||
      Object.hasOwn(stages[start], 'when')
    )
      throw Error('Unavailable producer or wrong boundary')
    const key = r.from.slice(prefix.length)
    if (
      !/^[a-zA-Z]\w*$/.test(key) ||
      source.result.properties[key]?.type !== 'string' ||
      !source.result.required.includes(key)
    )
      throw Error('Expected a required scalar handle')
    if (field && (key !== field || contract !== r.contract))
      throw Error('Conflicting binding')
    if (
      !Object.hasOwn(supported, r.contract) ||
      !supported[r.contract].includes(r.outcome)
    )
      throw Error('Unsupported evidence')
    field = key
    contract = r.contract
    return { name, outcome: r.outcome }
  }
  const entry = requirement(final, 'start')
  if (entry.outcome === 'verdict')
    throw Error('Expected a strict action prerequisite')
  let verdict
  if (source.requires) {
    const { name, outcome } = requirement(source, 'pass')
    if (
      !loop ||
      outcome !== 'verdict' ||
      source.passes !== `requirements.${name}.passed`
    )
      throw Error('Expected a qualified verdict projection')
    // Compile both boolean inputs with CEL so the offline demo needs no evaluator.
    verdict = [false, true].map((passed) =>
      evaluate(source.passes, { requirements: { [name]: { passed } } }),
    )
  } else if (loop || source.passes) throw Error('Missing verdict binding')
  return {
    yaml,
    order,
    max: loop?.max ?? 1,
    field,
    contract,
    required: entry.outcome,
    verdict,
    check,
  }
}
function example(name) {
  return compile(readFileSync(new URL(`${name}.yaml`, import.meta.url), 'utf8'))
}
export const software = example('software')
export const content = example('content')
