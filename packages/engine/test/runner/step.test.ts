import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, Result } from 'effect'
import { expect, test } from 'vitest'
import { createTask } from '../../src/engine/create.ts'
import {
  agentMessage,
  harnessNotice,
  type Masker,
  maskerOf,
  outputStream,
  permissionDecided,
  type SafeEvent,
  sessionCompacted,
  textStream,
  toolArguments,
  toolCall,
} from '../../src/runner/step.ts'
import { type AppendedEvent, appendEvents } from '../../src/runs/append.ts'
import { canonical, canonicalLimits } from '../../src/store/canonical.ts'
import { Database } from '../../src/store/database.ts'
import { defaults } from '../../src/store/defaults.ts'
import { readThread } from '../../src/store/thread.ts'
import { applyProcess, chain, newTask } from '../helpers/engine.ts'
import { call, claimed } from '../helpers/runner.ts'
import { withStore } from '../helpers/store.ts'

const utf8 = (text: string) => new TextEncoder().encode(text)
const bytesOf = (text: string) => Buffer.byteLength(text, 'utf8')

// A secret of the run, with no character that one of its forms escapes.
const secret = 'sk-acme-0123456789abcdef'
const masker = maskerOf([secret])
const none = maskerOf([])

const setup = { command: 'npm ci', phase: 'setup', stream: 'out' } as const

// The texts of the events of an output stream that reads each block once,
// and of its end.
const outputOf = (
  blocks: ReadonlyArray<Uint8Array>,
  of = masker,
): ReadonlyArray<SafeEvent> => {
  const stream = outputStream(of, setup)
  return [...blocks.flatMap((block) => stream.read(block)), ...stream.end()]
}

// The arguments of an engine tool after the step, which takes them.
const argumentsOf = (of: Masker, value: unknown) =>
  Result.getOrThrow(toolArguments(of, value)).arguments

const textOf = (event: SafeEvent) =>
  (event.payload as { readonly text: string }).text

const joined = (events: ReadonlyArray<SafeEvent>) => events.map(textOf).join('')

// The text that a stream of steps 1 to 3 gives for the blocks.
const streamed = (blocks: ReadonlyArray<Uint8Array>, of = masker) => {
  const stream = textStream(of)
  return blocks.map((block) => stream.read(block)).join('') + stream.end()
}

describe('bytes become text', () => {
  test('a character that is split across two reads is joined first', () => {
    const text = 'a é € 😀 z'
    const bytes = utf8(text)
    for (let at = 0; at <= bytes.length; at++) {
      expect(streamed([bytes.slice(0, at), bytes.slice(at)], none)).toBe(text)
    }
  })

  test('bytes that are no valid text become U+FFFD, a zero byte among them', () => {
    const bytes = Uint8Array.from([0x61, 0xff, 0x62, 0x00, 0x63, 0xc0, 0x80])
    expect(streamed([bytes], none)).toBe('a\ufffdb\ufffdc\ufffd\ufffd')
  })

  test('a character that the stream never finishes becomes U+FFFD at its end', () => {
    expect(streamed([Uint8Array.from([0x61, 0xe2, 0x82])], none)).toBe(
      'a\ufffd',
    )
  })

  test('a byte order mark is text and is kept', () => {
    expect(streamed([Uint8Array.from([0xef, 0xbb, 0xbf, 0x61])], none)).toBe(
      '\ufeffa',
    )
  })
})

describe('text is mended', () => {
  test('a zero character and half of a character pair become U+FFFD in a text', () => {
    const [event] = agentMessage(none, 'a\u0000b\ud800c\udc00d 😀')
    expect(event?.payload).toEqual({ text: 'a\ufffdb\ufffdc\ufffdd 😀' })
  })

  test('in every string and every name of a JSON value', () => {
    expect(
      argumentsOf(none, {
        'na\u0000me': 'te\u0000xt',
        list: ['\ud800x', { 'k\udc00': true }],
        count: 3,
      }),
    ).toEqual({
      'na\ufffdme': 'te\ufffdxt',
      list: ['\ufffdx', { 'k\ufffd': true }],
      count: 3,
    })
  })

  test('two names that become one name keep both members', () => {
    const mended = argumentsOf(none, { 'a\u0000': 1, 'a\ufffd': 2 }) as Record<
      string,
      number
    >
    expect(Object.values(mended).sort()).toEqual([1, 2])
    expect(mended['a\ufffd']).toBe(2)
  })

  test('the id of a tool call event is mended and kept otherwise', () => {
    const event = toolCall(masker, {
      id: `call\u0000${secret}`,
      kind: 'execute',
      title: 'ls',
      status: 'started',
    })
    expect(event.payload).toMatchObject({ id: `call\ufffd${secret}` })
  })
})

describe('each value of a secret is masked in each of its forms', () => {
  // A value that each form writes differently.
  const value = `p@ss"wo'rd/+x\\y`
  const of = maskerOf([value])
  const masked = (text: string) =>
    textOf(agentMessage(of, text)[0] as SafeEvent)

  test.each([
    ['the value', value],
    ['its form in JSON', JSON.stringify(value).slice(1, -1)],
    ['its form in a URL', encodeURIComponent(value)],
    ['its form in a shell', value.replaceAll("'", `'\\''`)],
  ])('%s', (_, form) => {
    expect(form.length).toBeGreaterThanOrEqual(8)
    expect(masked(`before ${form} after`)).toBe('before *** after')
  })

  test.each([0, 1, 2])(
    'its base64 form at the offset of %i bytes',
    (offset) => {
      // The value behind `offset` bytes and before one more.
      const encoded = Buffer.from(
        `${'ab'.slice(0, offset)}${value}c`,
        'utf8',
      ).toString('base64')
      // What is left besides the mask is no more than the characters that
      // hold a bit of a byte before or after the value.
      expect(masked(encoded)).toMatch(
        /^[A-Za-z0-9+/]{0,3}\*\*\*[A-Za-z0-9+/=]{0,4}$/,
      )
    },
  )

  test('each line of a value of several lines, and no line that is too short', () => {
    const lines = maskerOf(['first-line-of-it\r\nsecond-line-of-it\nshort'])
    const [event] = agentMessage(
      lines,
      'second-line-of-it and first-line-of-it, short',
    )
    expect(textOf(event as SafeEvent)).toBe('*** and ***, short')
  })

  test.each([
    ['in lower case', (percent: string) => percent.toLowerCase()],
    [
      'in mixed case',
      (percent: string) =>
        `${percent[0]}${percent[1]}${percent[2]?.toLowerCase()}`,
    ],
  ])('its form in a URL with its escapes %s', (_, write) => {
    const form = encodeURIComponent(value).replace(/%[0-9A-F]{2}/gu, write)
    expect(form).not.toBe(encodeURIComponent(value))
    expect(masked(`before ${form} after`)).toBe('before *** after')
  })

  test.each([
    ['a space as `+`', 'pass word12', 'pass+word12'],
    ['`!` and `~` as escapes', 'abc!def~gh', 'abc%21def%7egh'],
  ])(
    'its form as a value of a form in a URL, with %s',
    (_, secretValue, form) => {
      const [event] = agentMessage(maskerOf([secretValue]), `q=${form}&x=1`)
      expect(textOf(event as SafeEvent)).toBe('q=***&x=1')
    },
  )

  test('a letter of a value keeps its case in every form', () => {
    const of = maskerOf(['Secret/Value'])
    const [event] = agentMessage(
      of,
      'secret/value Secret%2fvalue SECRET%2FVALUE',
    )
    expect(textOf(event as SafeEvent)).toBe(
      'secret/value Secret%2fvalue SECRET%2FVALUE',
    )
  })

  test('a percent sign of a value is no escape of its form in a URL', () => {
    // The form in a URL is `ab%252Fcdefgh`: `%25` is the escape, and `2F`
    // are letters of the value.
    const [event] = agentMessage(
      maskerOf(['ab%2Fcdefgh']),
      'ab%2fcdefgh ab%252fcdefgh ab%252Fcdefgh',
    )
    expect(textOf(event as SafeEvent)).toBe('ab%2fcdefgh ab%252fcdefgh ***')
  })

  test('two values that overlap in a text are masked whole', () => {
    const [event] = agentMessage(
      maskerOf(['AAAABBBBCCCC', 'CCCCDDDDEEEE']),
      'x AAAABBBBCCCCDDDDEEEE y',
    )
    expect(textOf(event as SafeEvent)).toBe('x *** y')
  })

  test('a value with half of a character pair is masked as it is mended', () => {
    const [event] = agentMessage(
      maskerOf(['abcdefgh\ud800']),
      'it is abcdefgh\ud800.',
    )
    expect(textOf(event as SafeEvent)).toBe('it is ***.')
  })

  test('the value of several secrets', () => {
    const [event] = agentMessage(
      maskerOf(['secret-one-value', 'secret-two-value']),
      'secret-two-value secret-one-value',
    )
    expect(textOf(event as SafeEvent)).toBe('*** ***')
  })

  test('a value of fewer than 8 characters is not masked, one of 8 is', () => {
    const [event] = agentMessage(
      maskerOf(['seven77', 'eight888']),
      'seven77 eight888',
    )
    expect(textOf(event as SafeEvent)).toBe(`seven77 ***`)
    expect(defaults.runner.maskedChars).toBe(8)
  })

  test('the forms of a value of fewer than 8 characters are not masked', () => {
    // Its form in a URL has 13 characters.
    const short = 'a/b/c/d'
    const [event] = agentMessage(maskerOf([short]), encodeURIComponent(short))
    expect(textOf(event as SafeEvent)).toBe(encodeURIComponent(short))
  })

  test('the characters of a value are counted as code points', () => {
    // Seven characters, which are 14 code units.
    const wide = '😀😀😀😀😀😀😀'
    const [event] = agentMessage(maskerOf([wide]), wide)
    expect(textOf(event as SafeEvent)).toBe(wide)
  })

  test('every string and every name of a JSON value, for the arguments of an engine tool', () => {
    expect(
      argumentsOf(masker, {
        text: `the token is ${secret}`,
        nested: [{ [secret]: [secret, 1] }],
      }),
    ).toEqual({
      text: 'the token is ***',
      nested: [{ '***': ['***', 1] }],
    })
  })

  test('the title of a tool call, the summary of a compaction and a notice', () => {
    expect(
      toolCall(masker, {
        id: 't1',
        kind: 'execute',
        title: `curl -H ${secret}`,
        status: 'started',
      }).payload,
    ).toEqual({
      id: 't1',
      kind: 'execute',
      title: 'curl -H ***',
      status: 'started',
    })
    expect(sessionCompacted(masker, `kept ${secret}`).payload).toEqual({
      summary: 'kept ***',
    })
    expect(sessionCompacted(masker).payload).toStrictEqual({})
    expect(
      harnessNotice(masker, `saw ${secret}`).map((e) => e.payload),
    ).toEqual([{ text: 'saw ***' }])
  })
})

describe('a stream keeps the end of each read back', () => {
  // The forms of `secret` are its value and its base64 forms, and the
  // longest is the base64 form of its 24 bytes: 32 characters.
  const longest = 32

  test('a secret that is split across two reads is masked at every place of the split', () => {
    const text = `token=${secret}; encoded=${Buffer.from(secret).toString('base64')} end`
    const bytes = utf8(text)
    for (let at = 0; at <= bytes.length; at++) {
      expect(streamed([bytes.slice(0, at), bytes.slice(at)])).toBe(
        'token=***; encoded=*** end',
      )
    }
  })

  test('a form in a URL with escapes in lower case is masked at every place of the split', () => {
    const value = 'p@ss/w0rd+key=1'
    const form = encodeURIComponent(value).replace(/%[0-9A-F]{2}/gu, (e) =>
      e.toLowerCase(),
    )
    const bytes = utf8(`url=${form}&next`)
    for (let at = 0; at <= bytes.length; at++) {
      expect(
        streamed([bytes.slice(0, at), bytes.slice(at)], maskerOf([value])),
      ).toBe('url=***&next')
    }
  })

  test('a masked run that goes on across reads is given out at once and kept back no longer than the longest form', () => {
    const stream = textStream(maskerOf(['aaaaaaaa']))
    expect(stream.read(utf8(`x${'a'.repeat(1000)}`))).toBe('x***')
    for (let read = 0; read < 1000; read++) {
      expect(stream.read(utf8('a'.repeat(1000)))).toBe('')
    }
    expect(stream.read(utf8('aaayz'))).toBe('')
    expect(stream.end()).toBe('yz')
  })

  test('two secrets that overlap across three reads are masked whole at every pair of splits', () => {
    const of = maskerOf(['AAAABBBBCCCC', 'CCCCDDDDEEEE', 'EEEEFFFFGGGG'])
    const bytes = utf8('x AAAABBBBCCCCDDDDEEEEFFFFGGGG y AAAABBBBCCCC z')
    for (let first = 0; first <= bytes.length; first++) {
      for (let second = first; second <= bytes.length; second++) {
        expect(
          streamed(
            [
              bytes.slice(0, first),
              bytes.slice(first, second),
              bytes.slice(second),
            ],
            of,
          ),
        ).toBe('x *** y *** z')
      }
    }
  })

  test('two secrets that overlap across two reads are masked whole at every place of the split', () => {
    const of = maskerOf(['AAAABBBBCCCC', 'CCCCDDDDEEEE', 'EEEEFFFFGGGG'])
    const bytes = utf8('x AAAABBBBCCCCDDDDEEEEFFFFGGGG y')
    for (let at = 0; at <= bytes.length; at++) {
      expect(streamed([bytes.slice(0, at), bytes.slice(at)], of)).toBe(
        'x *** y',
      )
    }
  })

  test('as many characters as the longest form less one, and the end of the stream gives them', () => {
    const stream = textStream(masker)
    expect(stream.read(utf8('x'.repeat(100)))).toBe(
      'x'.repeat(100 - longest + 1),
    )
    expect(stream.read(utf8('y'))).toBe('x')
    expect(stream.end()).toBe(`${'x'.repeat(longest - 2)}y`)
  })

  test('nothing is kept back when the run has no secret', () => {
    const stream = textStream(none)
    expect(stream.read(utf8('all of it'))).toBe('all of it')
    expect(stream.end()).toBe('')
  })

  test('the end of a read is not kept back inside a character pair', () => {
    const stream = textStream(masker)
    // The pair of the emoji stands across the place where the kept part starts.
    const text = `${'x'.repeat(68)}😀${'y'.repeat(longest - 2)}`
    const first = stream.read(utf8(text))
    expect(first.isWellFormed()).toBe(true)
    expect(first + stream.end()).toBe(text)
  })
})

describe('an event is cut to its size', () => {
  const { outputBytes, messageBytes, toolCallBytes } = defaults.runner

  // A text of characters of one to four bytes, of `size` bytes in UTF-8.
  const mixedOf = (size: number) => {
    const units = ['a', 'é', '€', '😀']
    let text = ''
    let remaining = size
    for (let index = 0; remaining > 0; index++) {
      const unit = units[index % units.length] as string
      const next = bytesOf(unit) <= remaining ? unit : 'a'
      text += next
      remaining -= bytesOf(next)
    }
    return text
  }

  // Each piece holds whole characters, has at most `limit` bytes, and the
  // pieces give back the text.
  const expectPieces = (
    pieces: ReadonlyArray<string>,
    text: string,
    limit: number,
  ) => {
    for (const piece of pieces) {
      expect(piece.isWellFormed()).toBe(true)
      expect(bytesOf(piece)).toBeLessThanOrEqual(limit)
    }
    expect(pieces.join('')).toBe(text)
  }

  test('output goes out in pieces of at most 16 KB of text, at every size near the limit', () => {
    expect(outputBytes).toBe(defaults.runs.eventBytes)
    for (let size = outputBytes - 8; size <= 2 * outputBytes + 8; size++) {
      if (size > outputBytes + 8 && size < 2 * outputBytes - 8) continue
      const text = mixedOf(size)
      const events = outputOf([utf8(text)], none)
      expectPieces(events.map(textOf), text, outputBytes)
      if (size <= outputBytes) expect(events.length).toBe(1)
    }
  })

  test('escaped output fits beside a command near the payload limit', () => {
    const command = '\\'.repeat(1024 * 1024 - 8192)
    const stream = outputStream(none, { ...setup, command })
    const text = '\u0001'.repeat(outputBytes)
    const events = [...stream.read(utf8(text)), ...stream.end()]
    expectPieces(events.map(textOf), text, outputBytes)
    for (const { payload } of events) {
      expect(payload).toMatchObject({ command })
      expect(bytesOf(JSON.stringify(payload))).toBeLessThanOrEqual(
        defaults.thread.payload,
      )
    }
  })

  test('an output event names its command, its phase and its stream', () => {
    expect(outputOf([utf8('added 3 packages')])).toEqual([
      {
        type: 'setup.output',
        payload: { ...setup, text: 'added 3 packages' },
      },
    ])
  })

  test('a secret in the command of output is masked', () => {
    const stream = outputStream(masker, {
      command: `git clone https://x:${secret}@example.com/acme/api`,
      phase: 'setup',
      stream: 'error',
    })
    const events = [...stream.read(utf8('Cloning')), ...stream.end()]
    expect(events.map((event) => event.payload)).toEqual([
      {
        command: 'git clone https://x:***@example.com/acme/api',
        phase: 'setup',
        stream: 'error',
        text: 'Cloning',
      },
    ])
  })

  test('a read that gives no text makes no event', () => {
    expect(outputOf([new Uint8Array(0)], none)).toEqual([])
  })

  test('a message of more than 64 KB becomes several pieces, at every size near the limit', () => {
    expect(messageBytes).toBe(defaults.runs.textBytes)
    for (let size = messageBytes - 8; size <= messageBytes + 8; size++) {
      const text = mixedOf(size)
      const events = agentMessage(none, text)
      expect(events.every((event) => event.type === 'agent.message')).toBe(true)
      expect(events.length).toBe(size > messageBytes ? 2 : 1)
      expectPieces(events.map(textOf), text, messageBytes)
    }
  })

  test('an empty message is one event', () => {
    expect(agentMessage(none, '').map((event) => event.payload)).toEqual([
      { text: '' },
    ])
  })

  test('a notice of more than 64 KB becomes several pieces', () => {
    const text = mixedOf(messageBytes * 2 + 1)
    const events = harnessNotice(none, text)
    expect(events.length).toBe(3)
    expectPieces(events.map(textOf), text, messageBytes)
  })

  test('a summary is cut at 64 KB, at every size near the limit', () => {
    for (let size = messageBytes - 8; size <= messageBytes + 8; size++) {
      const text = mixedOf(size)
      const { summary } = sessionCompacted(none, text).payload as {
        readonly summary: string
      }
      expect(summary.isWellFormed()).toBe(true)
      expect(bytesOf(summary)).toBeLessThanOrEqual(messageBytes)
      expect(text.startsWith(summary)).toBe(true)
      if (size <= messageBytes) expect(summary).toBe(text)
      else expect(bytesOf(summary)).toBeGreaterThan(messageBytes - 4)
    }
  })

  test.each([
    ['a title of characters of several bytes', (size: number) => mixedOf(size)],
    [
      'a title whose form escapes each character',
      (size: number) => '"'.repeat(size / 2),
    ],
  ])(
    'a tool call of more than 16 KB in its canonical form gets its title cut, with a mark: %s',
    (_, titleOf) => {
      expect(toolCallBytes).toBe(defaults.runs.eventBytes)
      for (
        let size = toolCallBytes - 80;
        size <= toolCallBytes + 8;
        size += 2
      ) {
        const title = titleOf(size)
        const event = toolCall(none, {
          id: 'toolu_01',
          kind: 'execute',
          title,
          status: 'completed',
        })
        const form = Effect.runSync(canonical(event.payload))
        expect(bytesOf(form)).toBeLessThanOrEqual(toolCallBytes)
        const cut = (event.payload as { readonly title: string }).title
        expect(cut.isWellFormed()).toBe(true)
        if (cut === title) continue
        expect(cut.endsWith('…')).toBe(true)
        expect(title.startsWith(cut.slice(0, -1))).toBe(true)
        // The cut leaves no more room than one character and the mark take.
        expect(bytesOf(form)).toBeGreaterThan(toolCallBytes - 12)
      }
    },
  )
})

test('a tool call whose id alone passes its size gets its id cut, with a mark', () => {
  const id = 'é'.repeat(defaults.runner.toolCallBytes)
  const title = 'read a file from the working directory'
  const event = toolCall(none, {
    id,
    kind: 'read',
    title,
    status: 'started',
  })
  const form = Effect.runSync(canonical(event.payload))
  expect(bytesOf(form)).toBeLessThanOrEqual(defaults.runner.toolCallBytes)
  const payload = event.payload as {
    readonly id: string
    readonly title: string
  }
  expect(payload.title.endsWith('…')).toBe(true)
  expect(title.startsWith(payload.title.slice(0, -1))).toBe(true)
  expect(payload.id.endsWith('…')).toBe(true)
  expect(id.startsWith(payload.id.slice(0, -1))).toBe(true)
})

test('a long id is cut the same way at the start and at the end of a call, whatever its title', () => {
  const { toolCallBytes } = defaults.runner
  for (const size of [toolCallBytes - 200, toolCallBytes - 60, toolCallBytes]) {
    const id = `toolu_${'x'.repeat(size)}`
    const ids = new Set<string>()
    for (const status of ['started', 'completed', 'failed'] as const) {
      for (const kind of ['read', 'execute'] as const) {
        for (const title of ['', 'ls', 'é'.repeat(toolCallBytes)]) {
          const event = toolCall(none, { id, kind, title, status })
          const form = Effect.runSync(canonical(event.payload))
          expect(bytesOf(form)).toBeLessThanOrEqual(toolCallBytes)
          ids.add((event.payload as { readonly id: string }).id)
        }
      }
    }
    expect(ids.size).toBe(1)
  }
})

describe('the order of the step is fixed', () => {
  test('a secret that lies across the cut of two pieces of a message is masked', () => {
    const text = `${'x'.repeat(defaults.runner.messageBytes - 5)}${secret}y`
    const events = agentMessage(masker, text)
    expect(joined(events)).toBe(
      `${'x'.repeat(defaults.runner.messageBytes - 5)}***y`,
    )
  })

  test('a secret that lies across the cut of two pieces of output is masked', () => {
    const text = `${'x'.repeat(defaults.runner.outputBytes - 5)}${secret}y`
    const events = outputOf([utf8(text)])
    expect(joined(events)).toBe(
      `${'x'.repeat(defaults.runner.outputBytes - 5)}***y`,
    )
  })

  test('a secret whose character is split across two reads is masked', () => {
    const wide = 'clé-secrète-du-run'
    const bytes = utf8(`the key ${wide}.`)
    // The split lies inside the second `é`, which is two bytes.
    const at = utf8('the key clé-secr').length + 1
    expect(
      streamed([bytes.slice(0, at), bytes.slice(at)], maskerOf([wide])),
    ).toBe('the key ***.')
  })

  test('a zero character inside a secret leaves the rest of the text masked', () => {
    // Why: the text is mended before it is masked, so the mended text is
    // what the forms are looked for in.
    const [event] = agentMessage(masker, `${secret}\u0000${secret}`)
    expect(textOf(event as SafeEvent)).toBe('***\ufffd***')
  })
})

describe('what the step made has a type of its own', () => {
  // What a sender asks for.
  const send = (events: ReadonlyArray<SafeEvent>) => events.length

  test('a plain event is refused where the type is asked for', () => {
    const plain: AppendedEvent = {
      type: 'agent.message',
      payload: { text: 'hi' },
    }
    // @ts-expect-error A plain event did not pass the step.
    expect(send([plain])).toBe(1)
    expect(send(agentMessage(none, 'hi'))).toBe(1)
  })

  // A value of `depth` levels: lists inside one another, and innermost a
  // map that the secret names and holds.
  const nestedOf = (depth: number) => {
    let value: unknown = { [secret]: secret }
    for (let level = 1; level < depth; level++) value = [value]
    return value
  }

  test.each([
    canonicalLimits.nesting,
    canonicalLimits.nesting + 1,
    canonicalLimits.nesting + 10,
  ])(
    'arguments %i levels deep pass the step only where the canonical form takes them',
    (depth) => {
      const value = nestedOf(depth)
      const taken = Exit.isSuccess(Effect.runSyncExit(canonical(value)))
      const stepped = toolArguments(masker, value)
      expect(Result.isSuccess(stepped)).toBe(taken)
      if (Result.isSuccess(stepped)) {
        expect(JSON.stringify(stepped.success)).not.toContain(secret)
        expect(JSON.stringify(stepped.success)).toContain('***')
      } else {
        expect(stepped.failure._tag).toBe('CanonicalError')
        expect(JSON.stringify(stepped.failure)).not.toContain(secret)
      }
    },
  )

  test('arguments that nest too deep fail at the root', () => {
    let value: unknown = 'leaf'
    for (let level = 0; level <= canonicalLimits.nesting; level++) {
      value = { [secret]: value }
    }
    const stepped = toolArguments(masker, value)
    assert.isTrue(Result.isFailure(stepped))
    if (Result.isFailure(stepped)) expect(stepped.failure.at).toBe('')
  })

  test.each([
    ['across two names', 'abcd/efghijkl', { abcd: { efghijkl: 0 } }],
    ['in a name with `/`', 'ab~1cdefgh', { 'ab/cdefgh': 0 }],
    ['across a name and the places of lists', 'token/0/0/0', { token: 0 }],
    [
      'across two names with `~`',
      'abcd/efgh~ijkl',
      { abcd: { 'efgh~ijkl': 0 } },
    ],
  ])(
    'the place of arguments that nest too deep names no secret that lies %s',
    (_, secretValue, around) => {
      let deep: unknown = 'leaf'
      for (let level = 0; level <= canonicalLimits.nesting; level++) {
        deep = [deep]
      }
      // The deep value in the place of the 0 innermost in `around`.
      const value = JSON.parse(
        JSON.stringify(around).replace(':0', `:${JSON.stringify(deep)}`),
      )
      const stepped = toolArguments(maskerOf([secretValue]), value)
      assert.isTrue(Result.isFailure(stepped))
      if (Result.isFailure(stepped)) {
        expect(JSON.stringify(stepped.failure)).not.toContain(secretValue)
        expect(stepped.failure.at).toBe('')
      }
    },
  )

  test('the arguments of an engine tool keep their id outside the step', () => {
    // Why: the step takes the arguments alone, so the id that the runner
    // gives a call and each repeat of it never changes.
    const stepped = Result.getOrThrow(toolArguments(masker, { text: secret }))
    expect(Object.keys(stepped)).toEqual(['arguments'])
  })
})

describe('the events that the engine takes after the step', () => {
  it.effect('are never refused for a size or a character', () =>
    withStore(() =>
      Effect.gen(function* () {
        const { project } = yield* applyProcess(chain)
        const { id: task } = yield* createTask(newTask(project))
        const plan = yield* claimed
        const long = 'é'.repeat(defaults.runner.messageBytes)
        const batches: ReadonlyArray<ReadonlyArray<SafeEvent>> = [
          agentMessage(masker, long),
          outputOf([utf8(`${long}\u0000`), Uint8Array.from([0xff, 0x00])]),
          agentMessage(masker, `zero \u0000 and half \ud800 of ${secret}`),
          harnessNotice(masker, long),
          [sessionCompacted(masker, long)],
          [
            permissionDecided(masker, {
              kind: 'read',
              subject: `${secret}\0${long}`,
              title: secret,
              decision: 'deny',
              rule: 2,
            }),
            permissionDecided(masker, {
              kind: 'edit',
              subject: long,
              title: long,
              decision: 'allow',
            }),
            toolCall(masker, {
              id: long,
              kind: 'execute',
              title: long,
              sub_agent: long,
              status: 'completed',
            }),
          ],
          [
            toolCall(masker, {
              id: 'toolu_01\u0000',
              sub_agent: secret,
              kind: 'execute',
              title: `"${long}\u0000`,
              status: 'started',
            }),
          ],
        ]
        for (const [index, events] of batches.entries()) {
          const stored = yield* appendEvents({
            run: plan.run,
            attempt: plan.attempt,
            key: `batch-${index}`,
            events,
          })
          assert.deepStrictEqual(stored, { stored: true })
        }
        const reply = yield* call(
          plan,
          'post_update',
          argumentsOf(masker, { text: `found \u0000 ${secret}` }),
        )
        assert.deepInclude(reply, { ok: true })
        const thread = yield* readThread(yield* Database, task)
        const decision = thread.find((e) => e.type === 'permission.decided')
          ?.payload as { subject: string; title: string }
        assert.match(decision.subject, /^\*\*\*�é+…$/u)
        assert.strictEqual(decision.title, '***')
        const update = thread.find(({ type }) => type === 'update.posted')
        assert.deepStrictEqual(update?.payload, { text: 'found \ufffd ***' })
        assert.isFalse(JSON.stringify(thread).includes(secret))
      }),
    ),
  )
})
