import {
  RequestError,
  SessionUpdate,
  StateUpdate,
} from '@agentclientprotocol/sdk/experimental/v2'
import { Deferred, Effect, Predicate } from 'effect'
import type { HarnessError } from './types.ts'

type Answer = Deferred.Deferred<
  'during_turn' | 'next_turn' | 'not_delivered',
  HarnessError
>
type Submission = { answer: Answer; turn: number | undefined; before: number }
type Echo = { turn: number | undefined; position: number }

function refused(error: unknown) {
  if (!(error instanceof RequestError)) return false
  return (
    error.code === -32800 ||
    error.code === -32602 ||
    (error.code === -32603 &&
      Predicate.isObject(error.data) &&
      (error.data.lifecycle === 'refused' ||
        error.data.lifecycle === 'discarded'))
  )
}

export function acpPrompts(
  submit: (message: string, key: string) => Promise<{ messageId: string }>,
  protocol: (cause: unknown) => void,
  reserve: (bytes: number) => boolean,
) {
  const answers = new Map<string, Answer>()
  const pending = new Set<Submission>()
  const messages = new Map<string, Submission | Echo | 'matched'>()
  let delivered = 0
  let turn: number | undefined
  let started = 0
  let expected = 0

  // Why: the prompt reply names the insertion, but can arrive on either
  // side of idle. Only the root echo places the message in the conversation.
  function remember(id: string, evidence: Submission | Echo) {
    if (messages.size >= expected)
      return protocol('Unmatched ACP prompt receipt.')
    if (reserve(64 + Buffer.byteLength(id))) messages.set(id, evidence)
  }

  function match(id: string, submission: Submission, echo: Echo) {
    if (echo.position <= submission.before)
      return protocol('Reused ACP message id.')
    const joined =
      submission.turn !== undefined && submission.turn === echo.turn
    pending.delete(submission)
    messages.set(id, 'matched')
    Deferred.doneUnsafe(
      submission.answer,
      Effect.succeed(joined ? 'during_turn' : 'next_turn'),
    )
  }

  function update(event: SessionUpdate) {
    if (SessionUpdate.isStateUpdate(event)) {
      if (StateUpdate.isIdle(event)) turn = undefined
      else if (
        StateUpdate.isRunning(event) ||
        StateUpdate.isRequiresAction(event)
      )
        turn ??= ++started
    }
    if (
      !SessionUpdate.isUserMessage(event) &&
      !SessionUpdate.isUserMessageChunk(event)
    )
      return
    const id = event.messageId
    const previous = messages.get(id)
    if (
      delivered === expected ||
      previous === 'matched' ||
      (previous && 'position' in previous)
    )
      return
    const echo = { turn, position: ++delivered }
    if (previous) match(id, previous, echo)
    else remember(id, echo)
  }

  function begin(key: string) {
    const answer: Answer = Deferred.makeUnsafe()
    answers.set(key, answer)
    return answer
  }

  function send(message: string, key: string, answer: Answer) {
    const submission = { answer, turn, before: delivered }
    pending.add(submission)
    expected++
    // Why: interrupting a waiter must not lose the result or replay its key.
    void submit(message, key).then(
      ({ messageId }) => {
        if (!pending.has(submission)) return
        const previous = messages.get(messageId)
        if (!previous) return remember(messageId, submission)
        if (previous === 'matched' || 'answer' in previous)
          return protocol('Duplicate ACP prompt receipt.')
        match(messageId, submission, previous)
      },
      (error) => {
        if (!pending.has(submission)) return
        if (!refused(error)) return protocol(error)
        expected--
        // Why: the wrapper cannot reject an inserted prompt. An echo may
        // belong to another send, but a surplus contradicts the rejection.
        if (messages.size > expected) return protocol(error)
        pending.delete(submission)
        Deferred.doneUnsafe(answer, Effect.succeed('not_delivered'))
      },
    )
    return Deferred.await(answer)
  }

  function close(error?: HarnessError) {
    const result = error
      ? Effect.fail(error)
      : Effect.succeed('not_delivered' as const)
    for (const answer of answers.values()) Deferred.doneUnsafe(answer, result)
    pending.clear()
  }
  return {
    begin,
    send,
    update,
    close,
    saved: (key: string) => answers.get(key),
    firstPending: () => pending.values().next().value?.answer,
    delivered: () => delivered,
    currentTurn: () => turn,
  }
}
