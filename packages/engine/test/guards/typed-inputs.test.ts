import { Effect, Schema } from 'effect'
import { expect, test } from 'vitest'
import {
  InputActor,
  Name,
  StoredJson,
  storeInput,
  Text,
  TextMap,
} from '../../src/store/input.ts'
import {
  declaredInputs,
  exportsOf,
  type Judged,
  loadSource,
  untypedIn,
  untypedProblems,
} from './ways-in.ts'

// Why: the type of a text is what refuses a zero character, so a text of an
// input without a type is a text that nothing checks. Every text of a
// declared input is a `Text` or a `Name`, every JSON value a `StoredJson`
// and every map a `TextMap`. A new member with a plain `Schema.String` or a
// plain `Schema.Unknown` fails this test, unless its way in judges it and
// `judged` says why.

// A place of a declared input that its way in judges itself, with the
// reason, for each way in and each path.
const judged: Judged = {
  'src/runs/end.ts endAttempt': {
    '/outcome/reason':
      'is one of the reasons of a failed run, and the way in refuses any other text with the input reason',
    '/outcome/result/file':
      'is judged under the lock of its task: a file that holds a zero character appends result.rejected and fails the run with result_invalid, which a decode before the lock cannot write',
  },
  'src/runs/heartbeat.ts heartbeat': {
    '/attempts/*/confirmed/*/way':
      'is one of the two ways of a steering message, and the way in refuses any other text with the input confirmed',
  },
  'src/runs/tool-call.ts callTool': {
    '/tool':
      'is compared with the names of the tools and never stored: a name that no tool has gets the reply unknown_tool behind the fence, and that reply is not kept',
    '/arguments':
      'are decoded by the tool that they are for, and the result of submit_result is judged under the lock of its task, where a refused result appends result.rejected with its path',
  },
}

test('every text of a declared input has one of the types', async () => {
  const { exported } = await loadSource()
  const inputs = declaredInputs(exported)
  // The guard reads nothing when it finds no input.
  expect(inputs.map(({ where }) => where)).toEqual(
    expect.arrayContaining([
      'src/engine/fold.ts foldTask',
      'src/runs/tool-call.ts callTool',
      'src/engine/tools.ts engineTools.post_update',
      'src/engine/tools.ts engineTools.ask',
      'src/engine/tools.ts engineTools.add_artifact',
      'src/engine/tools.ts engineTools.add_follow_up',
      'src/engine/tools.ts engineTools.remember',
    ]),
  )
  expect(untypedProblems(inputs, judged)).toEqual([])
})

// The guard is only as good as what it takes for a type, so that has tests
// too.
const placesOf = (schema: Schema.Top) =>
  untypedIn(schema.ast).map(({ at, fix }) => `${at} is ${fix}`)

test('the guard finds each text without a type, and says what to write', () => {
  const pattern = Schema.String.check(Schema.isPattern(/^[a-z]+$/))
  const Untyped = Schema.Struct({
    title: Schema.String,
    key: pattern,
    comment: Schema.optionalKey(Schema.String),
    labels: Schema.Array(Schema.String),
    payload: Schema.Unknown,
    anything: Schema.Any,
    harnesses: Schema.Record(Schema.String, Schema.Array(Text)),
    versions: Schema.Record(Text, Text),
    actor: Schema.Struct({ id: Schema.String }),
    attempts: Schema.Array(Schema.Struct({ run: Schema.String })),
    answer: Schema.Union([Schema.Number, Schema.String]),
    id: Schema.TemplateLiteral(['run_', Schema.String]),
  })
  expect(placesOf(Untyped)).toEqual([
    '/title is a plain text: give it the type Text or Name',
    '/key is a plain text: give it the type Text or Name',
    '/comment is a plain text: give it the type Text or Name',
    '/labels/* is a plain text: give it the type Text or Name',
    '/payload is a plain value: give it the type StoredJson',
    '/anything is a plain value: give it the type StoredJson',
    '/harnesses is a plain map: make it a TextMap',
    '/versions is a plain map: make it a TextMap',
    '/actor/id is a plain text: give it the type Text or Name',
    '/attempts/*/run is a plain text: give it the type Text or Name',
    '/answer is a plain text: give it the type Text or Name',
    '/id is a plain text: give it the type Text or Name',
  ])
  expect(placesOf(Schema.String)).toEqual([
    '/ is a plain text: give it the type Text or Name',
  ])
})

test('the guard allows an input whose texts have the types', () => {
  const Typed = Schema.Struct({
    task: Name.task,
    project: Name.project,
    run: Name.run,
    digest: Name.content,
    title: Text,
    key: Text.check(Schema.isPattern(/^[a-z]+$/)),
    comment: Schema.optionalKey(Text),
    labels: Schema.Array(Text),
    payload: StoredJson,
    harnesses: TextMap(Schema.Array(Text)),
    actor: InputActor,
    attempts: Schema.Array(
      Schema.Struct({ run: Name.run, attempt: Schema.Number }),
    ),
    writer: Schema.Literals(['person', 'agent', 'unknown']),
    decision: Schema.Literal('approved'),
    started: Schema.optionalKey(Schema.Boolean),
    answer: Schema.Union([Schema.Number, Text, Schema.Null]),
    note: Schema.NullOr(Text.annotate({ description: 'A note.' })),
  })
  expect(placesOf(Typed)).toEqual([])
})

test('the guard refuses a kind of schema that it cannot read', () => {
  class Label extends Schema.Class<Label>('Label')({ text: Schema.String }) {}
  const cannotRead =
    'which the guard cannot read: build the input from Struct, Array, Union, Literals and the types Text, Name, StoredJson and TextMap'
  const Unread = Schema.Struct({
    json: Schema.Json,
    object: Schema.ObjectKeyword,
    option: Schema.Option(Schema.String),
    label: Label,
    count: Schema.NumberFromString,
  })
  expect(placesOf(Unread)).toEqual([
    `/json is a schema of the kind Declaration, ${cannotRead}`,
    '/object is a plain value: give it the type StoredJson',
    `/option is a schema of the kind Declaration, ${cannotRead}`,
    `/label is a schema that changes what it decodes, ${cannotRead}`,
    `/count is a schema that changes what it decodes, ${cannotRead}`,
  ])
})

test('the guard reads an input that holds itself once', () => {
  interface Tree {
    readonly name: string
    readonly below: ReadonlyArray<Tree>
  }
  const Tree: Schema.Codec<Tree> = Schema.Struct({
    name: Schema.String,
    below: Schema.Array(Schema.suspend(() => Tree)),
  })
  expect(placesOf(Tree)).toEqual([
    '/name is a plain text: give it the type Text or Name',
  ])
})

const plain = storeInput(
  Schema.Struct({ task: Name.task, reason: Schema.String }),
  () => Effect.void,
)

test('the guard reads the input of a function and of each function of a map', () => {
  const tool = Object.assign(() => Effect.void, {
    input: Schema.Struct({ text: Schema.String }),
  })
  const inputs = declaredInputs(
    exportsOf('src/store/removal.ts', {
      plain,
      tools: { post_update: tool, get_task: () => Effect.void },
      read: (_task: string) => Effect.void,
      Text,
      limit: 500,
    }),
  )
  expect(inputs.map(({ where }) => where)).toEqual([
    'src/store/removal.ts plain',
    'src/store/removal.ts tools.post_update',
  ])
  expect(untypedProblems(inputs)).toEqual([
    'src/store/removal.ts plain /reason is a plain text: give it the type Text or Name',
    'src/store/removal.ts tools.post_update /text is a plain text: give it the type Text or Name',
  ])
})

test('the guard leaves out a place that its way in judges, and refuses an entry that no longer holds', () => {
  const inputs = declaredInputs(exportsOf('src/store/removal.ts', { plain }))
  const reason = 'is judged by its way in'
  expect(
    untypedProblems(inputs, {
      'src/store/removal.ts plain': { '/reason': reason },
    }),
  ).toEqual([])
  expect(
    untypedProblems(inputs, {
      'src/store/removal.ts plain': { '/reason': reason, '/task': reason },
      'src/store/removal.ts gone': { '/reason': reason },
    }),
  ).toEqual([
    'src/store/removal.ts plain /task is listed as judged by its way in, and it is no place of the input that holds a text without a type, so take it off the list',
    'src/store/removal.ts gone /reason is listed as judged by its way in, and it is no place of the input that holds a text without a type, so take it off the list',
  ])
})
