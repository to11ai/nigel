import { readFileSync } from 'node:fs'
import { assert, it } from '@effect/vitest'
import { Effect, Schema, SchemaAST } from 'effect'
import { parseAst } from 'vitest/node'
import { ContentCheck } from '../../src/api/content.ts'
import * as contract from '../../src/api/contract.ts'
import { apiRoutes, listenForApi } from '../../src/api/server.ts'
import { TaskFilters } from '../../src/engine/inspection.ts'
import { Admission } from '../../src/runs/admission.ts'
import { TransactionClock } from '../../src/store/transaction-clock.ts'
import { memoryBlobs } from '../helpers/blobs.ts'
import { outline } from '../helpers/docs.ts'
import { applyProcess, chain } from '../helpers/engine.ts'
import { alice, withStore } from '../helpers/store.ts'

const reference = new URL(
  '../../../../docs/user/reference/http.md',
  import.meta.url,
)

// Why list routes without input: a new route must state its input here, or an
// undocumented body would match an empty list.
const inputs: Record<string, readonly Schema.Top[]> = {
  'GET /health': [],
  'GET /tasks/:id': [],
  'GET /tasks/:id/results/:stage': [],
  'GET /tasks/:id/events/:cursor': [],
  'GET /tasks/:id/events/:cursor/reads': [],
  'GET /tasks/:id/contents/:digest': [],
  'GET /tasks/:id/files/:cursor': [],
  'GET /tasks/:id/gates/:name': [],
  'GET /tasks/:id/recovery': [],
  'POST /tasks/:id/questions/:number/skip': [],
  'GET /tasks': [TaskFilters],
  'GET /tasks/:id/events': [contract.PageQuery, contract.ActivityQuery],
  'POST /definitions': [contract.Apply],
  'POST /tasks': [contract.CreateTask, contract.Upload],
  'POST /tasks/:id/verify': [contract.Verify],
  'POST /tasks/:id/comments': [contract.SteeringText],
  'POST /tasks/:id/redirect': [contract.Redirect],
  'POST /tasks/:id/questions/:number/answer': [contract.SteeringText],
  'POST /tasks/:id/gates/:name/decision': [contract.Decision],
  'POST /tasks/:id/gates/:name/signal': [contract.Signal],
  'POST /tasks/:id/retry': [contract.Retry],
  'POST /tasks/:id/raise': [contract.Raise],
  'POST /tasks/:id/result': [contract.ManualResult],
  'POST /tasks/:id/move': [contract.Move],
  'POST /tasks/:id/cancel': [contract.Recovery],
  'POST /tasks/:id/accept-risk': [contract.AcceptRisk],
  'POST /tasks/:id/remove-payload': [contract.RemovePayload],
}

const liveRoutes = new Map([
  ['wait', 'GET /tasks/:id/wait'],
  ['stream', 'GET /tasks/:id/events/stream'],
])

// Why: the live handlers parse query and header names directly rather than
// through a schema. Check both the query allowlist and the actual reads.
function liveInputs() {
  const source = readFileSync(
    new URL('../../src/api/live.ts', import.meta.url),
    'utf8',
  )
  const program = parseAst(source, { lang: 'ts' }, 'live.ts')
  type Node = NonNullable<(typeof program.body)[number]['parent']>
  function* nodes(node: Node): Generator<Node> {
    yield node
    for (const child of Object.values(node)) {
      for (const item of Array.isArray(child) ? child : [child])
        if (
          item &&
          typeof item === 'object' &&
          'type' in item &&
          'start' in item
        )
          yield* nodes(item)
    }
  }
  const handlers = new Map<string, string[][]>()
  for (const declaration of nodes(program)) {
    if (
      declaration.type !== 'VariableDeclarator' ||
      declaration.id.type !== 'Identifier' ||
      !declaration.init
    )
      continue
    const route = liveRoutes.get(declaration.id.name)
    if (!route) continue
    const allowed = new Set<string>()
    const query = new Set<string>()
    const headers = new Set<string>()
    for (const node of nodes(declaration.init)) {
      if (
        node.type === 'BinaryExpression' &&
        node.operator === '!==' &&
        node.left.type === 'Identifier' &&
        node.left.name === 'key' &&
        node.right.type === 'Literal'
      )
        allowed.add(String(node.right.value))
      if (node.type !== 'CallExpression') continue
      const method = source.slice(node.callee.start, node.callee.end)
      if (
        method !== 'c.req.header' &&
        method !== 'query.get' &&
        method !== 'query.has'
      )
        continue
      const key = node.arguments[0]
      if (key?.type !== 'Literal' || typeof key.value !== 'string')
        return assert.fail(`Expected a literal option in ${method}`)
      const names = method === 'c.req.header' ? headers : query
      names.add(key.value)
    }
    assert.deepEqual(query, allowed, route)
    const fields: string[][] = []
    if (query.size) fields.push(['Query', ...[...query].sort()])
    if (headers.size) fields.push(['Header', ...[...headers].sort()])
    handlers.set(route, fields)
  }
  assert.sameMembers([...handlers.keys()], [...liveRoutes.values()])
  return handlers
}

it('has one HTTP reference entry per public method and path', () => {
  const unused = {
    query: () => Effect.die('Unexpected query'),
    transaction: () => Effect.die('Unexpected transaction'),
  }
  const { routes } = apiRoutes(4321, 'local-control', unused, {
    blobs: memoryBlobs(),
  })
  // Why: Hono registers each middleware separately, including the global access check.
  const registered = new Set(
    routes
      .filter(({ method, path }) => method !== 'ALL' || path !== '/*')
      .map(({ method, path }) => `${method} ${path}`),
  )
  const text = readFileSync(reference, 'utf8')
  const lines = text.split(/\r?\n/u)
  const sections = outline(text)
  const entries = sections.flatMap(({ index, links }, i) => {
    const route = lines[index]?.match(/^#{1,6} `?([A-Z]+ \/[^` ]+)`?$/u)?.[1]
    if (!route) return []
    assert.isTrue(
      links.some((link) => link.startsWith('../learn/')),
      route,
    )
    return [{ route, content: lines.slice(index + 1, sections[i + 1]?.index) }]
  })
  assert.deepEqual(
    entries.map(({ route }) => route).sort(),
    [...registered].sort(),
  )
  const live = liveInputs()
  assert.deepEqual(
    [...Object.keys(inputs), ...live.keys()].sort(),
    [...registered].sort(),
    'State the input of every route',
  )
  for (const { route, content } of entries) {
    const listed = content.flatMap((line) => {
      const kind = line.match(/^\*\*(Body|Query|Upload|Header):\*\*/u)?.[1]
      if (!kind) return []
      const keys = Array.from(line.matchAll(/`([^`]+)`/gu), (match) => match[1])
      return [[kind, ...keys.sort()]]
    })
    const fields = (inputs[route] ?? []).map((schema) => {
      const ast = Schema.toEncoded(schema).ast
      if (!SchemaAST.isObjects(ast)) return assert.fail(route)
      const kind = route.startsWith('GET ')
        ? 'Query'
        : schema === contract.Upload
          ? 'Upload'
          : 'Body'
      return [
        kind,
        ...ast.propertySignatures.map(({ name }) => String(name)).sort(),
      ]
    })
    assert.deepEqual(listed, live.get(route) ?? fields, route)
  }
})

it.effect(
  'creates and recovers the documented task only with local authorization',
  () =>
    withStore(({ app }) =>
      Effect.gen(function* () {
        const examples = Array.from(
          readFileSync(reference, 'utf8').matchAll(
            /^```http\n([\s\S]*?)\n```$/gmu,
          ),
          (match) => match[1],
        )
        assert.lengthOf(examples, 1, 'Expected one HTTP request example')
        const example = examples[0] ?? ''
        const separator = example.indexOf('\n\n')
        assert.isAtLeast(separator, 0, 'Expected a blank line before the body')
        assert.equal(
          example.slice(0, separator),
          'POST /tasks HTTP/1.1\nHost: 127.0.0.1:4646\nAuthorization: Bearer <token>\nContent-Type: application/json',
        )
        const json = example.slice(separator + 2)
        const { project } = yield* applyProcess(chain)
        const token = crypto.randomUUID()
        const port = yield* listenForApi(token, app, {
          writes: {
            user: alice,
            admission: yield* Admission,
            clock: yield* TransactionClock,
            content: ContentCheck.local(
              Effect.succeed({
                token,
                stored: new Map(),
                declared: [],
                environment: {},
              }),
            ),
          },
        })
        const body = json.replace('<project ID>', project)
        const post = (input: string, authorized = true) =>
          Effect.promise(async (signal) => {
            const response = await fetch(`http://127.0.0.1:${port}/tasks`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                ...(authorized && { authorization: `Bearer ${token}` }),
              },
              body: input,
              signal,
              redirect: 'error',
            })
            return { status: response.status, data: await response.json() }
          })
        const denied = yield* post(body, false)
        assert.equal(denied.status, 401)
        assert.equal(denied.data.error.code, 'unauthorized')
        const created = yield* post(body)
        assert.equal(created.status, 201)
        assert.match(created.data.id, /^tsk_/u)
        assert.include(created.data, { number: 1, replayed: false })
        const replay = yield* post(body)
        assert.equal(replay.status, 200)
        assert.include(replay.data, {
          id: created.data.id,
          number: 1,
          replayed: true,
        })
        const conflict = yield* post(
          JSON.stringify({ ...JSON.parse(body), title: 'Another video' }),
        )
        assert.equal(conflict.status, 409)
        assert.equal(conflict.data.error.code, 'creation_conflict')
      }),
    ),
)
