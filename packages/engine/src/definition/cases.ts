import { Effect, Schema } from 'effect'
import { isStart, processGraph } from './checks/graph.ts'
import {
  checkValue,
  compileSchema,
  type DeclaredSchema,
} from './declared-schema.ts'
import { decodeKeyByKey } from './decode.ts'
import { fileNameForm } from './forms.ts'
import { problemsOf } from './issues.ts'
import { type Partly, parseDefinition, unstorableFile } from './parse.ts'
import { keysIn, positionsIn } from './position.ts'
import { once, type Problem, pointer } from './problem.ts'
import { type ReadOptions, readCaseFiles, readDefinitionDir } from './read.ts'
import { validateParsedDefinition } from './validate.ts'
import { DecisionReason, listOf, mapOf, Text } from './values.ts'
import { quoted } from './words.ts'
import { readYaml } from './yaml.ts'

const CaseFile = Schema.Struct({
  task: Schema.Struct({
    title: Text,
    body: Text.pipe(Schema.withDecodingDefaultKey(Effect.succeed(''))),
    labels: listOf(Text),
    start: Schema.optionalKey(Text),
  }),
  stages: mapOf(Schema.Array(Schema.Record(Text, Schema.Json))),
  expect: Schema.Struct({
    path: Schema.Array(Text),
    state: Schema.Literals(['finished', 'waiting', 'needs_decision']),
    stage: Schema.optionalKey(Text),
    reason: Schema.optionalKey(DecisionReason),
  }),
}).annotate({ place: 'a case' })

export type DefinitionCase = typeof CaseFile.Type & { readonly name: string }

// Only a complete suite gives the caller cases to run. Keep the files to
// apply separate from the examples, and check both against the same graph.
export const checkSuite = Effect.fnUntraced(function* (
  dir: string,
  options: ReadOptions = {},
) {
  const problems: Problem[] = []
  const files = yield* readDefinitionDir(dir, options).pipe(
    Effect.catchTag('DefinitionReadError', (error) => {
      problems.push(...error.problems)
      return Effect.void
    }),
  )
  const parsed = files && parseDefinition(files)
  if (parsed) problems.push(...validateParsedDefinition(parsed).problems)
  const graph = parsed && processGraph(parsed.read)
  const source = yield* readCaseFiles(dir)
  problems.push(...source.problems)
  const cases: DefinitionCase[] = []
  const schemas = new Map<string, DeclaredSchema | undefined>()
  for (const [file, text] of Object.entries(source.files)) {
    const name = file.slice('tests/'.length, -'.yaml'.length)
    problems.push(...fileNameForm(file, name))
    const unstorable = unstorableFile(file, text)
    if (unstorable) {
      problems.push(unstorable)
      continue
    }
    const yaml = readYaml(file, text)
    problems.push(...yaml.problems)
    if (yaml.value === undefined) continue
    const documents = new Map([[file, yaml.parsed]])
    const position = positionsIn(source.files, documents)
    const decoded = decodeKeyByKey(
      CaseFile,
      yaml.value,
      new Map(),
      new Set(yaml.unread.map(pointer)),
    )
    for (const issue of decoded.issues) {
      for (const problem of problemsOf(file, issue)) {
        problems.push({ ...problem, ...position(file, problem.path) })
      }
    }
    const value = decoded.value as Partly<typeof CaseFile.Type> | undefined
    if (!value) continue
    const fault = (path: string, code: string, message: string) => {
      problems.push({
        level: 'error',
        file,
        path,
        code,
        message,
        ...position(file, path),
      })
    }
    const start = value.task?.start
    if (graph && start !== undefined && !graph.mayStandUnread(start)) {
      const stage = graph.stage(start)
      if (!stage || !isStart(stage))
        fault(
          '/task/start',
          'case_start',
          `${quoted(start)} is no start of the process`,
        )
    }
    const stageAt = (key: string, path: string) => {
      if (!graph) return undefined
      const stage = graph.stage(key)?.stage
      if (!stage && !graph.mayStandUnread(key))
        fault(path, 'unknown_stage', `no stage is named ${quoted(key)}`)
      return stage
    }
    // A script that is not a list still has a name to check.
    const names = value.stages
      ? keysIn(source.files, documents)(file, '/stages')
      : []
    for (const key of names) {
      const path = pointer(['stages', key])
      const stage = stageAt(key, path)
      if (!stage) continue
      if (stage.kind !== 'agent') {
        if (stage.kind !== undefined)
          fault(
            path,
            'case_kind',
            `only agent stages take scripted results; ${quoted(key)} is a ${stage.kind} stage`,
          )
        continue
      }
      const entries = value.stages?.[key]
      if (!stage.result || !Array.isArray(entries)) continue
      if (!schemas.has(key))
        schemas.set(key, compileSchema(stage.result).schema)
      const schema = schemas.get(key)
      if (!schema) continue
      entries.forEach((entry, index) => {
        if (entry === undefined) return
        const mismatch = checkValue(schema, entry)
        if (mismatch)
          fault(
            `${path}/${index}${mismatch.path === '/' ? '' : mismatch.path}`,
            'case_result',
            mismatch.message,
          )
      })
    }
    const expect = value.expect
    if (expect?.state !== undefined) {
      const unread = new Set([...yaml.unread, ...decoded.unread].map(pointer))
      for (const key of ['stage', 'reason'] as const) {
        const path = `/expect/${key}`
        if (unread.has(path)) continue
        const required =
          key === 'stage'
            ? expect.state !== 'finished'
            : expect.state === 'needs_decision'
        if (required !== (expect[key] !== undefined)) {
          fault(
            path,
            'case_expect',
            `${expect.state} ${required ? 'requires' : 'does not take'} ${key}`,
          )
        }
      }
    }
    expect?.path?.forEach((key, index) => {
      if (key !== undefined) stageAt(key, `/expect/path/${index}`)
    })
    if (expect?.stage !== undefined) {
      const kind = stageAt(expect.stage, '/expect/stage')?.kind
      if (
        expect.state === 'waiting' &&
        kind !== undefined &&
        kind !== 'approval' &&
        kind !== 'signal'
      ) {
        fault(
          '/expect/stage',
          'case_kind',
          `waiting requires a gate; ${quoted(expect.stage)} is not a gate`,
        )
      }
    }
    cases.push({ name, ...(decoded.value as typeof CaseFile.Type) })
  }
  cases.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const suite =
    !files || problems.some((p) => p.level === 'error')
      ? undefined
      : { files, cases }
  return { problems: once(problems), suite }
})
