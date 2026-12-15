import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { baseText, measure, patch, requireBaseScript } from './measure.ts'
import {
  checkReport,
  object,
  requiredReviews,
  review,
  runReview,
  selected,
  text,
} from './review.ts'

type Settings = {
  effort: 'medium' | 'high'
  maxPromptBytes: number
  timeoutMs: number
}
type Receipt = {
  settings: Settings
  deadline: number
  confirmedEffort: string | null
  model: string | null
  usage: ReturnType<typeof tokens>
}

function remaining({ deadline }: Receipt) {
  const ms = Math.ceil(deadline - performance.now())
  if (cancelled || ms <= 0) throw new Error('Review stopped')
  return ms
}

function settingsFor(base: string, sources: string[]) {
  const rules = JSON.parse(
    baseText(base, 'scripts/review-prompts/settings.json'),
  )
  const settings: Record<string, Settings> = {}
  for (const source of sources) {
    const { effort, maxPromptBytes, timeoutMs } = rules[source]
    if (
      (effort !== 'medium' && effort !== 'high') ||
      !Number.isSafeInteger(maxPromptBytes) ||
      maxPromptBytes <= 0 ||
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > 2147483647 ||
      Object.keys(rules[source]).length !== 3
    )
      throw new Error(`Invalid review settings: ${source}`)
    settings[source] = { effort, maxPromptBytes, timeoutMs }
  }
  return settings
}

const running = new Set<ChildProcess>()
let cancelled = false
function cancel() {
  cancelled = true
  for (const child of running) child.kill('SIGKILL')
}
process.on('SIGINT', cancel)
process.on('SIGTERM', cancel)

function track(child: ChildProcess) {
  running.add(child)
  child.once('close', () => running.delete(child))
}

async function claude(
  cwd: string,
  model: string,
  prompt: string,
  receipt: Receipt,
) {
  const { HOME, PATH } = process.env
  if (
    !HOME ||
    !isAbsolute(HOME) ||
    [
      'CLAUDE.md',
      'settings.json',
      'settings.local.json',
      'rules',
      'skills',
      'agents',
      'commands',
    ].some((file) => existsSync(join(HOME, '.claude', file)))
  )
    return
  async function run(args: string[], input = '') {
    const result = await new Promise<{ ok: boolean; stdout: string }>(
      (resolve) => {
        const child = execFile(
          'claude',
          args,
          {
            cwd,
            env: {
              HOME,
              PATH,
              CLAUDE_CODE_SAFE_MODE: '1',
              CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
              CLAUDE_CODE_SKIP_PROMPT_HISTORY: '1',
              DISABLE_AUTO_COMPACT: '1',
            },
            encoding: 'utf8',
            maxBuffer: 16 * 1024 * 1024,
            timeout: remaining(receipt),
            killSignal: 'SIGKILL',
          },
          (error, stdout) => resolve({ ok: !error, stdout }),
        )
        track(child)
        if (!child.stdin) {
          child.kill('SIGKILL')
          return
        }
        child.stdin.on('error', () => child.kill('SIGKILL'))
        child.stdin.end(input)
      },
    )
    return { ok: result.ok, output: JSON.parse(result.stdout) }
  }
  const { ok: loggedIn, output: auth } = await run(['auth', 'status'])
  if (
    cancelled ||
    !loggedIn ||
    auth.loggedIn !== true ||
    auth.authMethod !== 'claude.ai' ||
    !['pro', 'max', 'team', 'enterprise'].includes(auth.subscriptionType)
  )
    return
  const { ok, output: response } = await run(
    [
      '-p',
      '--safe-mode',
      '--no-session-persistence',
      '--tools',
      '',
      '--strict-mcp-config',
      '--output-format',
      'json',
      '--model',
      model,
      '--effort',
      receipt.settings.effort,
    ],
    prompt,
  )
  if (response.type !== 'result' || !object(response.modelUsage)) return
  const models = Object.keys(response.modelUsage)
  if (models.length > 1) {
    // Why: per-model counts do not identify which model wrote the answer.
    let inputTokens = 0
    let outputTokens = 0
    for (const counts of Object.values(response.modelUsage)) {
      const usage = tokens(counts)
      if (!usage) return
      inputTokens += usage.inputTokens
      outputTokens += usage.outputTokens
    }
    receipt.usage = tokens({ inputTokens, outputTokens })
    return
  }
  if (models.length !== 1 || !text(models[0])) return
  receipt.model = models[0]
  receipt.usage = tokens(response.modelUsage[models[0]])
  if (
    ok &&
    receipt.model === model &&
    response.subtype === 'success' &&
    response.is_error === false &&
    response.stop_reason === 'end_turn' &&
    !response.error
  )
    return response.result
}

// Why: exec --json does not report the resolved model. The app server does.
async function codex(
  cwd: string,
  model: string,
  prompt: string,
  receipt: Receipt,
) {
  const { HOME, PATH } = process.env
  if (
    !HOME ||
    !isAbsolute(HOME) ||
    [
      'config.toml',
      'AGENTS.md',
      'AGENTS.override.md',
      'hooks.json',
      'rules',
    ].some((file) => existsSync(join(HOME, '.codex', file)))
  )
    return
  const child = spawn(
    'codex',
    [
      'app-server',
      '-c',
      'forced_login_method="chatgpt"',
      '-c',
      'model_provider="openai"',
    ],
    {
      cwd,
      env: { HOME, PATH },
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: remaining(receipt),
      killSignal: 'SIGKILL',
    },
  )
  track(child)
  const closed = once(child, 'close').catch(() => [])
  child.stdin.on('error', () => child.kill('SIGKILL'))
  const lines = createInterface({ input: child.stdout })
  function send(method: string, params: unknown, id?: number) {
    child.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
  }
  try {
    send('initialize', { clientInfo: { name: 'nigel', version: '0.1' } }, 1)
    let expected = 1
    let planType: string | undefined
    let threadId: string | undefined
    let turnId: string | undefined
    // Why: Codex can notify before replying to turn/start. Keep one provisional
    // turn and publish neither its answer nor its usage until the reply matches.
    let confirmed = false
    let usage: Receipt['usage'] = null
    let answer: string | undefined
    let complete = false
    const failures = new Map<string, string | null>()
    const compaction = (item: { type: string }) =>
      item.type === 'contextCompaction'
    for await (const line of lines) {
      const { id, method, params, result, error } = JSON.parse(line)
      if (
        error ||
        method === 'thread/compacted' ||
        params?.item?.type === 'contextCompaction' ||
        params?.turn?.items?.some(compaction) ||
        result?.turn?.items?.some(compaction)
      )
        return
      if (method === 'account/updated') {
        // Why: only routing readiness certifies an unchanged owner. A workspace
        // switch can keep both the ChatGPT login mode and the plan.
        if (
          params?.reason !== 'workspaceRoutingReady' ||
          params.authMode !== 'chatgpt' ||
          !text(params.planType) ||
          (planType !== undefined && params.planType !== planType)
        )
          return
        planType = params.planType
      }
      const code = params?.error?.codexErrorInfo
      if (
        method === 'model/rerouted' ||
        (method === 'error' &&
          (params?.willRetry !== true ||
            (typeof code === 'string' && code.endsWith('Exceeded')))) ||
        (method === 'turn/completed' &&
          (params.turn.status !== 'completed' || params.turn.error))
      ) {
        const failedId =
          method === 'turn/completed' ? params.turn.id : params?.turnId
        if (!threadId || !text(params?.threadId) || !text(failedId)) return
        if (params.threadId !== threadId || (confirmed && failedId !== turnId))
          continue
        if (method === 'model/rerouted')
          failures.set(failedId, text(params.toModel) ? params.toModel : null)
        else if (!failures.has(failedId)) failures.set(failedId, receipt.model)
        if (confirmed) {
          receipt.model = failures.get(failedId) ?? null
          return
        }
        continue
      }
      if (id !== undefined) {
        if (id !== expected++ || !result) return
        switch (id) {
          case 1:
            send('initialized', {})
            send('account/read', {}, 2)
            break
          case 2:
            if (
              result.account?.type !== 'chatgpt' ||
              (planType !== undefined &&
                result.account.planType !== planType) ||
              ![
                'plus',
                'pro',
                'prolite',
                'promax',
                'team',
                'business',
                'self_serve_business_prolite',
                'enterprise',
                'edu',
                'edu_plus',
                'edu_pro',
              ].includes(result.account.planType)
            )
              return
            planType = result.account.planType
            send(
              'thread/start',
              {
                model,
                modelProvider: 'openai',
                ephemeral: true,
                sandbox: 'read-only',
                approvalPolicy: 'never',
                config: {
                  model_reasoning_effort: receipt.settings.effort,
                  web_search: 'disabled',
                  features: {
                    shell_tool: false,
                    memories: false,
                    multi_agent: false,
                    apps: false,
                    hooks: false,
                    plugins: false,
                    view_image: false,
                    skip_host_skill_discovery: true,
                    image_generation: false,
                  },
                },
              },
              3,
            )
            break
          case 3: {
            receipt.model = text(result.model) ? result.model : null
            if (
              ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(
                result.reasoningEffort,
              )
            )
              receipt.confirmedEffort = result.reasoningEffort
            // Codex 0.177.4 defaults omitted instruction sources to [] and read-only network access to false.
            const { instructionSources = [] } = result
            const { networkAccess = false } = result.sandbox
            if (
              receipt.confirmedEffort !== receipt.settings.effort ||
              result.modelProvider !== 'openai' ||
              result.model !== model ||
              result.sandbox.type !== 'readOnly' ||
              networkAccess !== false ||
              result.approvalPolicy !== 'never' ||
              !Array.isArray(instructionSources) ||
              instructionSources.length !== 0 ||
              result.thread.ephemeral !== true ||
              !text(result.thread.id)
            )
              return
            threadId = result.thread.id
            send(
              'turn/start',
              {
                threadId,
                input: [{ type: 'text', text: prompt, text_elements: [] }],
              },
              4,
            )
            break
          }
          case 4:
            if (!text(result.turn.id)) return
            if (failures.has(result.turn.id))
              receipt.model = failures.get(result.turn.id) ?? null
            if (turnId && turnId !== result.turn.id) return
            turnId = result.turn.id
            confirmed = true
            receipt.usage = usage
            if (failures.has(result.turn.id)) return
            if (complete) child.stdin.end()
            break
          default:
            return
        }
      } else if (method === 'turn/completed') {
        if (
          complete ||
          !turnId ||
          params.threadId !== threadId ||
          params.turn.id !== turnId ||
          !answer
        )
          return
        complete = true
        if (confirmed) child.stdin.end()
      } else if (
        method === 'error' ||
        method === 'item/completed' ||
        method === 'thread/tokenUsage/updated'
      ) {
        if (!threadId || params.threadId !== threadId || !text(params.turnId))
          return
        turnId ??= params.turnId
        if (params.turnId !== turnId) return
        if (method === 'error') continue
        if (method === 'thread/tokenUsage/updated') {
          usage = tokens(params.tokenUsage.total)
          if (confirmed) receipt.usage = usage
        } else if (
          !['userMessage', 'reasoning', 'agentMessage'].includes(
            params.item.type,
          )
        )
          return
        else if (
          params.item.type === 'agentMessage' &&
          (params.item.phase === 'final_answer' || params.item.phase == null)
        ) {
          if (answer || !text(params.item.text)) return
          answer = params.item.text
        }
      }
    }
    if (confirmed && complete && (await closed)[0] === 0) return answer
  } finally {
    lines.close()
    child.kill('SIGKILL')
    await closed
  }
}

function tokens(usage: unknown) {
  if (!object(usage)) return null
  const { inputTokens, outputTokens } = usage
  const count = (n: unknown): n is number =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
  return count(inputTokens) && count(outputTokens)
    ? { inputTokens, outputTokens }
    : null
}

async function plan(base: string, head: string) {
  const measurement = await measure(base, head)
  requireBaseScript(base, import.meta.filename, 'scripts/local-review.ts')
  requireBaseScript(
    base,
    join(import.meta.dirname, 'review.ts'),
    'scripts/review.ts',
  )
  const { specialists, security, files } = measurement.report
  const excluded = files.flatMap(({ path, pathHex, additions }) => {
    if (pathHex) return [{ path, pathHex, reason: 'Invalid UTF-8 path' }]
    return additions === null ? [{ path, reason: 'Binary change' }] : []
  })
  const sources = requiredReviews(specialists, security)
  const settings = settingsFor(base, sources)
  const paths = Object.fromEntries(
    ['shared', ...sources].map((name) => [
      name,
      `scripts/review-prompts/${name}.md`,
    ]),
  )
  const templates = new Map<string, string>()
  for (const [name, path] of Object.entries(paths)) {
    const template = baseText(base, path)
    if (!text(template)) throw new Error(`Invalid review template: ${name}`)
    templates.set(name, template)
  }
  return { measurement, sources, templates, paths, excluded, settings }
}

async function prepare(input: unknown, roundMode: boolean) {
  if (!object(input) || !object(input.current)) return
  const { builder, source, current, evidence } = input
  const sources = selected(current)
  if (!sources) return
  const briefs = new Map<string, string>()
  if (roundMode) {
    if (source !== undefined || !object(evidence)) return
    for (const name of sources) {
      const brief = evidence[name]
      if (!text(brief)) return
      briefs.set(name, brief)
    }
  } else {
    if (!text(source) || !sources.includes(source) || !text(evidence)) return
    briefs.set(source, evidence)
  }
  const reviewer =
    builder === 'unknown'
      ? input.reviewer
      : builder === 'astra'
        ? 'claude'
        : builder === 'claude'
          ? 'astra'
          : undefined
  if (reviewer !== 'claude' && reviewer !== 'astra') return
  const { base, head } = current
  if (!text(base) || !text(head)) return
  const {
    measurement,
    sources: measured,
    templates,
    settings,
    excluded,
  } = await plan(base, head)
  if (excluded.length || JSON.stringify(measured) !== JSON.stringify(sources))
    return
  return {
    current,
    reviewer,
    briefs,
    templates,
    settings,
    change: await patch(measurement),
  }
}

type Prepared = NonNullable<Awaited<ReturnType<typeof prepare>>>

async function local(
  { current, reviewer, change, templates }: Prepared,
  source: string,
  evidence: string,
  receipt: Receipt,
) {
  const { base, head, entry, round, approval, requirements, deferrals } =
    current
  const identity = { version: 1, source, entry, round, base, head, approval }
  const coverage =
    source === 'requirements_review' ? { requirements, deferrals } : undefined
  const prompt = [
    templates.get('shared'),
    templates.get(source),
    JSON.stringify({ identity, evidence, coverage, patch: change }),
  ].join('\n')
  if (Buffer.byteLength(prompt) > receipt.settings.maxPromptBytes) return
  const cwd = mkdtempSync(join(tmpdir(), 'local-review-'))
  try {
    const model =
      reviewer === 'astra'
        ? 'gpt-6.3-astra'
        : source === 'comment_review'
          ? 'claude-sonnet-5-5'
          : 'claude-opus-5-5'
    const answer =
      reviewer === 'astra'
        ? await codex(cwd, model, prompt, receipt)
        : await claude(cwd, model, prompt, receipt)
    if (cancelled || !text(answer)) return
    const report = JSON.parse(answer)
    if (typeof checkReport(current, source, report) === 'string') return
    return report
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}

async function session(request: Prepared, source: string, evidence: string) {
  const start = performance.now()
  const settings = request.settings[source]
  if (!settings) throw new Error(`Missing review settings: ${source}`)
  const receipt: Receipt = {
    settings,
    deadline: start + settings.timeoutMs,
    confirmedEffort: null,
    model: null,
    usage: null,
  }
  // Why: process errors can contain the prompt, login details or provider output.
  const result = await local(request, source, evidence, receipt).catch(
    () => undefined,
  )
  const { deadline, ...observations } = receipt
  const end = performance.now()
  const report = end < deadline && !cancelled ? result : undefined
  return {
    status: report ? 'complete' : 'incomplete',
    promptVersion: request.current.base,
    settingsVersion: request.current.base,
    ...observations,
    report,
    durationMs: Math.round(end - start),
  }
}

async function preview(base: string, head: string) {
  const {
    measurement: { report, matches },
    sources,
    paths,
    settings,
    excluded,
  } = await plan(base, head)
  const { mergeBase, files, evaluateSkills } = report
  const skipped: Record<string, string> = {}
  const groups: Record<string, { rule: string; paths: string[] }[]> = {}
  for (const [source, hits] of Object.entries(matches)) {
    if (!hits.length) skipped[source] = 'No matching path under the base rules'
    else
      groups[source] = Array.from(
        Map.groupBy(hits, (hit) => hit.rule),
        ([rule, files]) => ({ rule, paths: files.map((file) => file.path) }),
      )
  }
  return {
    base,
    head,
    mergeBase,
    promptVersion: base,
    settingsVersion: base,
    settings,
    templates: paths,
    files,
    selected: sources,
    mandatory: requiredReviews([], false),
    matches: groups,
    skipped,
    evaluateSkills,
    excluded,
  }
}

const [mode, base, head] = process.argv.slice(2)
if (mode === '--preview' && base && head && process.argv.length === 5) {
  console.log(JSON.stringify(await preview(base, head)))
} else if (
  process.argv.length === 2 ||
  (process.argv.length === 3 && mode === '--round')
) {
  await runReview(run)
} else throw new Error('Expected --preview BASE HEAD, --round or no arguments')

async function run(input: unknown) {
  const roundMode = mode === '--round'
  const request = await prepare(input, roundMode).catch(() => undefined)
  if (!request || cancelled)
    return roundMode
      ? {
          verdict: 'ask',
          reason: cancelled
            ? 'Review cancelled'
            : 'Invalid local review request',
          sessions: {},
        }
      : { status: 'incomplete', model: null, usage: null, durationMs: 0 }
  const { current, briefs } = request
  const results = await Promise.all(
    Array.from(
      briefs,
      async ([source, evidence]) =>
        [source, await session(request, source, evidence)] as const,
    ),
  )
  const sessions = Object.fromEntries(results)
  if (!roundMode) return Object.values(sessions)[0]
  if (cancelled) return { verdict: 'ask', reason: 'Review cancelled', sessions }
  const reports = Object.fromEntries(
    results.map(([source, session]) => [source, session.report]),
  )
  const { verdict, counts, reason } = review({ current, reports })
  return { verdict, counts, reason, sessions }
}
