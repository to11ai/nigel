// The default numbers that the code reads, one key for each part. The table
// of default numbers in docs/design/implementation.md holds the same numbers,
// and a number changes in both together.

import {
  definitionLimits,
  eventLimits,
  expressionLimits,
} from '../definition/limits.ts'
import { canonicalLimits } from './canonical.ts'

// What a runner appends: the agent messages and tool calls that one attempt
// stores, the bytes of the text of one agent message or one summary of a
// compaction in UTF-8, the bytes of one tool call event in its canonical
// form and of the text of one output event in UTF-8, the events of one
// batch, the bytes of the key of a batch in UTF-8, and the bytes of the
// usage of one attempt in its canonical form.
const runs = {
  messages: 50_000,
  textBytes: 64 * 1024,
  eventBytes: 16 * 1024,
  batchEvents: 500,
  keyBytes: 200,
  usageBytes: 64 * 1024,
} as const

export const defaults = {
  stopNoticeMs: 10_000,
  cases: { inactivityMs: 30_000 },
  controlBytes: {
    definition: 32 * 1024 * 1024,
    task: 2 * 1024 * 1024,
    signal: 1024 * 1024,
    other: 512 * 1024,
  },
  newTask: {
    titleBytes: 1024,
    bodyBytes: 256 * 1024,
    labels: 100,
    labelBytes: 256,
    needs: 100,
  },
  health: { replyBytes: 64 * 1024, timeoutMs: 5_000 },
  creationReplyBytes: 64 * 1024,
  applications: { concurrent: 2 },
  downloads: { concurrent: 8, removalCheckMs: 250 },
  live: {
    waits: 64,
    streams: 64,
    heartbeatMs: 15_000,
    writeMs: 60_000,
    waitMs: 30_000,
    pollMs: 5000,
    disconnectedMs: 300,
    reconnectMs: 1000,
    maxReconnectMs: 15_000,
  },
  inspection: { replyBytes: 64 * 1024 * 1024, recentTasks: 20 },
  verificationReplyBytes: 4 * 1024 * 1024,
  mcp: { bodyBytes: 8 * 1024 * 1024, outstanding: 4 },
  plugins: { cleanupMs: 15_000 },
  fileChunkBytes: 256 * 1024,
  local: { warmMs: 7_200_000, killDelayMs: 5_000, drainBytes: 1024 * 1024 },
  // The limits of a value that is written in the canonical form.
  canonical: canonicalLimits,
  // Page and reply limits, canonical payload bytes and the longest cursor.
  thread: {
    page: 500,
    pageBytes: 4 * 1024 * 1024,
    replyBytes: 8 * 1024 * 1024,
    payload: eventLimits.payloadBytes,
    cursorChars: eventLimits.cursorChars,
  },
  // The bytes of the text of one stored content in UTF-8.
  content: { bytes: 16 * 1024 * 1024 },
  // The limits of a definition.
  definition: definitionLimits,
  // The limits of an expression.
  expression: expressionLimits,
  // The entries of one stage per task, across rounds and loops.
  engine: { stageEntries: 5 },
  // The attempts of an action in the background, and the pause after a
  // failed one: it starts at the first pause and doubles, up to the longest.
  background: { attempts: 8, firstPauseMs: 5_000, longestPauseMs: 600_000 },
  // The bytes of one result in UTF-8, the refused results of one run, the
  // last of which fails it, and the valid results of one run, after which a
  // further one is refused. The `document` of an artifact can be as long as
  // a result. The time limit of an agent run whose agent names no budget.
  run: {
    resultBytes: 256 * 1024,
    refusedResults: 3,
    validResults: 20,
    agentTimeMs: 7_200_000,
  },
  // The lease of an attempt, the interval at which a runner renews it, the
  // lost attempts after which a run fails, the interval at which the
  // control loop checks the leases, the intervals after the check before
  // beyond which a check is late, the graces in a row that late checks
  // give a lease, and the times a run can be given back.
  lease: {
    leaseMs: 60_000,
    heartbeatMs: 15_000,
    lostAttempts: 2,
    checkMs: 5_000,
    lateAfterChecks: 2,
    graces: 3,
    giveBacks: 5,
  },
  runs,
  // The one step of the runner: the least characters of a secret value and
  // of each of its forms that it masks, counted as code points, and the
  // sizes that it cuts to. The bytes of the text of one output event in
  // UTF-8, of the text of one agent message, one notice and one summary of
  // a compaction in UTF-8, and of one tool call event in its canonical form.
  // Why from `runs`: the step cuts an event to the size that the runner API
  // takes.
  runner: {
    places: 4,
    heartbeatMs: 1000,
    warmMs: 600_000,
    interruptMs: 15_000,
    actionStopMs: 15_000,
    afterResultMs: 600_000,
    reminderMs: 300_000,
    claimMs: 1000,
    recoverMs: 300_000,
    backgroundIdleMs: 10 * 60 * 1000,
    setupMs: 30 * 60 * 1000,
    batchMs: 500,
    batchEvents: 50,
    transcriptBytes: 64 * 1024 ** 2,
    startMs: 300_000,
    timedTurns: 256,
    firstEventMs: 300_000,
    commentNoticeMs: 10_000,
    silenceNoticeMs: 300_000,
    silenceFailureMs: 1_800_000,
    maskedChars: 8,
    outputBytes: runs.eventBytes,
    outputHeadBytes: 768 * 1024,
    outputTailBytes: 256 * 1024,
    messageBytes: runs.textBytes,
    toolCallBytes: runs.eventBytes,
  },
  // What the engine tools take: the updates of one run, the bytes of the
  // text of one update in UTF-8, the artifacts that the tool attaches for
  // one run, the follow-ups of one task, the bytes of the key of one
  // follow-up and of its title in UTF-8, the questions that one run has
  // open, the bytes of the text of one question in UTF-8, the bytes of the
  // key of one memory and of its text in UTF-8, the keys of the memories of
  // one task, and the memories that one run records over all its attempts.
  // Then the bytes of one file of a task, the bytes of the files of one
  // task together, the paths of one task, and the bytes of one path in UTF-8.
  tools: {
    filePageEntries: 100,
    filePageBytes: 64 * 1024,
    updates: 200,
    updateBytes: 64 * 1024,
    artifacts: 20,
    fileBytes: 100 * 1024 * 1024,
    taskFileBytes: 1024 * 1024 * 1024,
    paths: 200,
    pathBytes: eventLimits.pathBytes,
    followUps: 50,
    keyBytes: 200,
    titleBytes: 500,
    openQuestions: 30,
    questionBytes: 64 * 1024,
    memoryKeyBytes: 200,
    memoryBytes: 2 * 1024,
    memoryKeys: 50,
    memories: 100,
  },
  // The pause before the next try of a run that could not run: it starts at
  // the first pause and doubles, up to the longest. The run fails once the
  // time since its first such end reaches the last value.
  couldNotRun: {
    firstPauseMs: 10_000,
    longestPauseMs: 300_000,
    giveUpAfterMs: 1_800_000,
  },
  // The pause before a call of the runner protocol that got no answer is
  // repeated: it starts at the first pause and doubles, up to the longest.
  noAnswer: { firstPauseMs: 1_000, longestPauseMs: 15_000 },
  // Version count and bytes per version on a claim, then the ACP transcript
  // buffer before capture starts and the drain deadline after the peer stops.
  harness: {
    versions: 20,
    versionBytes: 100,
    startupBytes: 1024 * 1024,
    drainMs: 1_000,
    cancelWaitMs: 2_000,
  },
  // The bytes that a value of a variable takes in `run.spec` up to which the
  // event holds it in place.
  spec: { valueBytes: eventLimits.valueBytes },
  // The characters of the line of an open tool call in the part of a prompt
  // for earlier attempts, the newest open tool calls that it lists, the
  // last characters of the output of a failed action that a prompt holds,
  // the newest blocks of that output that it reads them from, the
  // characters of a prompt with its marks, above which it is cut, and the
  // first characters that a result keeps which the cut shortens.
  prompt: {
    fileEntries: 50,
    fileBytes: 16 * 1024,
    callChars: 200,
    openCalls: 100,
    outputChars: 4000,
    outputBlocks: 100,
    chars: 400_000,
    resultChars: 2000,
  },
  // The bytes of the note of a decision at a gate in UTF-8.
  gate: { noteBytes: 64 * 1024 },
  // The bytes of the text of one comment in UTF-8.
  comment: { textBytes: 64 * 1024 },
  // The bytes of the text of one answer to a question in UTF-8.
  answer: { textBytes: 64 * 1024 },
  // The bytes of the text of one redirect in UTF-8.
  redirect: { textBytes: 64 * 1024 },
} as const
