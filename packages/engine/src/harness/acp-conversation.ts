import {
  ContentBlock,
  SessionUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import { Schema } from 'effect'
import { eventTypes } from '../store/event-types.ts'
import type { HarnessEvent } from './types.ts'

const knownKind = Schema.is(eventTypes['tool.call'].payload.fields.kind)
type Call = Extract<HarnessEvent, { type: 'tool_call' }>

function text(block: ContentBlock) {
  return ContentBlock.isText(block) ? block.text : ''
}

export function conversation() {
  const messages = new Map<string, string>()
  const calls = new Map<
    string,
    { title: string; name: string; kind: Call['kind']; started: boolean }
  >()
  const ended = new Set<string>()
  const summaries = new Map<string, string>()
  const settled = new Set<string>()

  function flush() {
    const events: HarnessEvent[] = []
    for (const text of messages.values())
      if (text) events.push({ type: 'message', text })
    messages.clear()
    return events
  }

  return (update: SessionUpdate | undefined): HarnessEvent[] => {
    if (!update) return flush()
    if (SessionUpdate.isAgentMessageChunk(update)) {
      const { messageId, content } = update
      messages.set(messageId, (messages.get(messageId) ?? '') + text(content))
    } else if (SessionUpdate.isAgentMessage(update)) {
      const { messageId, content } = update
      if (content !== undefined || !messages.has(messageId))
        messages.set(messageId, content?.map(text).join('') ?? '')
    } else if (SessionUpdate.isToolCallUpdate(update)) {
      const { toolCallId: id, status, kind, name, title } = update
      if (ended.has(id)) return []
      const call = calls.get(id) ?? {
        title: '',
        name: '',
        kind: 'other',
        started: false,
      }
      if (title !== undefined) call.title = title ?? ''
      if (name !== undefined) call.name = name ?? ''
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
      } as const
      if (!call.started) events.push({ ...report, status: 'started' })
      call.started = true
      if (terminal) {
        events.push({
          ...report,
          status: status === 'completed' ? 'completed' : 'failed',
        })
        calls.delete(id)
        ended.add(id)
      }
      return events
    } else if (SessionUpdate.isCompactionSummaryChunk(update)) {
      const { compactionId: id, content } = update
      if (!settled.has(id))
        summaries.set(id, (summaries.get(id) ?? '') + text(content))
    } else if (SessionUpdate.isCompactionUpdate(update)) {
      const { compactionId: id, status, summary } = update
      if (settled.has(id)) return []
      if (summary !== undefined)
        summaries.set(id, summary?.map(text).join('') ?? '')
      if (
        status !== 'completed' &&
        status !== 'failed' &&
        status !== 'cancelled'
      )
        return []
      const final = summaries.get(id)
      summaries.delete(id)
      settled.add(id)
      if (status === 'completed')
        return [
          ...flush(),
          { type: 'compaction', ...(final && { summary: final }) },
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
    } else if (SessionUpdate.isStateUpdate(update) && update.state === 'idle')
      return flush()
    return []
  }
}
