import { Effect, Schema, SchemaIssue } from 'effect'
import { failureReasons } from '../runs/reasons.ts'
import { formErrors } from '../runs/result-form.ts'
import { defaults } from '../store/defaults.ts'
import { isStart, processGraph } from './checks/graph.ts'
import {
  checkValue,
  compileSchema,
  type DeclaredSchema,
} from './declared-schema.ts'
import { decodeKeyByKey } from './decode.ts'
import { destinationFault, pathFault } from './file-path.ts'
import { fileNameForm } from './forms.ts'
import { problemsOf } from './issues.ts'
import { type Partly, parseDefinition, unstorableFile } from './parse.ts'
import { keysIn, positionsIn } from './position.ts'
import { appendProblems, once, type Problem, pointer } from './problem.ts'
import { type ReadOptions, readCaseFiles, readDefinitionDir } from './read.ts'
import { type Deployment, validateParsedDefinition } from './validate.ts'
import { DecisionReason, listOf, mapOf, Text } from './values.ts'
import { quoted } from './words.ts'
import { readYaml } from './yaml.ts'

const terminalFailure = Schema.Literals(
  failureReasons.filter(
    (reason) =>
      reason !== 'could_not_run' && reason !== 'reported_could_not_run',
  ),
)

const CaseFile = Schema.Struct({
  task: Schema.Struct({
    title: Text.annotate({ description: 'The title of the example task.' }),
    body: Text.annotate({
      description: 'The task body. Defaults to empty text.',
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(''))),
    labels: listOf(Text).pipe(
      Schema.annotateEncoded({
        description: 'Task labels. Defaults to an empty list.',
      }),
    ),
    start: Schema.optionalKey(
      Text.annotate({
        description: 'A legal start instead of the process default.',
      }),
    ),
    files: Schema.optionalKey(
      Schema.Record(Text, Text).annotate({
        description: 'Initial task paths mapped to inline UTF-8 text.',
      }),
    ),
  }).annotate({ description: 'The task the test person creates.' }),
  stages: mapOf(
    Schema.Array(
      Schema.Union([Schema.Record(Text, Schema.Json), terminalFailure]),
    ),
  ),
  outputs: Schema.optionalKey(
    Schema.Record(Text, Schema.Array(Schema.Record(Text, Text))).annotate({
      description:
        'For each producing stage, one map of workspace paths to inline text per entry.',
    }),
  ),
  // The definition selects the schema for each answer.
  gates: mapOf(Schema.Unknown),
  expect: Schema.Struct({
    path: Schema.Array(Text),
    state: Schema.Literals(['finished', 'waiting', 'needs_decision']),
    stage: Schema.optionalKey(Text),
    reason: Schema.optionalKey(DecisionReason),
  }),
}).annotate({ place: 'a case' })

const ActionEntry = Schema.Struct({
  exit_code: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: 255 }),
  ).annotate({ description: 'The exit code of the action.' }),
  result: Schema.optionalKey(
    Schema.Record(Text, Schema.Json).annotate({
      description: 'The result file without ok or exit_code.',
    }),
  ),
}).annotate({ place: 'an action entry' })
const actionEntry = Schema.decodeUnknownResult(ActionEntry, {
  errors: 'all',
  onExcessProperty: 'error',
})

const answerForms = {
  approval: Schema.Literals(['approve', 'reject']),
  signal: Schema.Struct({
    payload: Schema.Json.annotate({
      description: 'The value sent to the signal gate.',
    }),
  }).annotate({
    place: 'a signal answer',
  }),
}
type Answer = (typeof answerForms)[keyof typeof answerForms]['Type']
type InlineFiles = readonly (readonly [path: string, text: string])[]
export type DefinitionCase = Omit<
  typeof CaseFile.Type,
  'task' | 'gates' | 'outputs'
> & {
  readonly name: string
  readonly task: Omit<typeof CaseFile.Type.task, 'files'> & {
    readonly files?: InlineFiles
  }
  readonly outputs?: Readonly<Record<string, readonly InlineFiles[]>>
  readonly gates: Readonly<Record<string, readonly Answer[]>>
}

// An editor has no process graph to select the script for a stage or gate.
// Show the alternatives together. The reader checks each against its stage.
const path = CaseFile.fields.expect.fields.path.annotate({
  description: 'The stages entered in order, including loops and gates.',
})
const stage = Text.annotate({
  description: 'The stage responsible for the stop.',
})
const state = (name: typeof CaseFile.Type.expect.state) =>
  Schema.Literal(name).annotate({
    description: 'The state at which the task stops.',
  })
export const WrittenCaseFile = Schema.Struct({
  ...CaseFile.fields,
  stages: mapOf(
    Schema.Array(
      Schema.Union([
        ActionEntry,
        Schema.Record(Text, Schema.Json),
        terminalFailure,
      ]),
    ),
  ).pipe(
    Schema.annotateEncoded({
      description:
        'Agent results, action responses or terminal failures in entry order for each stage.',
    }),
  ),
  gates: mapOf(
    Schema.Union([
      answerForms.approval,
      Schema.Array(answerForms.approval),
      answerForms.signal,
      Schema.Array(answerForms.signal),
    ]),
  ).pipe(
    Schema.annotateEncoded({
      description:
        'One answer or a list of answers in opening order for each gate.',
    }),
  ),
  expect: Schema.Union([
    Schema.Struct({ path, state: state('finished') }),
    Schema.Struct({ path, state: state('waiting'), stage }),
    Schema.Struct({
      path,
      state: state('needs_decision'),
      stage,
      reason: DecisionReason.annotate({
        description: 'Why the task needs a decision.',
      }).check(
        Schema.isPattern(
          new RegExp(
            `^(?:[^:]+|run_failed:(?:${terminalFailure.literals.join('|')}))$`,
            'u',
          ),
        ),
      ),
    }),
  ]).annotate({ description: 'The expected path and stop.' }),
})

// Only a complete suite gives the caller cases to run. Keep the files to
// apply separate from the examples, and check both against the same graph.
export const checkSuite = Effect.fnUntraced(function* (
  dir: string,
  options: ReadOptions &
    Pick<Deployment, 'subAgents'> & { realActions?: boolean } = {},
) {
  const problems: Problem[] = []
  const files = yield* readDefinitionDir(dir, options).pipe(
    Effect.catchTag('DefinitionReadError', (error) => {
      appendProblems(problems, error.problems)
      return Effect.void
    }),
  )
  const parsed = files && parseDefinition(files)
  if (parsed)
    appendProblems(problems, validateParsedDefinition(parsed, options).problems)
  const graph = parsed && processGraph(parsed.read)
  if (options.realActions && parsed?.definition && graph) {
    for (const { stage, path } of graph.stages) {
      if (
        stage.kind !== 'run' ||
        stage.secrets?.length ||
        stage.could_not_run !== undefined
      )
        problems.push({
          level: 'error',
          file: 'project.yaml',
          path,
          code: 'case_action',
          message:
            '--real-actions requires only action stages without secrets or could_not_run',
          ...parsed.read.positionOf('project.yaml', path),
        })
    }
    for (const [name, env] of Object.entries(parsed.definition.environments)) {
      if (
        env.sandbox !== 'local' ||
        env.image !== undefined ||
        env.setup.length ||
        env.start.length ||
        env.secrets.length
      )
        problems.push({
          level: 'error',
          file: `environments/${name}.yaml`,
          path: '/',
          line: 1,
          column: 1,
          code: 'case_action',
          message:
            '--real-actions requires sandbox: local without image, setup, start or secrets',
        })
    }
  }
  const source = yield* readCaseFiles(dir)
  appendProblems(problems, source.problems)
  const cases: DefinitionCase[] = []
  const schemas = new Map<string, DeclaredSchema | undefined>()
  for (const [file, text] of Object.entries(source.files)) {
    const name = file.slice('tests/'.length, -'.yaml'.length)
    for (const problem of fileNameForm(file, name)) {
      problems.push({ ...problem, line: 1, column: 1 })
    }
    const unstorable = unstorableFile(file, text)
    if (unstorable) {
      problems.push(unstorable)
      continue
    }
    const yaml = readYaml(file, text)
    appendProblems(problems, yaml.problems)
    if (yaml.value === undefined) continue
    const documents = new Map([[file, yaml.parsed]])
    const position = positionsIn(source.files, documents)
    const decoded = decodeKeyByKey(
      CaseFile,
      yaml.value,
      new Map(),
      new Set(yaml.unread.map(pointer)),
    )
    const report = (issue: SchemaIssue.Issue) => {
      for (const problem of problemsOf(file, issue)) {
        problems.push({ ...problem, ...position(file, problem.path) })
      }
    }
    for (const issue of decoded.issues) report(issue)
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
      // An unread dependency leaves a top-level start undecided. A stage
      // inside a loop cannot be a start whatever it needs.
      const undecided = stage?.loops.length === 0 && stage.needs === undefined
      if (!stage || (!undecided && !isStart(stage)))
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
    const keys = keysIn(source.files, documents)
    const inputs: [string, string][] = []
    if (value.task?.files) {
      const paths = new Set(keys(file, '/task/files'))
      if (paths.size > defaults.tools.paths)
        fault(
          '/task/files',
          'limit',
          `A task holds at most ${defaults.tools.paths} file paths.`,
        )
      for (const path of paths) {
        const problem = destinationFault(path, paths)
        if (problem)
          fault(pointer(['task', 'files', path]), 'file_path', problem.message)
        const text = value.task.files[path]
        if (typeof text === 'string') inputs.push([path, text])
      }
    }
    // A script that is not a list still has a name to check.
    const names = value.stages ? keys(file, '/stages') : []
    const producers = new Set(value.outputs ? keys(file, '/outputs') : [])
    const outputs = new Map(Object.entries(value.outputs ?? {}))
    const ordered = new Map<string, InlineFiles[]>()
    const scripts = new Map(Object.entries(value.stages ?? {}))
    if (options.realActions && graph && scripts.size !== graph.stages.length)
      fault(
        '/stages',
        'case_action',
        '--real-actions requires an expected result for every action',
      )
    const unread = new Set([...yaml.unread, ...decoded.unread].map(pointer))
    for (const key of new Set([...producers, ...names])) {
      const path = pointer(['outputs', key])
      const stage = producers.has(key)
        ? stageAt(key, path)
        : graph?.stage(key)?.stage
      const declared = new Set<string>()
      if (stage?.kind === 'agent' || stage?.kind === 'run') {
        for (const item of stage.artifacts ?? [])
          if (item?.kind === 'file' && item.file !== undefined)
            declared.add(item.file)
      }
      if (producers.has(key) && stage?.kind && !declared.size)
        fault(path, 'case_kind', `${quoted(key)} declares no file artifacts`)
      const entries = outputs.get(key)
      const script = pointer(['stages', key])
      const count = scripts.get(key)?.length ?? 0
      if (
        declared.size &&
        (entries?.length ?? 0) !== count &&
        !['/outputs', path, '/stages', script].some((at) => unread.has(at))
      )
        fault(
          entries ? path : script,
          'case_outputs',
          `${quoted(key)} needs one output map per entry; expected ${count}, got ${entries?.length ?? 0}`,
        )
      if (!entries) continue
      const maps = entries.map((entry, index) => {
        const writes: [string, string][] = []
        if (!entry) return writes
        // Why use the source order: object enumeration puts integer keys first.
        for (const name of keys(file, `${path}/${index}`)) {
          const at = pointer(['outputs', key, String(index), name])
          const problem = pathFault(name)
          if (problem) fault(at, 'file_path', problem.message)
          else if (declared.size && !declared.has(name))
            fault(
              at,
              'case_outputs',
              `${quoted(key)} does not declare ${quoted(name)}`,
            )
          const text = entry[name]
          if (typeof text === 'string') writes.push([name, text])
        }
        return writes
      })
      ordered.set(key, maps)
    }
    for (const key of names) {
      const path = pointer(['stages', key])
      const stage = stageAt(key, path)
      if (!stage) continue
      if (stage.kind !== 'agent' && stage.kind !== 'run') {
        if (stage.kind !== undefined)
          fault(
            path,
            'case_kind',
            `only agent and action stages take scripted results; ${quoted(key)} is a ${stage.kind} stage`,
          )
        continue
      }
      const entries = scripts.get(key)
      if (!Array.isArray(entries)) continue
      if (
        options.realActions &&
        stage.kind === 'run' &&
        (entries.length !== 1 || entries[0]?.exit_code !== 0)
      )
        fault(
          path,
          'case_action',
          `--real-actions requires one expected successful exit for ${quoted(key)}`,
        )
      if (stage.result && !schemas.has(key)) {
        // A schema can compile even when it exceeds a limit. The definition
        // reports the fault; no case value should run through that schema.
        const { schema, findings } = compileSchema(stage.result)
        schemas.set(
          key,
          findings.some((f) => f.level === 'error') ? undefined : schema,
        )
      }
      const schema = schemas.get(key)
      const checkResult = Effect.fnUntraced(function* (
        at: string,
        result: Readonly<Record<string, Schema.Json>>,
        exit_code?: number,
      ) {
        const ok = exit_code === undefined || exit_code === 0
        const submitted =
          exit_code === undefined ? result : { ...result, ok, exit_code }
        const [form] = yield* formErrors(submitted, 'you push')
        const mismatch = form ?? (ok && schema && checkValue(schema, result))
        if (mismatch)
          fault(
            `${at}${mismatch.path === '/' ? '' : mismatch.path}`,
            'case_result',
            mismatch.message,
          )
      })
      for (const [index, entry] of entries.entries()) {
        if (entry === undefined || typeof entry === 'string') continue
        const at = `${path}/${index}`
        if (stage.kind !== 'run') {
          yield* checkResult(at, entry)
          continue
        }
        const action = actionEntry(entry)
        if (action._tag === 'Failure') {
          const issue = new SchemaIssue.Pointer(
            ['stages', key, index],
            action.failure.issue,
          )
          for (const problem of problemsOf(file, issue))
            problems.push({ ...problem, ...position(file, problem.path) })
          continue
        }
        const { exit_code, result = {} } = action.success
        if (exit_code === stage.could_not_run)
          fault(
            `${at}/exit_code`,
            'case_result',
            'this exit code asks the engine to retry the action',
          )
        for (const name of ['ok', 'exit_code']) {
          if (Object.hasOwn(result, name))
            fault(
              `${at}/result/${name}`,
              'case_result',
              `the runner sets ${name}`,
            )
        }
        yield* checkResult(`${at}/result`, result, exit_code)
      }
    }
    const gates = new Map<string, Answer[]>()
    for (const [key, script] of Object.entries(value.gates ?? {})) {
      const path = pointer(['gates', key])
      const kind = stageAt(key, path)?.kind
      if (kind === undefined) continue
      if (kind !== 'approval' && kind !== 'signal') {
        fault(path, 'case_kind', `${quoted(key)} is not a gate`)
        continue
      }
      const answers: Answer[] = []
      gates.set(key, answers)
      const decode = Schema.decodeUnknownResult(answerForms[kind], {
        errors: 'all',
        onExcessProperty: 'error',
        reportInput: true,
      })
      const list = Array.isArray(script) ? script : [script]
      for (const [index, item] of list.entries()) {
        const at = ['gates', key]
        if (Array.isArray(script)) at.push(String(index))
        const result = decode(item)
        if (result._tag === 'Failure') {
          report(new SchemaIssue.Pointer(at, result.failure.issue))
          continue
        }
        const answer = result.success
        answers.push(answer)
        if (typeof answer === 'string') continue
        const [form] = yield* formErrors(answer.payload, 'you push')
        if (form)
          fault(
            `${pointer(at)}/payload${form.path === '/' ? '' : form.path}`,
            'case_answer',
            form.message,
          )
      }
    }
    const expect = value.expect
    if (
      expect?.reason?.startsWith('run_failed:') &&
      !Schema.is(terminalFailure)(expect.reason.slice('run_failed:'.length))
    )
      fault(
        '/expect/reason',
        'case_expect',
        `${quoted(expect.reason)} does not name a terminal run failure`,
      )
    if (expect?.state !== undefined) {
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
    if (!value.task) continue
    const { files: _, ...task } = value.task as typeof CaseFile.Type.task
    cases.push({
      name,
      ...(decoded.value as typeof CaseFile.Type),
      task: inputs.length ? { ...task, files: inputs } : task,
      outputs: Object.fromEntries(ordered),
      gates: Object.fromEntries(gates),
    })
  }
  cases.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const suite =
    !files || problems.some((p) => p.level === 'error')
      ? undefined
      : { files, cases, ...(options.realActions && { realActions: true }) }
  return { problems: once(problems), suite }
})
