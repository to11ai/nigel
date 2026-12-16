import { isDeepStrictEqual } from 'node:util'
import {
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  RequestPermissionSubject,
  type ToolCallUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import { Predicate } from 'effect'
import type { EngineTools, HarnessEvent, Session } from './types.ts'

type Decision = Parameters<Session['decidePermission']>[1]
type Permission = Extract<HarnessEvent, { type: 'permission' }>

function operation(
  call: ToolCallUpdate,
  tools: EngineTools['tools'],
): Pick<Permission, 'kind' | 'subject' | 'source'> | undefined {
  const { name, kind, rawInput } = call
  if (kind === 'other' && name) {
    const tool = tools.find((tool) => name === `mcp__nigel__${tool.name}`)
    if (tool)
      return {
        kind,
        subject: name,
        source: { server: 'nigel', tool: tool.name },
      }
  }
  if (!Predicate.isObject(rawInput)) return
  if ('command' in rawInput && 'file_path' in rawInput) return
  if (
    name === 'Bash' &&
    kind === 'execute' &&
    Predicate.isString(rawInput.command)
  )
    return { kind, subject: rawInput.command }
  if (
    ((name === 'Read' && kind === 'read') ||
      ((name === 'Write' || name === 'Edit') && kind === 'edit')) &&
    Predicate.isString(rawInput.file_path)
  )
    return { kind, subject: rawInput.file_path }
}

const cancelled = { outcome: { outcome: 'cancelled' } } as const

function conflicts(call: ToolCallUpdate, patch: ToolCallUpdate) {
  // A null patch clears a known value. A cleared field binds nothing.
  return (['name', 'kind', 'rawInput'] as const).some(
    (key) =>
      call[key] != null &&
      patch[key] !== undefined &&
      !isDeepStrictEqual(call[key], patch[key]),
  )
}

function inactive(status: ToolCallUpdate['status']) {
  return (
    status != null && !['pending', 'in_progress', 'paused'].includes(status)
  )
}

export function acpPermissions(
  tools: EngineTools['tools'],
  emit: (event: HarnessEvent) => void,
) {
  let next = 0
  const pending = new Map<string, (decision?: Decision) => void>()
  const calls = new Map<string, ToolCallUpdate>()
  const waiting = new Map<
    string,
    { call: ToolCallUpdate; withdraw: () => void }
  >()

  function refuse() {
    emit({
      type: 'notice',
      text: 'Cancelled an ACP permission request without a unique operation or one-shot choice.',
    })
    return cancelled
  }

  function update(patch: ToolCallUpdate) {
    const { toolCallId, status } = patch
    const open = waiting.get(toolCallId)
    const previous = calls.get(toolCallId)
    if (inactive(previous?.status)) return
    if (inactive(status)) {
      open?.withdraw()
      calls.set(toolCallId, { toolCallId, status })
      return
    }
    if (
      open &&
      (conflicts(open.call, patch) || (previous && conflicts(previous, patch)))
    )
      open.withdraw()
    const { name, kind, rawInput } = { ...previous, ...patch }
    calls.set(toolCallId, {
      toolCallId,
      name,
      kind,
      rawInput,
      status: status ?? previous?.status,
    })
  }

  function request(
    { subject, title, options }: RequestPermissionRequest,
    signal: AbortSignal,
  ) {
    if (signal.aborted) return cancelled
    if (!subject || !RequestPermissionSubject.isToolCall(subject))
      return refuse()
    const patch = subject.toolCall
    const { toolCallId } = patch
    const open = waiting.get(toolCallId)
    if (open) {
      open.withdraw()
      return refuse()
    }
    const previous = calls.get(toolCallId)
    if (
      inactive(previous?.status) ||
      inactive(patch.status) ||
      (previous && conflicts(previous, patch))
    )
      return refuse()
    const call = { ...previous, ...patch }
    const target = operation(call, tools)
    if (!toolCallId.trim() || !target?.subject.trim()) return refuse()

    const id = String(++next)
    return new Promise<RequestPermissionResponse>((resolve) => {
      const withdraw = () => finish()
      function finish(decision?: Decision) {
        pending.delete(id)
        waiting.delete(toolCallId)
        signal.removeEventListener('abort', withdraw)
        if (!decision) return resolve(cancelled)
        const kind = decision === 'allow' ? 'allow_once' : 'reject_once'
        const matches = options.filter((option) => option.kind === kind)
        const optionId = matches[0]?.optionId
        if (
          matches.length !== 1 ||
          !optionId?.trim() ||
          options.filter((option) => option.optionId === optionId).length !== 1
        )
          return resolve(refuse())
        resolve({ outcome: { outcome: 'selected', optionId } })
      }
      pending.set(id, finish)
      waiting.set(toolCallId, { call, withdraw })
      signal.addEventListener('abort', withdraw, { once: true })
      emit({ type: 'permission', id, title, ...target })
    })
  }

  return {
    request,
    update,
    decide: (id: string, decision: Decision) => pending.get(id)?.(decision),
    close() {
      for (const withdraw of pending.values()) withdraw()
    },
  }
}
