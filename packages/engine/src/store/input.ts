// Typed inputs: the types of a text that enters the engine, the decode that
// a way in runs before it reads any state, and the function that declares a
// way in of the store (see Text that cannot be stored in
// docs/design/implementation.md#states-and-events).

import { Effect, Result, Schema, type SchemaAST, SchemaIssue } from 'effect'
import { holdsZero, zeroRefused } from '../definition/words.ts'
import { tokenOf, zeroCharacterAt } from './canonical.ts'
import { type CursorError, foreignCursor } from './cursor.ts'
import { Actor } from './event.ts'
import { NotFoundError } from './not-found.ts'
import { UnstorableTextError } from './unstorable.ts'

/** What a text can name. */
export type Named = 'task' | 'project' | 'run' | 'content'

/**
 * The type that a check gives a schema of an input: a text that is kept, a
 * text that names one of the four, a JSON value, or a map from a text.
 */
export type InputType = 'text' | Named | 'json' | 'map'

// The annotation of a check that holds its type. Why an annotation and not
// the check itself: `annotate` and a further check copy a check, and the
// copy keeps its annotations.
const typeKey = 'nigelInputType'
const types: ReadonlyArray<unknown> = [
  'text',
  'task',
  'project',
  'run',
  'content',
  'json',
  'map',
] satisfies ReadonlyArray<InputType>

/** The type that the annotations of a check hold, or nothing. */
export const inputTypeOf = (annotations: unknown): InputType | undefined => {
  const type =
    typeof annotations === 'object' && annotations !== null
      ? Reflect.get(annotations, typeKey)
      : undefined
  return types.includes(type) ? (type as InputType) : undefined
}

const zeroFree = (type: InputType) =>
  Schema.makeFilter((text: string) => !holdsZero(text), { [typeKey]: type })

// The annotation of the issue of a JSON value that says what holds the zero
// character: a name of a map, or a text.
const holderKey = 'nigelZeroIn'

/**
 * A text that the database keeps: a title, a comment, a key, the id of an
 * actor. One with a zero character is refused, by the name of its member.
 */
export const Text = Schema.String.check(zeroFree('text'))

/**
 * A text that names a task, a project, a run or a content. One with a zero
 * character names nothing, and its way in answers that it is not there.
 * Why one for each: the fault of a decode then says what the text would
 * name, whatever the member that holds it is called.
 */
export const Name = {
  task: Schema.String.check(zeroFree('task')),
  project: Schema.String.check(zeroFree('project')),
  run: Schema.String.check(zeroFree('run')),
  content: Schema.String.check(zeroFree('content')),
} as const

/**
 * A JSON value that the database keeps: a result, a payload. One with a zero
 * character is refused with the path of the text, or of the map whose name
 * holds it. It looks as deep as the canonical form takes a value.
 */
export const StoredJson = Schema.Unknown.check(
  Schema.makeFilter(
    (value: unknown) => {
      const found = zeroCharacterAt(value)
      return found === undefined
        ? undefined
        : {
            path: found.keys,
            issue: new SchemaIssue.InvalidValue({
              [holderKey]: found.name ? 'name' : 'text',
            }),
          }
    },
    { [typeKey]: 'json' },
  ),
)

/**
 * A map of an input, from a text to a value. A name with a zero character
 * is refused at the path of the map. Why no `Schema.Record` with a `Text`
 * as its key: a decode leaves out a name that its key refuses, and a text
 * of a caller is refused and never dropped.
 */
export const TextMap = <V extends Schema.Top>(value: V) =>
  Schema.Record(Schema.String, value).check(
    Schema.makeFilter(
      (map: Readonly<Record<string, unknown>>) =>
        !Object.keys(map).some(holdsZero),
      { [typeKey]: 'map' },
    ),
  )

/**
 * The actor of an input, with an id and a name that can be stored. Why a
 * name may be undefined: a caller that has none may say so, as the type of
 * an actor allows.
 */
export const InputActor = Schema.Struct({
  kind: Actor.fields.kind,
  id: Text,
  name: Schema.optional(Text),
})

/**
 * A text of an input that holds a zero character. `path` leads from the
 * input to its member. Inside a `StoredJson` the path goes on to the text.
 * With `name` it ends at the map whose name holds the character. A key of
 * the path is a name as the caller wrote it, so it can hold the character
 * itself: a map reports a text of a value before its own name. Code that
 * shows or stores a path writes it with `pointerOf`, or replaces the
 * character as `pointerOf` does.
 */
export interface RefusedText {
  readonly kind: 'zero'
  readonly path: ReadonlyArray<PropertyKey>
  readonly name: boolean
}

/**
 * A `Name` of an input that holds a zero character, and so names nothing.
 * `id` is the text as it was given.
 */
export interface NamesNothing {
  readonly kind: 'names_nothing'
  readonly what: Named
  readonly id: string
  readonly path: ReadonlyArray<PropertyKey>
}

/**
 * Why an input was not decoded. With `shape` a member is missing, of
 * another type or, for a decode that is `exact`, not known. A caller in
 * TypeScript cannot make that fault.
 */
export type Fault =
  | RefusedText
  | NamesNothing
  | {
      readonly kind: 'shape'
      readonly path: ReadonlyArray<PropertyKey>
      readonly message: string
    }

const format = SchemaIssue.makeFormatterStandardSchemaV1()

// The check of one of the types that an issue of the decode holds, with the
// path from the input to it and the issue that the check gave. Why every
// issue of a node: a member of a union gives an issue for each of its
// schemas that the value does not fit, and only one of them is the check.
const refusedBy = (
  issue: SchemaIssue.Issue,
  path: ReadonlyArray<PropertyKey>,
):
  | {
      readonly type: InputType
      readonly path: ReadonlyArray<PropertyKey>
      readonly given: SchemaIssue.Issue
    }
  | undefined => {
  switch (issue._tag) {
    case 'Pointer':
      return refusedBy(issue.issue, [...path, ...issue.path])
    case 'Encoding':
      return refusedBy(issue.issue, path)
    case 'Filter': {
      const type = inputTypeOf(issue.filter.annotations)
      return type === undefined
        ? refusedBy(issue.issue, path)
        : { type, path, given: issue.issue }
    }
    case 'Composite':
    case 'AnyOf':
      for (const inner of issue.issues) {
        const found = refusedBy(inner, path)
        if (found !== undefined) return found
      }
      return undefined
    default:
      return undefined
  }
}

// The path from the input to the first issue of the decode.
const firstPath = (issue: SchemaIssue.Issue): ReadonlyArray<PropertyKey> => {
  switch (issue._tag) {
    case 'Pointer':
      return [...issue.path, ...firstPath(issue.issue)]
    case 'Encoding':
    case 'Filter':
      return firstPath(issue.issue)
    case 'Composite':
      return firstPath(issue.issues[0])
    default:
      return []
  }
}

const faultOf = (issue: SchemaIssue.Issue, raw: unknown): Fault => {
  const refused = refusedBy(issue, [])
  if (refused === undefined) {
    return {
      kind: 'shape',
      path: firstPath(issue),
      message: format(issue).issues[0]?.message ?? 'the input does not fit',
    }
  }
  const { type, path, given } = refused
  switch (type) {
    case 'text':
      return { kind: 'zero', path, name: false }
    case 'map':
      return { kind: 'zero', path, name: true }
    case 'json': {
      // The issue of a JSON value points on from the member to the text.
      const [inner, leaf] =
        given._tag === 'Pointer' ? [given.path, given.issue] : [[], given]
      const name =
        leaf._tag === 'InvalidValue' && leaf.annotations?.[holderKey] === 'name'
      return { kind: 'zero', path: [...path, ...inner], name }
    }
    default: {
      const id = path.reduce<unknown>(
        (value, key) => (value as Record<PropertyKey, unknown>)?.[key],
        raw,
      )
      return { kind: 'names_nothing', what: type, id: String(id), path }
    }
  }
}

/**
 * Decodes what a caller handed in, and gives the input or its first fault.
 * It leaves out a member that the input does not have, and with `exact`
 * such a member is a fault of the shape. With `exact` a member that is
 * missing, unknown or of another type also comes before a zero character
 * anywhere in the input. Why: an input that no type check wrote, such as
 * the arguments of a tool from a model, gets the answer that says what it
 * should hold before the answer that names one text. Why a second decode
 * without the checks, and not one that collects every fault: each decode
 * stops at its first fault, so a large input that is wrong throughout costs
 * no more than one that fits. It reads no state.
 */
export const decodeInput = <T, E>(
  schema: Schema.Codec<T, E>,
  raw: unknown,
  members?: 'exact',
): Result.Result<T, Fault> => {
  const onExcessProperty = members === 'exact' ? 'error' : 'ignore'
  const decoded = Schema.decodeUnknownResult(schema)(raw, { onExcessProperty })
  if (Result.isSuccess(decoded)) return Result.succeed(decoded.success)
  const fault = faultOf(decoded.failure.issue, raw)
  if (members !== 'exact' || fault.kind === 'shape') return Result.fail(fault)
  const shaped = Schema.decodeUnknownResult(schema)(raw, {
    onExcessProperty,
    disableChecks: true,
  })
  return Result.fail(
    Result.isSuccess(shaped) ? fault : faultOf(shaped.failure.issue, raw),
  )
}

/**
 * The path of a fault as a JSON pointer, which can be stored: a zero
 * character in a name is written as U+FFFD. The input itself is `/`.
 */
export const pointerOf = (path: ReadonlyArray<PropertyKey>): string =>
  path.length === 0
    ? '/'
    : path.map((key) => `/${tokenOf(String(key))}`).join('')

/** A way in: the function that a caller calls, with the schema of its input. */
export type WayIn<Args extends ReadonlyArray<unknown>, A, E, R, S> = ((
  ...args: Args
) => Effect.Effect<A, E, R>) & { readonly input: S }

type Fields = Schema.Struct.Fields

type EncodedOf<S> = S extends { readonly Encoded: infer Encoded }
  ? Encoded
  : never

// The members of an input that are refused nowhere and hold a text.
type TextRefusedNowhere<F extends Fields, Unrefused extends PropertyKey> = {
  [K in keyof F & Unrefused]: string extends EncodedOf<F[K]> ? K : never
}[keyof F & Unrefused]

// Why the constraint on the members: a member whose name the kind of caller
// has no answer for fails the type check, and so does a text under a name
// that is refused nowhere. A member cannot be added without a name for its
// refusal, or a name that the kind lets its way in judge itself.
type Answered<
  F extends Fields,
  Input extends PropertyKey,
  Unrefused extends PropertyKey,
  Judged extends PropertyKey,
> =
  Exclude<keyof F, Input | Named | Unrefused | Judged> extends never
    ? TextRefusedNowhere<F, Unrefused> extends never
      ? unknown
      : {
          readonly 'a text under a name that is refused nowhere': TextRefusedNowhere<
            F,
            Unrefused
          >
        }
    : {
        readonly 'a member that this kind of caller has no answer for': Exclude<
          keyof F,
          Input | Named | Unrefused | Judged
        >
      }

// What the body sees in the place of an argument that is a text.
interface InTheInput {
  readonly 'a text reaches the body through the decoded input': never
}

// The arguments of a way in as its body gets them. Why a text is hidden:
// the body then cannot use a text that was not decoded.
type Beside<Args extends ReadonlyArray<unknown>> = {
  [K in keyof Args]: [Extract<Args[K], string>] extends [never]
    ? Args[K]
    : InTheInput
}

/**
 * The function that declares the ways in of one kind of caller. `Input` are
 * the names of the inputs that the kind refuses, `Unrefused` the names of
 * the members that are no text, and `E0` is what the kind answers a fault
 * with. `Judged` are the names of the members that a way in of the kind
 * judges itself as they are given, and the kind answers nothing for. Such a
 * member holds a plain value, and the guard of the inputs lists its place
 * with the reason.
 *
 * It takes the schema of the input and the body. The way in then takes the
 * input as the caller writes it, decodes it before the body runs, and hands
 * the body what was decoded. A function that takes its texts one by one
 * keeps its arguments: `given` names the texts among them, and the body
 * gets what was decoded and then the arguments that are no text. Such a
 * function may answer every fault itself with `own`, and the kind then
 * answers none. `own` gets the fault and the arguments as the caller gave
 * them, so that its answer can name what the caller handed in.
 *
 * A way in that takes its input whole may name a `bound`: checks that take
 * the input as the caller wrote it, read no state and run before the
 * decode, above all a limit on the work of the decode. Why: the decode
 * reads the whole value, so a limit that bounds it stays in front of it.
 */
export interface KindOfCaller<
  Input extends PropertyKey,
  Unrefused extends PropertyKey,
  E0,
  Judged extends PropertyKey = never,
> {
  <F extends Fields, A, E, R, E2 = never>(
    schema: Schema.Struct<F> & Answered<F, Input, Unrefused, Judged>,
    body: (input: Schema.Struct<F>['Type']) => Effect.Effect<A, E, R>,
    options?: {
      readonly bound: (
        input: Schema.Struct<F>['Encoded'],
      ) => Effect.Effect<void, E2>
    },
  ): WayIn<
    [input: Schema.Struct<F>['Encoded']],
    A,
    E | E0 | E2,
    R,
    Schema.Struct<F>
  >
  <
    F extends Fields,
    // biome-ignore lint/suspicious/noExplicitAny: the arguments of any function
    Args extends ReadonlyArray<any>,
    A,
    E,
    R,
  >(
    schema: Schema.Struct<F> & Answered<F, Input, Unrefused, Judged>,
    given: (...args: Args) => Schema.Struct<F>['Encoded'],
    body: (
      input: Schema.Struct<F>['Type'],
      ...args: Beside<Args>
    ) => Effect.Effect<A, E, R>,
  ): WayIn<Args, A, E | E0, R, Schema.Struct<F>>
  <
    F extends Fields,
    // biome-ignore lint/suspicious/noExplicitAny: the arguments of any function
    Args extends ReadonlyArray<any>,
    A,
    E,
    R,
    A2,
    E2,
    R2,
  >(
    // Why no constraint on the members: the way in answers every fault
    // itself, so the kind needs no answer for any of them.
    schema: Schema.Struct<F>,
    given: (...args: Args) => Schema.Struct<F>['Encoded'],
    body: (
      input: Schema.Struct<F>['Type'],
      ...args: Beside<Args>
    ) => Effect.Effect<A, E, R>,
    own: (
      fault: RefusedText | NamesNothing,
      ...args: Args
    ) => Effect.Effect<A2, E2, R2>,
  ): WayIn<Args, A | A2, E | E2, R | R2, Schema.Struct<F>>
}

// The first place at or below a node of a schema that a check gives the
// type of a text that is kept, of a JSON value or of a map, as a path with
// `*` for each item, or nothing. A `Name` is none of the three.
const keptTextIn = (
  ast: SchemaAST.AST,
  at: string,
  seen: ReadonlySet<SchemaAST.AST>,
): string | undefined => {
  if (seen.has(ast)) return undefined
  const kept = (ast.checks ?? []).some((check) => {
    const type = inputTypeOf(check.annotations)
    return type === 'text' || type === 'json' || type === 'map'
  })
  if (kept) return at
  const inner: ReadonlyArray<readonly [SchemaAST.AST, string]> =
    ast._tag === 'Objects'
      ? [
          ...ast.propertySignatures.map(
            ({ name, type }) => [type, `${at}/${String(name)}`] as const,
          ),
          ...ast.indexSignatures.map(({ type }) => [type, `${at}/*`] as const),
        ]
      : ast._tag === 'Arrays'
        ? [...ast.elements, ...ast.rest].map(
            (item) => [item, `${at}/*`] as const,
          )
        : ast._tag === 'Union'
          ? ast.types.map((type) => [type, at] as const)
          : ast._tag === 'Suspend'
            ? [[ast.thunk(), at]]
            : []
  const below = new Set([...seen, ast])
  for (const [node, place] of inner) {
    const found = keptTextIn(node, place, below)
    if (found !== undefined) return found
  }
  return undefined
}

// The first text of an input that lies at or below a member which the kind
// does not refuse, with that member, or nothing.
const unansweredIn = (
  ast: SchemaAST.AST,
  isInput: (name: unknown) => boolean,
): { readonly member: string; readonly at: string } | undefined => {
  if (ast._tag !== 'Objects') return undefined
  for (const { name, type } of ast.propertySignatures) {
    if (isInput(name)) continue
    const at = keptTextIn(type, `/${String(name)}`, new Set())
    if (at !== undefined) return { member: String(name), at }
  }
  return undefined
}

type Body = (
  input: unknown,
  ...args: ReadonlyArray<unknown>
) => Effect.Effect<unknown, unknown, unknown>
type Given = (...args: ReadonlyArray<unknown>) => unknown
type Bound = (input: unknown) => Effect.Effect<void, unknown>
type Own = (
  fault: RefusedText | NamesNothing,
  ...args: ReadonlyArray<unknown>
) => Effect.Effect<unknown, unknown, unknown>

/**
 * The answer to a `Name` with a zero character: what it would name is not
 * there. A way in that answers every fault itself gives it for such a name.
 */
export const notThere = ({ what, id }: NamesNothing): NotFoundError =>
  new NotFoundError({
    what,
    id,
    message:
      what === 'project'
        ? `no project has the id or the name ${id}`
        : what === 'content'
          ? `no content has the digest ${id}`
          : `no ${what} has the id ${id}`,
  })

/**
 * Makes the function of a kind of caller. `isInput` tells the names of the
 * inputs that the kind refuses, and `refuse` makes the error of a text with
 * a zero character under such a name. A `Name` with one is answered with
 * `NotFoundError`. A fault of the shape is a defect, because the type of
 * the input rules it out and only code that goes around it can make one.
 *
 * A declaration throws when its input holds a `Text`, a `StoredJson` or a
 * `TextMap` at or below a member that the kind does not refuse, unless the
 * way in answers every fault itself. Why when the way in is declared: the
 * type check reads the members of an input and nothing below them, and it
 * cannot tell a `Text` from a `Name`, which are both plain strings to it.
 * The module of such a way in then fails to load, so no call can reach a
 * text that has no answer.
 */
export const kindOfCaller = <
  Input extends PropertyKey,
  Unrefused extends PropertyKey,
  E0,
  Judged extends PropertyKey = never,
>(kind: {
  readonly isInput: (name: unknown) => name is Input
  readonly refuse: (input: Input, fault: RefusedText) => E0
}): KindOfCaller<Input, Unrefused, E0 | NotFoundError, Judged> => {
  const answer: Own = (fault) => {
    if (fault.kind === 'names_nothing') return Effect.fail(notThere(fault))
    const [input] = fault.path
    // The declaration takes a text only below a member that the kind
    // refuses, so the other branch is a fault of this module.
    return kind.isInput(input)
      ? Effect.fail(kind.refuse(input, fault))
      : Effect.die(
          new Error(
            `a text at ${pointerOf(fault.path)} holds a zero character, and its kind of caller has no answer for that member`,
          ),
        )
  }
  const declare = (
    schema: Schema.Codec<unknown, unknown>,
    second: Body | Given,
    third?: Body | { readonly bound: Bound },
    own?: Own,
  ) => {
    const unanswered =
      own === undefined ? unansweredIn(schema.ast, kind.isInput) : undefined
    if (unanswered !== undefined) {
      throw new Error(
        `a way in cannot be declared: the input holds a text at ${unanswered.at}, and its kind of caller refuses no input ${unanswered.member}. Put the text under the name of an input that the kind refuses, make it a Name, or let the way in answer every fault itself.`,
      )
    }
    // With a body alone, the one argument of the way in is its input.
    const [given, body, bound] =
      typeof third === 'function'
        ? [second as Given, third, undefined]
        : [undefined, second as Body, third?.bound]
    const decode = (args: ReadonlyArray<unknown>, raw: unknown) => {
      const decoded = decodeInput(schema, raw)
      if (Result.isSuccess(decoded)) {
        return given === undefined
          ? body(decoded.success)
          : body(decoded.success, ...args)
      }
      const fault = decoded.failure
      return fault.kind === 'shape'
        ? Effect.die(
            new Error(
              `an input does not fit its schema at ${pointerOf(fault.path)}: ${fault.message}`,
            ),
          )
        : (own ?? answer)(fault, ...args)
    }
    const way = (...args: ReadonlyArray<unknown>) =>
      Effect.suspend(() => {
        const raw = given === undefined ? args[0] : given(...args)
        return bound === undefined
          ? decode(args, raw)
          : Effect.flatMap(bound(raw), () => decode(args, raw))
      })
    return Object.assign(way, { input: schema })
  }
  // Why a cast: the three forms of a declaration share this one body, and
  // their tests try each form.
  return declare as unknown as KindOfCaller<
    Input,
    Unrefused,
    E0 | NotFoundError,
    Judged
  >
}

// What a message of the store calls each input that it refuses.
const storeWords = {
  reason: 'the reason',
  actor: 'the id or the name of the actor',
  subAgents: 'a harness type qualified for delegation',
} as const satisfies Record<UnstorableTextError['input'], string>

const StoreInput = Schema.Literals([
  ...UnstorableTextError.fields.input.literals,
  'cursor',
])

/**
 * Declares a read or a change of the store. A `Text` with a zero character
 * is refused with `UnstorableTextError`, by the name of its member, and a
 * `Name` with one is answered with `NotFoundError`. A `cursor` with one is
 * a `CursorError`, as is every cursor that the thread of its task did not
 * give.
 */
export const storeInput = kindOfCaller<
  typeof StoreInput.Type,
  never,
  UnstorableTextError | CursorError
>({
  isInput: Schema.is(StoreInput),
  refuse: (input) =>
    input === 'cursor'
      ? foreignCursor()
      : new UnstorableTextError({
          input,
          message: `${storeWords[input]} ${zeroRefused}`,
        }),
})
