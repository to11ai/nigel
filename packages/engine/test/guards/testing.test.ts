import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createScanner } from 'typescript/unstable/ast/scanner'
import { expect, test } from 'vitest'
import { parseAst } from 'vitest/node'
import { filesUnder, isCode, type SourceFile } from './source.ts'
import baseline from './testing-baseline.json' with { type: 'json' }

type Node = NonNullable<ReturnType<typeof parseAst>['body'][number]['parent']>

function isNode(value: unknown): value is Node {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    'start' in value
  )
}

function* children(node: Node) {
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) if (isNode(item)) yield item
    } else if (isNode(child)) yield child
  }
}

function name(node: Node): string {
  node = unwrapped(node)
  if (node.type === 'Identifier') return node.name
  if (node.type === 'Literal') return String(node.value)
  if (node.type === 'MemberExpression')
    return `${name(node.object)}.${name(node.property)}`
  if (node.type === 'CallExpression') return name(node.callee)
  if (node.type === 'TaggedTemplateExpression') return name(node.tag)
  return ''
}

const polling =
  /^(?:untilTask|untilWaiting(?:ForLock)?|waitFor|waitUntil|eventually|Effect\.(?:(?:retry|repeat)(?:OrElse)?|schedule(?:From)?|eventually))$/
const boundedPoll =
  /^(?:vi\.waitFor|vi\.waitUntil|expect\.poll|TestContext\.waitFor)$/
const timer = /(?:^|\.)(?:setTimeout|setInterval|setImmediate|sleep|delay)$/
const deadline =
  /^(?:AbortSignal\.timeout|Effect\.timeout(?:Option|OrElse|Fail)?)$/
const childProcess =
  /^node:child_process\.fork$|(?:^|\.)(?:exec(?:File)?|spawn)(?:Sync)?$/
const microtask = /^(?:queueMicrotask|process\.nextTick)$/
const clock = /^(?:(?:Date|performance)\.now|process\.hrtime(?:\.bigint)?)$/
const nodeTest = /^(test|it)(\.(only|skip|todo))?$/
const nodeHook = /^(before|after)(Each)?$/
const hook =
  /^(?:before|after)(?:Each|All)?$|^around(?:Each|All)$|(?:^|\.)onTest(?:Finished|Failed)$/

function registration(target: string) {
  return /^(?:it|test|describe|suite)(?:\.|$)/.test(target) || hook.test(target)
}

function unwrapped(node: Node): Node {
  while (
    node.type === 'ChainExpression' ||
    node.type === 'TSInstantiationExpression' ||
    node.type === 'TSAsExpression' ||
    node.type === 'TSSatisfiesExpression' ||
    node.type === 'TSNonNullExpression' ||
    node.type === 'TSTypeAssertion'
  )
    node = node.expression
  return node
}

function optionsOf(node: Node): Extract<Node, { type: 'Property' }>[] {
  node = unwrapped(node)
  if (node.type !== 'ObjectExpression') return []
  return node.properties.flatMap((entry) =>
    entry.type === 'Property'
      ? [entry]
      : optionValues(entry.argument).flatMap(optionsOf),
  )
}

function optionValues(node: Node): Node[] {
  node = unwrapped(node)
  if (node.type === 'ConditionalExpression')
    return [node.consequent, node.alternate].flatMap(optionValues)
  if (node.type === 'LogicalExpression')
    return [node.left, node.right].flatMap(optionValues)
  return [node]
}

function hasOptions(node: Node) {
  return optionValues(node).some((value) => value.type === 'ObjectExpression')
}

type Call = Extract<Node, { type: 'CallExpression' }>

function bind(bindings: Map<string, Node>, pattern: Node, value = pattern) {
  switch (pattern.type) {
    case 'VariableDeclaration':
      for (const variable of pattern.declarations)
        bind(bindings, variable.id, unwrapped(variable.init ?? variable.id))
      break
    case 'Identifier':
      bindings.set(pattern.name, value)
      break
    case 'AssignmentPattern':
      bind(bindings, pattern.left)
      break
    case 'RestElement':
      bind(bindings, pattern.argument)
      break
    case 'ArrayPattern':
      for (const item of pattern.elements) if (item) bind(bindings, item)
      break
    case 'ObjectPattern':
      for (const item of pattern.properties)
        bind(bindings, item.type === 'Property' ? item.value : item)
      break
  }
}

function callbackOf(
  target: string,
  args: Node[],
  namedOptions: Map<Node, Node>,
) {
  if (hook.test(target)) return args[0]
  if (args.length === 1 && nodeTest.test(target)) return args[0]
  if (target === 'TestClock.withLive' || target.endsWith('.layer'))
    return args.at(-1)
  if (target.endsWith('.prop')) return args[2]
  // Vitest accepts options before the callback. Effect testers take them last.
  const second = args[1]
  if (
    (second && (namedOptions.has(second) || hasOptions(second))) ||
    args[2]?.type === 'ArrowFunctionExpression' ||
    args[2]?.type === 'FunctionExpression'
  )
    return args[2]
  return second
}

function localOptions(node: Node, bindings: Map<string, Node>) {
  const arg = unwrapped(node)
  const value = arg.type === 'Identifier' ? bindings.get(arg.name) : arg
  return value ? optionValues(value).flatMap(optionsOf) : []
}

function usesLiveClock(
  target: string,
  node: Call,
  bindings: Map<string, Node>,
) {
  if (target === 'TestClock.withLive' || /^(it|test)\.live(\.|$)/.test(target))
    return true
  const callee = unwrapped(node.callee)
  if (!/^(it|test)\.layer$/.test(target) || callee.type !== 'CallExpression')
    return false
  const options = callee.arguments[1]
  if (!options) return false
  return localOptions(options, bindings).some(
    (entry) =>
      name(entry.key) === 'excludeTestServices' && name(entry.value) === 'true',
  )
}

function shortcut(target: string, loop: boolean) {
  return (
    polling.test(target) ||
    boundedPoll.test(target) ||
    timer.test(target) ||
    deadline.test(target) ||
    clock.test(target) ||
    target === 'Atomics.wait' ||
    target === 'Atomics.waitAsync' ||
    /(?:^|\.)scheduler\.(wait|yield)$/.test(target) ||
    target === 'Effect.yieldNowWith' ||
    /(?:^|\.)flakyTest$/.test(target) ||
    (loop &&
      (microtask.test(target) ||
        target === 'Promise.resolve' ||
        target === 'TestClock.adjust' ||
        target.endsWith('.pollUnsafe')))
  )
}

// A reason belongs to one expression. Review checks the stated boundary.
function documented(
  text: string,
  node: Call,
  target: string,
  live: boolean,
  previousEnd: number,
) {
  const reason =
    /\/\* (virtual timer|performance probe|external deadline|external poll): [^*\n]*\S \*\/\s*$/.exec(
      text.slice(0, node.start),
    )
  if (!reason) return false
  // Scan from a token boundary: the line may start inside a template.
  const start = previousEnd <= reason.index ? previousEnd : 0
  const scanner = createScanner(false, undefined, text, start)
  do scanner.scan()
  while (scanner.getTokenEnd() <= reason.index)
  if (scanner.getTokenStart() !== reason.index) return false
  switch (reason[1]) {
    case 'virtual timer':
      return (
        !live &&
        (target === 'TestClock.adjust' ||
          /^(Effect|clock|scheduler)\.(sleep|delay)$/.test(target))
      )
    case 'performance probe':
      return clock.test(target)
    case 'external deadline':
      return (
        deadline.test(target) ||
        (target === 'setTimeout' && node.arguments.length >= 2) ||
        childProcess.test(target)
      )
    case 'external poll': {
      const argument = node.arguments[1]
      if (!argument || !boundedPoll.test(target)) return false
      let bound = unwrapped(argument)
      if (bound.type === 'ObjectExpression') {
        const timeout = bound.properties.findLast(
          (entry) =>
            entry.type !== 'Property' ||
            entry.computed ||
            name(entry.key) === 'timeout',
        )
        if (timeout?.type !== 'Property' || timeout.computed) return false
        bound = unwrapped(timeout.value)
      } else if (!target.startsWith('vi.')) return false
      return (
        bound.type === 'Literal' &&
        typeof bound.value === 'number' &&
        Number.isFinite(bound.value) &&
        bound.value > 0
      )
    }
    default:
      return false
  }
}

const namespaces = new Map([
  ['effect', ''],
  ['effect/testing', ''],
  ['effect/Effect', 'Effect'],
  ['effect/testing/TestClock', 'TestClock'],
  ['vitest', ''],
  ['@effect/vitest', '@effect/vitest'],
  ['node:test', 'node:test'],
  ['child_process', 'node:child_process'],
  ['process', 'process'],
  ['timers', ''],
  ['timers/promises', 'timers.promises'],
])

function findings({ path, text }: SourceFile): string[] {
  const program = parseAst(
    text,
    { lang: path.endsWith('x') ? 'tsx' : 'ts' },
    path,
  )
  const found: string[] = []
  const aliases = new Map<string, string>()
  for (const item of program.body) {
    if (item.type !== 'ImportDeclaration' || item.importKind === 'type')
      continue
    // Why keep the prefix: only node:test names the built-in test runner.
    const source = item.source.value.replace(/^node:(?!test$)/, '')
    const prefix = source.startsWith('.') ? '' : namespaces.get(source)
    for (const binding of item.specifiers) {
      if (
        prefix !== undefined &&
        (binding.type === 'ImportNamespaceSpecifier' ||
          (binding.type === 'ImportDefaultSpecifier' &&
            /^(node:test|timers|child_process|process)$/.test(source)))
      )
        aliases.set(binding.local.name, prefix)
      if (binding.type === 'ImportSpecifier' && binding.importKind !== 'type') {
        const imported = name(binding.imported)
        aliases.set(
          binding.local.name,
          prefix ? `${prefix}.${imported}` : imported,
        )
      }
    }
  }
  function resolve(called: string, bindings: Map<string, Node>) {
    const root = /^[\w$]+/.exec(called)?.[0]
    if (
      root &&
      bindings.has(root) &&
      (aliases.has(root) ||
        /^(globalThis|global|queueMicrotask|process|Promise)$/.test(root))
    )
      return registration(called) ? called : ''
    return called
      .replace(/^[\w$]+/, (id) => aliases.get(id) ?? id)
      .replace(/^node:test(?:\.default)?(?=$|\.(only|skip|todo)$)/, 'test')
      .replace(/^node:test(?:\.default)?\./, '')
      .replace(/^@effect\/vitest\.(live|effect|layer|prop)\b/, 'it.$1')
      .replace(/^(?:@effect\/vitest|globalThis|global)?\./, '')
      .replace(/^vitest\./, 'vi.')
  }

  // Index a block before visiting registrations: functions may be declared later.
  const liveScopes = new Set<Node>()
  const namedOptions = new Map<Node, Node>()
  const timedChildren = new Set<Node>()
  const callbacks = new Set<Node>()
  const caseBodies = new Set<Node>()
  const testContexts = new Set<Node>()
  const contextCalls = new Map<Node, Array<() => void>>()
  const targets = new Map<Call, string>()
  const yieldReferences = new Set<Node>()
  const microtaskExecutors = new Set<Node>()

  function collectReferences(
    node: Node,
    live: boolean,
    bindings: Map<string, Node>,
  ) {
    if (node.type === 'ImportDeclaration' || node.type === 'TSTypeQuery') return
    if (node.type === 'Program' || node.type === 'BlockStatement') {
      bindings = new Map(bindings)
      for (const statement of node.body) {
        const declaration =
          statement.type === 'ExportNamedDeclaration'
            ? statement.declaration
            : statement
        if (
          (declaration?.type === 'FunctionDeclaration' ||
            declaration?.type === 'ClassDeclaration') &&
          declaration.id
        )
          bindings.set(declaration.id.name, declaration)
        if (declaration?.type === 'VariableDeclaration')
          bind(bindings, declaration)
      }
    }
    if (
      node.type === 'FunctionDeclaration' ||
      node.type === 'FunctionExpression' ||
      node.type === 'ArrowFunctionExpression'
    ) {
      bindings = new Map(bindings)
      if (node.type === 'FunctionExpression' && node.id) bind(bindings, node.id)
      for (const param of node.params) bind(bindings, param)
    }
    if (node.type === 'ClassExpression' && node.id) {
      bindings = new Map(bindings)
      bind(bindings, node.id)
    }
    if (node.type === 'CatchClause' && node.param) {
      bindings = new Map(bindings)
      bind(bindings, node.param)
    }
    const header =
      node.type === 'ForStatement'
        ? node.init
        : node.type === 'ForOfStatement' || node.type === 'ForInStatement'
          ? node.left
          : undefined
    if (header?.type === 'VariableDeclaration') {
      bindings = new Map(bindings)
      bind(bindings, header)
    }
    if (
      node.type === 'MemberExpression' &&
      resolve(name(node), bindings) === 'Effect.yieldNow'
    )
      yieldReferences.add(node)
    if (
      node.type === 'NewExpression' &&
      resolve(name(node.callee), bindings) === 'Promise'
    ) {
      const executor = node.arguments[0]
      if (executor && microtask.test(resolve(name(executor), bindings)))
        microtaskExecutors.add(executor)
    }
    if (node.type === 'CallExpression') {
      const callee = unwrapped(node.callee)
      const target = resolve(name(callee), bindings)
      targets.set(node, target)
      if (
        childProcess.test(target) &&
        node.arguments.some((arg) =>
          localOptions(arg, bindings).some(
            (entry) => name(entry.key) === 'timeout',
          ),
        )
      )
        timedChildren.add(node)
      const register = (target: string) => {
        const args = node.arguments.map(unwrapped)
        for (const arg of args) {
          if (arg.type !== 'Identifier') continue
          const value = bindings.get(arg.name)
          if (value && hasOptions(value)) namedOptions.set(arg, value)
        }
        const callback = callbackOf(target, args, namedOptions)
        if (callback) {
          callbacks.add(callback)
          const body =
            callback.type === 'Identifier'
              ? bindings.get(callback.name)
              : callback
          if (body && live) liveScopes.add(body)
          // Only a test body runs once per case. Suite setup and hooks repeat.
          if (
            body?.type === 'ArrowFunctionExpression' ||
            body?.type === 'FunctionExpression' ||
            body?.type === 'FunctionDeclaration'
          ) {
            if (/^(it|test)(\.|$)/.test(target) && !target.endsWith('.layer'))
              caseBodies.add(body)
            const context = body.params[0]
            if (context && (nodeTest.test(target) || nodeHook.test(target)))
              testContexts.add(
                context.type === 'AssignmentPattern' ? context.left : context,
              )
          }
        }
      }
      if (
        registration(target) ||
        target === 'TestClock.withLive' ||
        target === 'vi.setConfig'
      ) {
        if (!live && usesLiveClock(target, node, bindings)) {
          live = true
          liveScopes.add(node)
        }
        register(target)
      }
      if (callee.type === 'MemberExpression') {
        const method = name(callee.property)
        const object = unwrapped(callee.object)
        const receiver =
          object.type === 'Identifier' && bindings.get(object.name)
        if (
          receiver &&
          (method === 'test' || method === 'waitFor' || nodeHook.test(method))
        ) {
          const calls = contextCalls.get(receiver) ?? []
          calls.push(() => {
            targets.set(
              node,
              method === 'waitFor' ? 'TestContext.waitFor' : method,
            )
            if (method !== 'waitFor') register(method)
          })
          contextCalls.set(receiver, calls)
        }
      }
    }
    for (const child of children(node)) {
      if (
        child.type === 'Identifier' &&
        aliases.get(child.name) === 'Effect.yieldNow' &&
        !bindings.has(child.name) &&
        !(
          node.type === 'MemberExpression' &&
          !node.computed &&
          node.property === child
        ) &&
        !(
          'key' in node &&
          node.key === child &&
          'computed' in node &&
          !node.computed
        ) &&
        !('label' in node && node.label === child)
      )
        yieldReferences.add(child)
      collectReferences(child, live, bindings)
    }
  }
  collectReferences(program, false, new Map())
  // A named parent may be registered after its body. Subtests add their own
  // contexts to this same iteration, independent of declaration order.
  for (const context of testContexts)
    for (const call of contextCalls.get(context) ?? []) call()

  // Why relative to the case: removing one test must not move every allowance
  // in the rest of the file. Bind enclosing suites, inline rows and the use.
  const module = { start: 0, context: '', label: 'module' }
  const report = (node: Node, rule: string, scope: typeof module) => {
    const before = text.slice(scope.start, node.start)
    const location = `${path}:+${before.split('\n').length - 1}:${before.length - before.lastIndexOf('\n')}`
    const digest = createHash('sha256')
      .update(scope.context)
      .update('\0')
      .update(text.slice(node.start, node.end))
      .digest('hex')
      .slice(0, 16)
    found.push(`${location} ${rule} ${digest} ${scope.label}`)
  }

  const configuration = path.endsWith('.config.ts')
  let previousEnd = 0
  function visit(
    node: Node,
    scope: typeof module,
    loop: boolean,
    live: boolean,
  ) {
    live ||= liveScopes.has(node)
    loop &&= !caseBodies.has(node)
    if (
      node.type === 'ForOfStatement' ||
      node.type === 'ForInStatement' ||
      node.type === 'ForStatement'
    ) {
      loop = true
      const end =
        node.type === 'ForStatement' ? node.body.start : node.right.end
      scope = {
        ...scope,
        context: `${scope.context}\0${text.slice(node.start, end)}`,
      }
    }
    if (node.type === 'WhileStatement' || node.type === 'DoWhileStatement') {
      loop = true
      scope = {
        ...scope,
        context: `${scope.context}\0${node.type}:${text.slice(node.test.start, node.test.end)}`,
      }
    }
    if (loop && node.type === 'AwaitExpression') {
      const value = unwrapped(node.argument)
      if (
        value.type === 'Literal' ||
        (value.type === 'Identifier' && value.name === 'undefined') ||
        (value.type === 'UnaryExpression' && value.operator === 'void')
      )
        report(node, 'await', scope)
    }
    if (yieldReferences.has(node) || (loop && microtaskExecutors.has(node)))
      report(node, name(node), scope)
    if (configuration && node.type === 'Property' && name(node.key) === 'retry')
      report(node, 'retry', scope)
    let repeated: Node | undefined
    if (node.type === 'CallExpression') {
      const called = name(node.callee)
      const target = targets.get(node) ?? called
      // Collection callbacks repeat, but the receiver and initial value do not.
      const from = /^Array\.from(?:Async)?$/.test(target)
      if (
        from ||
        target === 'Effect.forEach' ||
        (!target.startsWith('Effect.') &&
          /\.(forEach|map|flatMap|reduce|reduceRight|some|every|filter|find(?:Last)?(?:Index)?|sort|toSorted)$/.test(
            called,
          ))
      ) {
        repeated = node.arguments
          .slice(from ? 1 : 0, from || target === 'Effect.forEach' ? 2 : 1)
          .find((arg) => {
            const callback = unwrapped(arg)
            return (
              callback.type === 'ArrowFunctionExpression' ||
              callback.type === 'FunctionExpression'
            )
          })
      }
      if (
        (shortcut(target, loop) || timedChildren.has(node)) &&
        !documented(text, node, target, live, previousEnd)
      )
        report(node, called, scope)
      if (registration(target) || target === 'vi.setConfig') {
        if (/^(describe|suite)\..*\b(each|for)$/.test(target))
          repeated = node.arguments.find((arg) => callbacks.has(unwrapped(arg)))
        const config = target === 'vi.setConfig'
        const title =
          target.endsWith('.layer') &&
          unwrapped(node.callee).type === 'CallExpression' &&
          node.arguments.length === 1
            ? node.callee
            : node.arguments[0]
        if (!config && title) {
          scope = {
            start: node.start,
            context: `${scope.context}\0${text.slice(node.start, title.end)}`,
            label: text
              .slice(title.start, title.end)
              .replace(/^['"`]|['"`]$/g, '')
              .replace(/\s+/g, ' ')
              .slice(0, 40)
              .trim(),
          }
        }
        // Node tests and suites may omit the title. Property tests take generators first.
        const args = node.arguments.map(unwrapped)
        const first = args[0]
        const unnamed =
          (nodeTest.test(target) ||
            /^(describe|suite)(\.(only|skip|todo))?$/.test(target)) &&
          first &&
          (namedOptions.has(first) || hasOptions(first))
        const options = args.slice(
          config || unnamed ? 0 : target.endsWith('.prop') ? 2 : 1,
        )
        for (const option of options) {
          const value = namedOptions.get(option) ?? option
          const values = optionValues(value)
          if (
            (hook.test(target) && !hasOptions(value)) ||
            (option.type === 'Literal' && typeof option.value === 'number') ||
            option.type === 'BinaryExpression' ||
            (options.length === 2 &&
              option === options[1] &&
              values.some((branch) => branch.type !== 'ObjectExpression') &&
              !callbacks.has(option))
          )
            report(option, 'timeout', scope)
          for (const entry of values.flatMap(optionsOf)) {
            const key = name(entry.key)
            if (
              key === 'timeout' ||
              key === 'retry' ||
              key === 'testTimeout' ||
              key === 'hookTimeout'
            )
              report(value === option ? entry : option, key, scope)
          }
        }
      }
    }
    for (const child of children(node)) {
      if (child === repeated) {
        const context = `${scope.context}\0${text.slice(node.start, child.start)}`
        visit(child, { ...scope, context }, true, live)
      } else visit(child, scope, loop, live)
    }
    previousEnd = node.end
  }
  visit(program, module, false, false)
  return found
}

test('engine and repository tests and helpers introduce no new waits or retries', async () => {
  const files = await filesUnder(['test', '../../scripts'])
  files.push({
    path: 'vitest.config.ts',
    text: await readFile(
      new URL('../../vitest.config.ts', import.meta.url),
      'utf8',
    ),
  })
  const sites = files
    .filter(
      ({ path }) =>
        isCode(path) &&
        (path === 'vitest.config.ts' ||
          path.startsWith('test/') ||
          /\.(?:test|spec)\.|\/(?:fixtures|helpers|tests?)\//.test(path)),
    )
    .flatMap(findings)
  expect(sites).toEqual(baseline)
})

test('an allowance cannot move or cover a replacement at the same site', () => {
  const path = 'test/local.test.ts'
  const text = `test('one', () => untilTask(id, first))`
  const original = findings({ path, text })
  expect(original).toHaveLength(1)
  expect(findings({ path, text: `\n${text}` })).toEqual(original)
  expect(findings({ path, text: text.replace('=> ', '=>\n') })).not.toEqual(
    original,
  )
  expect(findings({ path, text: text.replace('one', 'two') })).not.toEqual(
    original,
  )
  expect(findings({ path, text: text.replace('first', 'other') })).not.toEqual(
    original,
  )
  expect(findings({ path: 'test/helper.ts', text })).not.toEqual(original)
  const grouped = `describe('A', () => it.effect.each([1])('same', () => untilTask(id, done)))`
  const use = findings({ path, text: grouped })
  expect(findings({ path, text: grouped.replace('A', 'B') })).not.toEqual(use)
  expect(findings({ path, text: grouped.replace('[1]', '[2]') })).not.toEqual(
    use,
  )
  const layered = `it.layer(db)(it => { ${text}; it.effect('sibling', check) })`
  const inside = findings({ path, text: layered })
  expect(findings({ path, text: layered.replace('sibling', 'new') })).toEqual(
    inside,
  )
  expect(findings({ path, text: layered.replace('db', 'other') })).not.toEqual(
    inside,
  )
  const generated = `for (const delay of [0, 4000]) ${text}`
  expect(
    findings({ path, text: generated.replace('4000', '2000') }),
  ).not.toEqual(findings({ path, text: generated }))
  const indexed = `for (let i = 0; i < 2; i++) ${text}`
  expect(findings({ path, text: indexed.replace('< 2', '< 3') })).not.toEqual(
    findings({ path, text: indexed }),
  )
  const tagged = `test.each\`n\n\${1}\`('row', () => untilTask(id, done))`
  expect(findings({ path, text: tagged.replace('1', '2') })).not.toEqual(
    findings({ path, text: tagged }),
  )
  const rows = `[1, 2].forEach(n => ${text})`
  expect(findings({ path, text: rows.replace('2', '3') })).not.toEqual(
    findings({ path, text: rows }),
  )
  for (const wait of [
    'while (ok) await Promise.resolve()',
    'do await Promise.resolve(); while (ok)',
  ]) {
    expect(findings({ path, text: wait.replace('ok', 'no') })).not.toEqual(
      findings({ path, text: wait }),
    )
  }
})

test('the guide catches waits and retries in executable code, including helper calls', () => {
  const text = `
    import { setTimeout as pause } from 'node:timers/promises'
    import { scheduler as times } from 'node:timers/promises'
    import * as timers from 'node:timers/promises'
    import * as helpers from './execution.ts'
    import { Effect as Fx } from 'effect'
    import * as Tasks from 'effect/Effect'
    import * as Clock from 'effect/testing/TestClock'
    import * as V from 'vitest'
    import * as E from 'effect'
    import * as T from '@effect/vitest'
    import { yieldNow as pauseFiber } from 'effect/Effect'
    import type { yieldNow as pauseType } from 'effect/Effect'
    type Action = typeof pauseType | typeof pauseFiber | typeof Fx.yieldNow
    const example = 'await pause(1)'
    // untilTask(id, done)
    async function check() {
      await pause(5)
      await times.wait(5)
      await timers.scheduler.yield()
      await Atomics.waitAsync(buffer, 0, 0, 5).value
      globalThis.Atomics.wait(buffer, 0, 0)
      globalThis.performance.now()
      globalThis.AbortSignal.timeout(500)
      await helpers.untilTask(id, done)
      await expect
        .poll(read).toBe(true)
      await untilTask(id, done, 'hold')
      while (!ready) await Promise.resolve()
      while (!ready) await new Promise(resolve => queueMicrotask(resolve))
      queueMicrotask(emit)
      while (!ready) await 0
      do { await (null as null) } while (!ready)
      while (!ready) await undefined
      while (!ready) await void 0
      await 0
      for (const receipt of receipts) await receipt
      while (!ready) await nextReceipt()
      while (!ready) await TestClock.adjust(100)
      while (!ready) await Effect.yieldNowWith(1)
      for (const step of steps) await Promise.resolve()
      for (const step in steps) await TestClock.adjust(steps[step])
      steps.forEach(() => fiber.pollUnsafe())
      await Promise.all(steps.map(() => Promise.resolve()))
      steps.forEach((() => fiber.pollUnsafe()) as Check)
      steps.map((async () => { await 0 }) satisfies Check)
      steps.findLast(() => fiber.pollUnsafe())
      Array.from(steps, () => Promise.resolve())
      const advances = [1, 2].map(n => TestClock.adjust(n))
      Fx.forEach(steps, step => TestClock.adjust(step))
      Effect.map(TestClock.adjust(1), complete)
      Tasks.flatMap(() => TestClock.adjust(1))
      const snapshots = [fiber.pollUnsafe()].map(format)
      await /* external deadline: stalled child */ pause(50, 'done')
      /* external deadline: abort the child */ setTimeout(abort, 500)
    }
    Fx.gen(function* () { yield* Fx.yieldNow })
    Tasks.gen(function* () { yield* Tasks.yieldNow })
    Tasks.retryOrElse(action, policy, handle)
    E.Effect.repeatOrElse(action, policy, handle)
    Tasks.schedule(action, policy)
    Clock.withLive(/* virtual timer: expiry */ Tasks.sleep(5))
    V.vi.waitFor(read)
    V.vitest.setConfig({retry: 3})
    ;(Fx.retry as typeof Fx.retry)(action, policy)
    ;(V.vi as typeof V.vi).waitFor(read)
    ;(performance as Performance).now()
    ;(it.effect as typeof it.effect)('wrapped', check, {retry: 1})
    ;(test.each<Row>)(rows)('typed', check, {retry: 1})
    ;(Fx?.sleep)(5)
    T.live('case', () => /* virtual timer: expiry */ Fx.sleep(1))
    T.it.live.only('case', () => /* virtual timer: expiry */ Fx.sleep(1))
    Tasks.gen(function* () { yield* pauseFiber })
    Fx.runPromise(pauseFiber)
    Fx.forkChild(pauseFiber as Effect<void>)
    Fx.all([pauseFiber])
    const pauseAction = pauseFiber
    function shadow(pauseFiber) { return read(pauseFiber) }
    function local(Fx, pause) { pause(1); Fx.retry(action); read(Fx.yieldNow) }
    class Example { pauseFiber() {} }
    pauseFiber: for (const step of steps) if (step) break pauseFiber
    function destructured({ pauseFiber }) { return read(pauseFiber) }
    try { read() } catch (pauseFiber) { log(pauseFiber) }
    for (const pauseFiber of steps) read(pauseFiber)
    for (let pauseFiber = 0; pauseFiber < 2; pauseFiber++) read(pauseFiber)
    read({ pauseFiber })
    const flags = { pauseFiber: true }
    read(flags.pauseFiber)
    const settings = { concurrent: true } as const
    for (const n of [1, 2]) it.effect('expiry', () => TestClock.adjust(n))
    for (const n of [1, 2]) {
      const advance = () => TestClock.adjust(n)
      it.effect('named advance', advance)
      test('named check', settings, checkOnce)
      function checkOnce() { return Promise.resolve(n) }
      const registered = makeCase(fiber.pollUnsafe())
      test('registration work', registered)
    }
    for (const n of [1, 2]) describe('group', () => {
      fiber.pollUnsafe()
      beforeEach(async () => { await Promise.resolve() })
      it.effect('single advance', () => TestClock.adjust(n))
    })
    steps.forEach(n => suite('group', () => TestClock.adjust(n)))
    for (const n of steps) test(String(fiber.pollUnsafe()), () => nextReceipt(n))
    describe.each([1, 2])('group %s', n => {
      fiber.pollUnsafe()
      it.effect('single advance', () => TestClock.adjust(n))
    })
    describe.for([1, 2])('group %s', n => {
      beforeEach(async () => { await Promise.resolve() })
    })
    it.flakyTest(action)
    flakyTest(action)
    it.effect('setup', () => TestClock.withLive(Effect.sleep(5)), { retry: 1 })
    beforeEach(check, limit)
    afterAll(cleanup, config.timeout)
    test('finish', check, 9000)
    it.effect('slow', check, limits.slow)
    test('slow', check, config.timeout)
    it.effect('conditional', check, slow ? 30000 : 5000)
    it.effect('fallback', check, configured ?? 30000)
    test('computed', check, getTimeout())
    test('with options', { concurrent: true }, slow ? slowCase : fastCase)
    test('named options', settings, slow ? slowCase : fastCase)
    test('member callback', settings, cases.check)
    it.effect('options last', check, settings)
    const retries = { retry: 2 } as const
    test('named retry', retries, cases.check)
    test('with callback', settings, () => nextReceipt())
    test('callback', slow ? slowCase : fastCase)
    it.effect('retry', check, { retry: 2 } as const)
    test('timeout', { timeout: 9000 } satisfies TestOptions, cases.check)
    test('conditional retry', slow ? { retry: 2 } : {}, cases.check)
    vi.setConfig(configured ?? { testTimeout: 9000 })
    const opts = slow ? { retry: 2 } : {}
    test('case', opts, () => {})
    test('spread', { ...(ci && { retry: 2 }) }, check)
    it.effect('spread', check, { ...(ci && { timeout: 30000 }) })
    aroundEach(setup, 60_000)
    aroundAll(setup, 60_000)
    onTestFinished(cleanup, 60_000)
    onTestFailed(cleanup, 60_000)
    vi.setConfig({ hookTimeout: 60_000 })
    test.for(rows)('context hook', (row, ctx) => ctx.onTestFinished(cleanup, 60_000))
    test.each(rows)('data', async row => { await row.waitFor(event) })
    it.effect('member callback', cases.check)
    test('options first', { concurrent: true } as const, cases.check)
    test('elapsed', () => expect(performance.now() - start).toBeLessThan(100))
  `
  expect(
    findings({ path: 'test/helpers/check.ts', text }).map(
      (site) => site.split(' ')[1],
    ),
  ).toEqual([
    'pause',
    'times.wait',
    'timers.scheduler.yield',
    'Atomics.waitAsync',
    'globalThis.Atomics.wait',
    'globalThis.performance.now',
    'globalThis.AbortSignal.timeout',
    'helpers.untilTask',
    'expect.poll',
    'untilTask',
    'Promise.resolve',
    'queueMicrotask',
    'await',
    'await',
    'await',
    'await',
    'TestClock.adjust',
    'Effect.yieldNowWith',
    'Promise.resolve',
    'TestClock.adjust',
    'fiber.pollUnsafe',
    'Promise.resolve',
    'fiber.pollUnsafe',
    'await',
    'fiber.pollUnsafe',
    'Promise.resolve',
    'TestClock.adjust',
    'TestClock.adjust',
    'pause',
    'Fx.yieldNow',
    'Tasks.yieldNow',
    'Tasks.retryOrElse',
    'E.Effect.repeatOrElse',
    'Tasks.schedule',
    'Tasks.sleep',
    'V.vi.waitFor',
    'retry',
    'Fx.retry',
    'V.vi.waitFor',
    'performance.now',
    'retry',
    'retry',
    'Fx.sleep',
    'Fx.sleep',
    'Fx.sleep',
    'pauseFiber',
    'pauseFiber',
    'pauseFiber',
    'pauseFiber',
    'pauseFiber',
    'pauseFiber',
    'fiber.pollUnsafe',
    'fiber.pollUnsafe',
    'Promise.resolve',
    'TestClock.adjust',
    'fiber.pollUnsafe',
    'fiber.pollUnsafe',
    'Promise.resolve',
    'it.flakyTest',
    'flakyTest',
    'retry',
    'Effect.sleep',
    'timeout',
    'timeout',
    'timeout',
    'timeout',
    'timeout',
    'timeout',
    'timeout',
    'timeout',
    'retry',
    'retry',
    'timeout',
    'retry',
    'testTimeout',
    'retry',
    'retry',
    'timeout',
    'timeout',
    'timeout',
    'timeout',
    'timeout',
    'hookTimeout',
    'timeout',
    'performance.now',
  ])
  expect(
    findings({
      path: 'vitest.config.ts',
      text: 'export default {test:{retry: 1}}',
    }),
  ).toHaveLength(1)
})

test('a reason covers just the matching timer, probe or external operation', () => {
  const text = `
    import { live as runLive, effect, layer, prop } from '@effect/vitest'
    const timer = /* virtual timer: expire the lease */ Effect.sleep(100)
    TestClock.adjust(100)
    describe('virtual', () => {
      const check = () => /* virtual timer: expiry */ Effect.delay(action, 10)
      effect('ok', check)
    })
    describe('live', () => {
      const check = () => /* virtual timer: expiry */ Effect.sleep(10)
      runLive('real', check)
    })
    it.live.each([5])('wait', sleepFor)
    function sleepFor(n) { return /* virtual timer: expiry */ Effect.delay(action, n) }
    const layered = () => /* virtual timer: expiry */ Effect.sleep(5)
    const setup = () => Effect.runPromise(/* virtual timer: expiry */ Effect.sleep(10))
    const cases = () => test('a', () => Effect.runPromise(/* virtual timer: expiry */ Effect.delay(action, 1)))
    for (let attempt = 0; attempt < 3; attempt++) {
      /* virtual timer: cross each retry deadline */ TestClock.adjust(100)
      checkAttempt(attempt)
    }
    const start = /* performance probe: definition budget */ performance.now()
    const signal = /* external deadline: hung listener */ AbortSignal.timeout(3000)
    import * as callbacks from 'node:timers'
    /* external deadline: abort hung child */ callbacks.setTimeout(abort, 500)
    /* external deadline: abort hung child */ globalThis.setTimeout(abort, 500)
    await /* external poll: child writes a file without a signal */ vi.waitFor(read, 500)
    await /* external poll: child writes a file without a signal */ vi.waitUntil(read, 500)
    await /* external poll: child writes a file without a signal */ vi.waitFor(read, {timeout: 500})
    await /* external poll: child writes a file without a signal */ vi.waitFor(read, {timeout: 500 as const} as const)
    await /* virtual timer: setup */ setTimeout(5)
    await /* external deadline: waiting */ setTimeout(5)
    TestClock.withLive(/* virtual timer: setup */ Effect.sleep(5))
    it.live.each([5])('wait', n => /* virtual timer: setup */ Effect.sleep(n))
    runLive('wait', () => /* virtual timer: setup */ Effect.sleep(5))
    effect('timeout', check, {timeout: 9000})
    layer(db, {timeout: 8000, excludeTestServices: true})(it => {
      beforeEach(setup)
      describe('group', { concurrent: true }, cases)
      it.effect('wait', () => /* virtual timer: setup */ Effect.sleep(5))
      it.effect('uses the same clock', layered)
    })
    layer(db, {excludeTestServices: true as const})(it => {
      it.effect('live', () => /* virtual timer: setup */ Effect.delay(action, 5))
    })
    const liveSettings = { excludeTestServices: true } as const
    const virtualSettings = { excludeTestServices: false as const }
    layer(db, liveSettings)(it => {
      it.effect('live', () => /* virtual timer: setup */ Effect.sleep(5))
    })
    layer(db, virtualSettings)(it => {
      it.effect('virtual', () => /* virtual timer: setup */ Effect.sleep(5))
    })
    layer(db, live ? { excludeTestServices: true } : {})(it => {
      it.effect('possibly live', () => /* virtual timer: setup */ Effect.sleep(5))
    })
    prop('retry', {timeout: input}, check, {retry: 2})
    await /* external poll: wait for writes */ vi.waitFor(read)
    await /* external poll: wait for writes */ vi.waitFor(read, {timeout: Infinity})
    await /* external poll: wait for writes */ vi.waitFor(read, {timeout: 0 as const} as const)
    await /* external poll: wait for writes */ vi.waitFor(read, {timeout: Number.NaN})
    await /* external poll: wait for writes */ vi.waitFor(read, {timeout: 1 / 0})
    test('flaky', {timeout: 4000}, check)
    test('other', check, 10 * 1000)
    Effect.retry(action, schedule)
    execFileSync(bin, args, {timeout: 1000})
    /* external deadline: stop a hung child */ execFileSync(bin, args, {timeout: 1000})
    const childOptions = { timeout: 1000 } as const
    spawn(bin, args, childOptions)
    /* external deadline: stop a hung child */ spawn(bin, args, childOptions)
    spawn(bin, args, slow ? {timeout: 5000} : {})
    import { fork } from 'node:child_process'
    fork(modulePath, childOptions)
    /* external deadline: stop a hung child */ fork(modulePath, args, childOptions)
    scope.fork(childOptions)
    it('stuck', () => {}, limit)
    while (!fiber.pollUnsafe()) await next()
    vi.setConfig({retry: 3})
    const config = { retry: 2 }
    vi.setConfig(config)
    beforeEach(cleanup, { signal })
    import runner, * as nt from 'node:test'
    nt.describe({ timeout: 500 }, setup)
    runner.suite({ signal }, setup)
    nt.test('child', t => t.waitFor(read))
    runner('default', { timeout: 500 }, ctx => ctx.waitFor(read))
    function parent(t = fallback) { return t.test('child', {signal}, child => child.waitFor(read)) }
    test('parent', parent)
    test(async context => { await context.waitFor(read) })
    test('ready', async t => {
      t.after(cleanup, { timeout: 60000 })
      await t.test({ timeout: 60000 }, async child => child.waitFor(read))
      await t.waitFor(() => assert.ok(ready))
      await /* external poll: child writes without a signal */ t.waitFor(read, { timeout: 500 })
      await /* external poll: child writes without a signal */ t.waitFor(read, { timeout: 0 })
      await receipt.waitFor(event)
    })
    // /* virtual timer: disabled example */
    Effect.sleep(10)
    read('https://example.org', /* virtual timer: expiry */
      Effect.sleep(10))
    read(\`first
      second\`, /* external deadline: stalled listener */ AbortSignal.timeout(500))
    const sample = \`setTimeout(\${Date.now()})\`
  `
  expect(
    findings({ path: '../../scripts/fixtures/check.ts', text }).map(
      (site) => site.split(' ')[1],
    ),
  ).toEqual([
    'Effect.sleep',
    'Effect.delay',
    'Effect.sleep',
    'Effect.sleep',
    'Effect.delay',
    'setTimeout',
    'setTimeout',
    'Effect.sleep',
    'Effect.sleep',
    'Effect.sleep',
    'timeout',
    'timeout',
    'Effect.sleep',
    'Effect.delay',
    'Effect.sleep',
    'Effect.sleep',
    'retry',
    'vi.waitFor',
    'vi.waitFor',
    'vi.waitFor',
    'vi.waitFor',
    'vi.waitFor',
    'timeout',
    'timeout',
    'Effect.retry',
    'execFileSync',
    'spawn',
    'spawn',
    'fork',
    'timeout',
    'fiber.pollUnsafe',
    'retry',
    'retry',
    'timeout',
    't.waitFor',
    'timeout',
    'ctx.waitFor',
    'child.waitFor',
    'context.waitFor',
    'timeout',
    'timeout',
    'child.waitFor',
    't.waitFor',
    't.waitFor',
    'Effect.sleep',
    'Date.now',
  ])
})
