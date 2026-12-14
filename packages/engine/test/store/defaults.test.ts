import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from 'vitest'
import { cursorOf } from '../../src/store/cursor.ts'
import { defaults } from '../../src/store/defaults.ts'
import { repositoryRoot } from '../guards/source.ts'

// A default number changes in the table of docs/design/implementation.md and
// in the code together.
const design = readFileSync(
  join(repositoryRoot, 'docs/design/implementation.md'),
  'utf8',
)

// The value of a row of the table of default numbers.
function defaultOf(what: string): string | undefined {
  return design
    .split('\n')
    .find((line) => line.startsWith(`| ${what} |`))
    ?.split('|')[2]
    ?.trim()
}

test('the engine tool server uses the HTTP limits of the table', () => {
  const { bodyBytes, outstanding } = defaults.mcp
  expect(defaultOf('One HTTP request body for the engine tool server')).toBe(
    `${bodyBytes / 1024 / 1024} MiB (${bodyBytes.toLocaleString('en-US')} bytes)`,
  )
  expect(
    defaultOf(
      'Outstanding HTTP requests to the engine tool server per attempt',
    ),
  ).toBe(`${outstanding} by default, set by the runner`)
})

test('the runner and local provider use the warm periods of the table', () => {
  expect(defaultOf('Warm period after a question')).toBe(
    `${defaults.runner.warmMs / 60_000} min unless set, ${defaults.local.warmMs / 3_600_000} h with the \`local\` provider`,
  )
  expect(
    defaultOf('Wait between SIGTERM and SIGKILL for a local process group'),
  ).toBe(`${defaults.local.killDelayMs / 1000} s`)
  expect(defaultOf('Unread bytes drained per local pipe at cleanup')).toBe(
    `${defaults.local.drainBytes / 1024 / 1024} MB`,
  )
})

test('the page of a thread is the one of the table of default numbers', () => {
  expect(defaultOf('Events in one page of a thread')).toBe(
    `${defaults.thread.page}`,
  )
})

test('the nesting of a canonical value is the one of the table of default numbers', () => {
  expect(
    defaultOf(
      'Maps and lists inside one another in a value that is written in the canonical form',
    ),
  ).toBe(`${defaults.canonical.nesting} levels`)
})

test('the payload of an event is the one of the table of default numbers', () => {
  expect(defaultOf('The payload of one event')).toMatch(
    new RegExp(
      `^${defaults.thread.payload / 1024 / 1024} MB, counted as the bytes of its canonical form;`,
    ),
  )
})

test('the size of a stored content is the one of the table of default numbers', () => {
  expect(defaultOf('One stored content')).toMatch(
    new RegExp(
      `^${defaults.content.bytes / 1024 / 1024} MB, counted as the bytes of its text in UTF-8;`,
    ),
  )
})

test('the attempts of a background action are the ones of the table of default numbers', () => {
  const { attempts, firstPauseMs, longestPauseMs } = defaults.background
  expect(
    defaultOf('Attempts of a background action or of a message of the outbox'),
  ).toBe(
    `${attempts}, with a pause that starts at ${firstPauseMs / 1000} s and doubles, ${longestPauseMs / 60_000} min at most`,
  )
})

test('the entries of one stage are the ones of the table of default numbers', () => {
  expect(defaultOf('Entries of one stage per task')).toBe(
    `${defaults.engine.stageEntries}`,
  )
})

test('one result is the one of the table of default numbers', () => {
  expect(defaultOf('One result')).toBe(`${defaults.run.resultBytes / 1024} KB`)
})

test('the refused results of one run are the ones of the table of default numbers', () => {
  expect(defaultOf('Results of one run that are refused')).toBe(
    `${defaults.run.refusedResults}, then the run fails`,
  )
})

test('the valid results of one run are the ones of the table of default numbers', () => {
  expect(defaultOf('Valid results of one run')).toBe(
    `${defaults.run.validResults}, then a further result is refused`,
  )
})

test('the lease and the heartbeat are the ones of the table of default numbers', () => {
  expect(defaultOf('Lease of a run')).toBe(`${defaults.lease.leaseMs / 1000} s`)
  expect(defaultOf('Heartbeat of a runner')).toBe(
    `${defaults.lease.heartbeatMs / 1000} s`,
  )
})

test('the lost attempts and the check of the leases are the ones of the table of default numbers', () => {
  expect(defaultOf('Lost attempts after which a run fails')).toBe(
    `${defaults.lease.lostAttempts}`,
  )
  expect(defaultOf('Check of the engine')).toBe(
    `every ${defaults.lease.checkMs / 1000} s`,
  )
})

test('a late check and its graces are the ones of the table of default numbers', () => {
  expect(
    defaultOf('A check of the engine counts as late when it comes more than'),
  ).toBe(
    `${defaults.lease.lateAfterChecks} intervals after the check before it`,
  )
  expect(defaultOf('Times in a row that a late check moves a deadline')).toBe(
    `${defaults.lease.graces}`,
  )
})

test('the give-backs and the tries of a run that could not run are the ones of the table of default numbers', () => {
  expect(defaultOf('Times a run can be given back')).toBe(
    `${defaults.lease.giveBacks}`,
  )
  const { firstPauseMs, longestPauseMs, giveUpAfterMs } = defaults.couldNotRun
  expect(defaultOf('A run that could not run is tried again')).toBe(
    `after ${firstPauseMs / 1000} s, then after twice the pause before, ${longestPauseMs / 60_000} min at most, for ${giveUpAfterMs / 60_000} min`,
  )
})

test('the repeat of a call that got no answer is the one of the table of default numbers', () => {
  const { firstPauseMs, longestPauseMs } = defaults.noAnswer
  expect(
    defaultOf('A runner repeats a call that the control plane did not answer'),
  ).toBe(
    `after ${firstPauseMs / 1000} s, then after twice the pause before, ${longestPauseMs / 1000} s at most`,
  )
})

test('the time limit of an agent run that names none is the one of the table of default numbers', () => {
  expect(
    defaultOf('Time limit of an agent run whose agent names no budget'),
  ).toBe(`${defaults.run.agentTimeMs / 3_600_000} h`)
})

test('the note of a decision is the one of the table of default numbers', () => {
  expect(defaultOf('One note of a decision')).toBe(
    `${defaults.gate.noteBytes / 1024} KB, counted as the bytes of its UTF-8 form`,
  )
})

test('the events that a runner appends are limited as the table of default numbers says', () => {
  const { messages, textBytes, eventBytes } = defaults.runs
  expect(defaultOf('Agent messages and tool calls of one attempt')).toMatch(
    new RegExp(`^${messages.toLocaleString('en-US')} events;`),
  )
  expect(defaultOf('One tool call event')).toMatch(
    new RegExp(`^${eventBytes / 1024} KB;`),
  )
  expect(defaultOf('One output event')).toBe(`${eventBytes / 1024} KB`)
  expect(
    defaultOf(
      'One update, one question, one agent message, one notice or one summary of a compaction',
    ),
  ).toBe(`${textBytes / 1024} KB`)
})

test('the runner uses the places and intervals of the table', () => {
  expect(defaultOf('Notice when active work delays a comment')).toBe(
    `${defaults.runner.commentNoticeMs / 1000} s`,
  )
  expect(
    defaultOf('A runner that stops waits for the running command of an action'),
  ).toBe(`${defaults.runner.actionStopMs / 1000} s`)
  expect(defaultOf('Wait for a turn to end after an interrupt')).toBe(
    `${defaults.runner.interruptMs / 1000} s (\`runner.interruptMs\`)`,
  )
  expect(
    defaultOf('A session that works on after its newest valid result'),
  ).toContain(
    `${defaults.runner.afterResultMs / 60_000} min (\`runner.afterResultMs\`)`,
  )
  expect(defaultOf('Timeout of a setup or start command')).toBe(
    `${defaults.runner.setupMs / 60000} min`,
  )
  const { places, heartbeatMs, claimMs, batchMs, batchEvents } = defaults.runner
  expect(defaultOf('Raw transcript of one attempt')).toContain(
    `${defaults.runner.transcriptBytes / 1024 ** 2} MB after compression`,
  )
  expect(defaultOf('Wait for a harness to take a reminder')).toBe(
    `${defaults.runner.reminderMs / 60_000} min`,
  )
  expect(
    defaultOf(
      'Runs that a runner holds at the same time with the `local` provider',
    )?.split(';')[0],
  ).toBe(`${places}`)
  expect(defaultOf('Heartbeat of the runner of `nigel up`')).toContain(
    `${heartbeatMs / 1000} s,`,
  )
  expect(defaultOf('A runner asks for a run')).toContain(
    `every ${claimMs / 1000} s,`,
  )
  expect(defaultOf('A runner sends the events that it holds')).toBe(
    `after ${batchMs} ms, or at ${batchEvents} events`,
  )
  expect(
    defaultOf(
      'A session that is idle with background work and without a result',
    ),
  ).toBe(`${defaults.runner.backgroundIdleMs / 60000} min, then the reminder`)
  const { startMs, firstEventMs, silenceNoticeMs, silenceFailureMs } =
    defaults.runner
  expect(
    defaultOf(
      'Wait for harness startup including its connection to the engine tool server',
    ),
  ).toBe(`${startMs / 60000} min`)
  expect(
    defaultOf('Turn starts the runner holds per session until it sees idle'),
  ).toContain(`${defaults.runner.timedTurns}.`)
  expect(defaultOf('Wait for the first event after the first send')).toBe(
    `${firstEventMs / 60000} min`,
  )
  expect(
    defaultOf('Silence inside a turn, while no tool call is in flight'),
  ).toBe(
    `the thread says so after ${silenceNoticeMs / 60000} min, and the run fails after ${silenceFailureMs / 60000} min`,
  )
})

test('the one step of the runner masks and cuts as the table of default numbers says', () => {
  const { maskedChars, outputBytes, messageBytes, toolCallBytes } =
    defaults.runner
  expect(defaultOf('A secret value that is masked')).toBe(
    `${maskedChars} characters or more`,
  )
  expect(defaultOf('One output event')).toBe(`${outputBytes / 1024} KB`)
  const { outputHeadBytes, outputTailBytes } = defaults.runner
  expect(defaultOf('Output of one attempt')).toBe(
    `${(outputHeadBytes + outputTailBytes) / 1024 ** 2} MB over all its commands: the first ${outputHeadBytes / 1024} KB and the last ${outputTailBytes / 1024} KB, with a mark between them that says how much was left out`,
  )
  expect(defaultOf('One tool call event')).toMatch(
    new RegExp(`^${toolCallBytes / 1024} KB;`),
  )
  expect(
    defaultOf(
      'One update, one question, one agent message, one notice or one summary of a compaction',
    ),
  ).toBe(`${messageBytes / 1024} KB`)
})

test('one batch of a runner is limited as the table of default numbers says', () => {
  expect(defaultOf('Events in one batch of a runner')).toBe(
    `${defaults.runs.batchEvents}`,
  )
  expect(defaultOf('The usage of one attempt')).toMatch(
    new RegExp(
      `^${defaults.runs.usageBytes / 1024} KB, counted as the bytes of its canonical form;`,
    ),
  )
  expect(defaultOf('The key of one batch of a runner')).toBe(
    `${defaults.runs.keyBytes} bytes, counted as the bytes of its UTF-8 form`,
  )
})

test('a value of a variable held by its digest is the one of the table of default numbers', () => {
  expect(
    defaultOf('A value of a variable that `run.spec` holds by its digest'),
  ).toBe(`longer than ${defaults.spec.valueBytes / 1024} KB`)
})

test('the longest cursor is the one of the table of default numbers, and the cursor of the highest position has it', () => {
  expect(
    defaultOf('The longest cursor that the check of a definition counts'),
  ).toMatch(new RegExp(`^${defaults.thread.cursorChars} characters`))
  expect(cursorOf('tsk_x', Number.MAX_SAFE_INTEGER)).toHaveLength(
    defaults.thread.cursorChars,
  )
})

test('what the engine tools take is limited as the table of default numbers says', () => {
  const {
    updates,
    updateBytes,
    artifacts,
    followUps,
    keyBytes,
    openQuestions,
    questionBytes,
  } = defaults.tools
  expect(defaultOf('Updates of one run')).toBe(`${updates}`)
  for (const bytes of [updateBytes, questionBytes]) {
    expect(
      defaultOf(
        'One update, one question, one agent message, one notice or one summary of a compaction',
      ),
    ).toBe(`${bytes / 1024} KB`)
  }
  expect(defaultOf('Open questions of one run')).toBe(`${openQuestions}`)
  expect(defaultOf('Artifacts of one run')).toBe(`${artifacts}`)
  expect(defaultOf('Follow-ups of one task')).toBe(`${followUps}`)
  expect(defaultOf('The key of one follow-up')).toBe(
    `${keyBytes} bytes, counted as the bytes of its UTF-8 form`,
  )
  expect(defaultOf('The title of one follow-up')).toBe(
    `${defaults.tools.titleBytes} bytes, counted as the bytes of its UTF-8 form`,
  )
})

test('the files of a task are limited as the table of default numbers says', () => {
  const { fileBytes, taskFileBytes, paths, pathBytes } = defaults.tools
  expect(defaultOf('One file of a task')).toBe(`${fileBytes / 1024 ** 2} MB`)
  expect(defaultOf('The files of one task together')).toBe(
    `${taskFileBytes / 1024 ** 3} GB`,
  )
  expect(defaultOf('The paths of one task')).toBe(`${paths}`)
  expect(defaultOf('The path of one file')).toBe(
    `${pathBytes} bytes, counted as the bytes of its UTF-8 form`,
  )
})

test('what remember takes is limited as the table of default numbers says', () => {
  const { memoryKeyBytes, memoryBytes, memoryKeys, memories } = defaults.tools
  expect(defaultOf('The key of one memory')).toBe(
    `${memoryKeyBytes} bytes, counted as the bytes of its UTF-8 form`,
  )
  expect(defaultOf('The text of one memory')).toBe(
    `${memoryBytes / 1024} KB, counted as the bytes of its UTF-8 form`,
  )
  expect(defaultOf('Keys of the memories of one task')).toBe(`${memoryKeys}`)
  expect(
    defaultOf('Memories that one run records, over all its attempts'),
  ).toBe(`${memories}`)
})

test('the open tool calls of a prompt are the ones of the table of default numbers', () => {
  const { callChars, openCalls } = defaults.prompt
  expect(
    defaultOf(
      'The line of an open tool call in the part of a prompt for earlier attempts',
    ),
  ).toMatch(new RegExp(`^${callChars} characters;`))
  expect(
    defaultOf(
      'Open tool calls that the part of a prompt for earlier attempts lists',
    ),
  ).toMatch(new RegExp(`^the newest ${openCalls};`))
})

test('the end of the output of a failed action in a prompt is the one of the table of default numbers', () => {
  expect(
    defaultOf('The end of the output of a failed action in a prompt'),
  ).toMatch(
    new RegExp(
      `^the last ${defaults.prompt.outputChars.toLocaleString('en-US')} characters of the newest ${defaults.prompt.outputBlocks} blocks,`,
    ),
  )
})

test('the limit of a prompt and what a shortened result keeps are the ones of the table of default numbers', () => {
  const { chars, resultChars } = defaults.prompt
  expect(defaultOf('Text given to a fresh session')).toMatch(
    new RegExp(`^${chars.toLocaleString('en-US')} characters with its marks,`),
  )
  expect(
    defaultOf('What a result keeps that a prompt above its limit shortens'),
  ).toMatch(
    new RegExp(`^its first ${resultChars.toLocaleString('en-US')} characters,`),
  )
})

test('one redirect is the one of the table of default numbers', () => {
  expect(defaultOf('One redirect')).toBe(
    `${defaults.redirect.textBytes / 1024} KB, counted as the bytes of its UTF-8 form`,
  )
})

test('one comment and one answer are the ones of the table of default numbers', () => {
  for (const { textBytes } of [defaults.comment, defaults.answer]) {
    expect(defaultOf('One comment or one answer')).toBe(
      `${textBytes / 1024} KB, counted as the bytes of its UTF-8 form`,
    )
  }
})

test('the versions of a harness that a claim names are the ones of the table of default numbers', () => {
  const { versions, versionBytes } = defaults.harness
  expect(
    defaultOf('Versions of one type of harness that a claim names'),
  ).toMatch(
    new RegExp(
      `^${versions}, each of at most ${versionBytes} bytes in its UTF-8 form;`,
    ),
  )
})
