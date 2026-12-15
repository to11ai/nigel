import {
  BackgroundWork,
  ContentBlock,
  SessionUpdate,
  StateUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import { Schema } from 'effect'
import { eventTypes } from '../store/event-types.ts'
import { claudeStop } from './claude-stop.ts'
import { claudeUsage, snapshots } from './claude-usage.ts'
import type { HarnessEvent } from './types.ts'

const knownKind = Schema.is(eventTypes['tool.call'].payload.fields.kind)
type Call = Extract<HarnessEvent, { type: 'tool_call' }>

function text(block: ContentBlock) {
  return ContentBlock.isText(block) ? block.text : ''
}

// Charge for the entry even when its id and text are empty.
const idBytes = (id: string) => 64 + Buffer.byteLength(id)
type Texts = Map<string, { value: string; bytes: number }>

export function conversation(
  builtins: readonly string[],
  engine: ReadonlySet<string>,
) {
  function source(name: string) {
    if (!name.trim() || builtins.includes(name)) return {}
    const tool = name.slice('mcp__nigel__'.length)
    if (name.startsWith('mcp__nigel__') && engine.has(tool))
      return { source: { server: 'nigel', tool } }
    return { source: 'prohibited' as const }
  }

  const snapshot = snapshots()
  let retained = 0
  let active = false
  let lastDelivered = 0
  const messages: Texts = new Map()
  const calls = new Map<
    string,
    { title: string; name: string; kind: Call['kind']; started: boolean }
  >()
  const ended = new Set<string>()
  const summaries: Texts = new Map()
  const settled = new Set<string>()

  function store(map: Texts, id: string, value: string, append: boolean) {
    const previous = map.get(id)
    if (previous === undefined) retained += idBytes(id)
    else if (!append) retained -= previous.bytes
    // Why only the new text: rescanning the prefix for every chunk is quadratic.
    const bytes = Buffer.byteLength(value)
    retained += bytes
    if (append && previous) {
      previous.value += value
      previous.bytes += bytes
    } else map.set(id, { value, bytes })
  }

  function flush() {
    const events: HarnessEvent[] = []
    for (const [id, { value: text, bytes }] of messages) {
      retained -= idBytes(id) + bytes
      if (text) events.push({ type: 'message', text })
    }
    messages.clear()
    return events
  }

  function collect(
    update: SessionUpdate | undefined,
    delivered = 0,
  ): HarnessEvent[] {
    if (!update) return flush()
    if (SessionUpdate.isAgentMessageChunk(update)) {
      const { messageId, content } = update
      store(messages, messageId, text(content), true)
    } else if (SessionUpdate.isAgentMessage(update)) {
      const { messageId, content } = update
      if (content !== undefined || !messages.has(messageId))
        store(messages, messageId, content?.map(text).join('') ?? '', false)
    } else if (SessionUpdate.isToolCallUpdate(update)) {
      const { toolCallId: id, status, kind } = update
      if (ended.has(id)) return []
      if (!calls.has(id)) retained += idBytes(id)
      const call = calls.get(id) ?? {
        title: '',
        name: '',
        kind: 'other',
        started: false,
      }
      for (const field of ['title', 'name'] as const) {
        const value = update[field]
        if (value === undefined) continue
        retained +=
          Buffer.byteLength(value ?? '') - Buffer.byteLength(call[field])
        call[field] = value ?? ''
      }
      if (kind !== undefined) call.kind = knownKind(kind) ? kind : 'other'
      calls.set(id, call)
      const terminal =
        status === 'completed' || status === 'failed' || status === 'cancelled'
      if (
        !terminal &&
        (call.started || (status !== 'in_progress' && status !== 'paused'))
      )
        return []
      const events = flush()
      const report = {
        type: 'tool_call',
        id,
        title: call.title || call.name,
        kind: call.kind,
        ...source(call.name),
      } as const
      if (!call.started) events.push({ ...report, status: 'started' })
      call.started = true
      if (terminal) {
        events.push({
          ...report,
          status: status === 'completed' ? 'completed' : 'failed',
        })
        retained -= Buffer.byteLength(call.title) + Buffer.byteLength(call.name)
        calls.delete(id)
        ended.add(id)
      }
      return events
    } else if (SessionUpdate.isCompactionSummaryChunk(update)) {
      const { compactionId: id, content } = update
      if (!settled.has(id)) store(summaries, id, text(content), true)
    } else if (SessionUpdate.isCompactionUpdate(update)) {
      const { compactionId: id, status, summary } = update
      if (settled.has(id)) return []
      if (summary !== undefined || !summaries.has(id))
        store(summaries, id, summary?.map(text).join('') ?? '', false)
      if (
        status !== 'completed' &&
        status !== 'failed' &&
        status !== 'cancelled'
      )
        return []
      const final = summaries.get(id)
      retained -= final?.bytes ?? 0
      summaries.delete(id)
      settled.add(id)
      if (status === 'completed')
        return [
          ...flush(),
          { type: 'compaction', ...(final?.value && { summary: final.value }) },
        ]
    } else if (SessionUpdate.isNotice(update)) {
      const { title, description } = update
      return [
        ...flush(),
        {
          type: 'notice',
          text: description ? `${title}\n${description}` : title,
        },
      ]
    } else if (SessionUpdate.isUsageUpdate(update)) {
      return snapshot(update)
    } else if (SessionUpdate.isStateUpdate(update)) {
      if (StateUpdate.isRunning(update) || StateUpdate.isRequiresAction(update))
        active = true
      if (!StateUpdate.isIdle(update)) return []
      const events = flush()
      if (!active) return events
      active = false
      events.push(claudeUsage(update))
      events.push({
        type: 'turn_end',
        delivered,
        ...(lastDelivered === delivered && { unprompted: true }),
        ...claudeStop(update),
        background: (update.background ?? []).map((work) => {
          if (BackgroundWork.isToolCall(work)) return work.toolCallId
          if (BackgroundWork.isTerminal(work)) return work.terminalId
          if (BackgroundWork.isSubagent(work)) return work.sessionId
          return work.type
        }),
      })
      lastDelivered = delivered
      return events
    }
    return []
  }

  function finish() {
    const events = flush()
    if (active) events.push({ type: 'usage', partial: true })
    return events
  }

  return { collect, finish, retainedBytes: () => retained }
}
