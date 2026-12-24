import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

type Ticket = { number: number; blockedBy: number[] }
type NativeIssue = { number: number; repository_url: string }
type Handoff = {
  reserved: string[]
  decisions: Record<string, string>
  parent: NativeIssue & { body: string | null; blockedBy?: NativeIssue[] }
  approvedParentBlockers?: number[]
  approved: Ticket[]
  subIssues: (NativeIssue & { blockedBy: NativeIssue[] })[]
  pr: { ticket: number; changesDesign: boolean; body: string | null }
}

function assertIssueNumber(n: number) {
  assert(Number.isSafeInteger(n) && n > 0, 'use positive issue numbers')
}

const fenceStart = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/
const commentStart = /^ {0,3}<!--/
const quotePrefix = /^(?: {0,3}> ?)+/
const indented = /^(?: {4}| {0,3}\t)/
const headingStart = /^ {0,3}#{1,2}(?:\s|$)/
const subheadingStart = /^ {0,3}#{3,6}(?:\s|$)/
const listItem = /^ {0,3}(?:(\d{1,9})[.)]|[-+*])[ \t]+(?=\S)/
const thematicBreak =
  /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/

// A backtick run is literal unless another run of its length can close it
// in the same paragraph. Scan backwards once rather than searching per run.
function spanOpeners(paragraph: string) {
  const later = new Set<string>()
  const openers = new Map<number, string>()
  for (const match of Array.from(paragraph.matchAll(/`+/g)).reverse()) {
    // Backslashes escape the first opening tick, but are literal inside code.
    let start = match.index
    while (paragraph[start - 1] === '\\') start--
    const opener = match[0].slice((match.index - start) % 2)
    if (later.has(opener)) openers.set(match.index, opener)
    later.add(match[0])
  }
  return openers
}

function inline(lines: string[]) {
  let comment = false
  let blockComment = false
  let ticks = ''
  const paragraph = lines.join('\n')
  const openers = spanOpeners(paragraph)
  const lastClose = paragraph.lastIndexOf('-->')
  const visible: string[] = []
  let offset = 0
  let continuation = false
  for (const raw of lines) {
    const base = offset
    offset += raw.length + 1
    if (blockComment || (!ticks && commentStart.test(raw))) {
      blockComment = !raw.includes('-->')
      continuation = false
      comment = false
      continue
    }
    if (!continuation && indented.test(raw)) continue
    continuation = true
    let line = ''
    let start = 0
    for (const { index, 0: token } of raw.matchAll(/`+|<!--|-->/g)) {
      if (comment) {
        if (token === '-->') {
          comment = false
          start = index + token.length
        }
      } else if (ticks) {
        if (token === ticks) {
          ticks = ''
          start = index + token.length
        }
      } else if (token === '<!--') {
        if (lastClose < base + index + token.length) continue
        line += raw.slice(start, index)
        comment = true
      } else {
        ticks = openers.get(base + index) ?? ''
        if (ticks) line += `${raw.slice(start, index)}[code]`
      }
    }
    if (!comment && !ticks) line += raw.slice(start)
    visible.push(line.trim())
  }
  return { text: visible.join('\n'), blockComment }
}

function subheadingTitle(line: string) {
  const title = inline([line]).text.replace(subheadingStart, '').trim()
  return /^#+$/.test(title) ? '' : title
}

function closesFence(line: string, fence: string) {
  const marker = fenceStart.exec(line)?.[1]
  return marker?.startsWith(fence) && line.trim() === marker
}

function continuationLine(raw: string, itemIndent: number) {
  const indent = raw.search(/\S/)
  if (!itemIndent || indent < 0) return raw
  const relative = columns(raw.slice(0, indent)) - itemIndent
  if (relative < 0) return undefined
  return relative <= 3 ? raw.slice(indent) : raw
}

function listPrefix(raw: string, itemIndent: number, paragraph: boolean) {
  if (itemIndent || thematicBreak.test(raw)) return null
  const item = listItem.exec(raw)
  if (!item || (paragraph && item[1] && item[1] !== '1')) return null
  const marker = item[0].trimEnd().length
  const width = columns(item[0])
  const content = raw.slice(item[0].length)
  return width - marker > 4
    ? { indent: marker + 1, line: `    ${content}` }
    : { indent: width, line: content }
}

function afterComment(line: string) {
  let tail = line
  do {
    const end = tail.indexOf('-->')
    if (end === -1) return undefined
    tail = tail.slice(end + 3).trimStart()
  } while (tail.startsWith('<!--'))
  return tail
}

function readQuote(line: string, previousDepth: number) {
  const prefix = quotePrefix.exec(line)?.[0]
  if (!prefix) return undefined
  let depth = 0
  for (const char of prefix) if (char === '>') depth++
  return {
    depth,
    changed: previousDepth > 0 && previousDepth !== depth,
    content: line.slice(prefix.length),
  }
}

function quoteLine(
  quote: { content: string; changed: boolean },
  block: string,
  continuation: boolean,
) {
  const { content, changed } = quote
  if (!changed && block && block !== '<!--') {
    const closed = closesFence(content, block)
    return {
      block: closed ? '' : block,
      paragraph: false,
      text: closed ? '' : content,
    }
  }
  if (block === '<!--' || commentStart.test(content)) {
    const text = afterComment(content)
    return {
      block: text === undefined ? '<!--' : '',
      paragraph: false,
      text: text ?? '',
    }
  }
  if (subheadingStart.test(content))
    return { block: '', paragraph: false, text: subheadingTitle(content) }
  const fence = fenceStart.exec(content)?.[1] ?? ''
  return {
    block: fence,
    text: fence ? '' : content,
    paragraph:
      !!content.trim() &&
      ((!changed && continuation) || !indented.test(content)) &&
      !fence &&
      !headingStart.test(content) &&
      !thematicBreak.test(content),
  }
}

// Each closing fence saves the state of the lines after it for every width
// it can close. Scan the document and each disjoint item backwards so an
// item comment cannot borrow a terminator from a sibling or later paragraph.
function completeComments(lines: string[]) {
  const complete = new Set<number>()
  let itemIndent = 0
  let itemStart = -1
  let paragraph = false
  let quoted = false
  let quotedBlock = ''
  let open = ''
  let quotation: number | undefined
  let quoteDepth = 0
  let commentScope: number | null = null
  const markers = lines.map((raw, index) => {
    let line = continuationLine(raw, itemIndent)
    if (line === undefined) {
      if (commentScope === itemStart) commentScope = null
      quotation = undefined
      quoted = false
      quotedBlock = ''
      paragraph = false
      itemIndent = 0
      open = ''
      line = raw
    }
    const prefix = open ? null : listPrefix(raw, itemIndent, paragraph)
    if (prefix) {
      itemStart = index
      itemIndent = prefix.indent
      line = prefix.line
    }
    const item = itemIndent ? itemStart : -1
    const marker = fenceStart.exec(line)?.[1]
    const quote = open ? undefined : readQuote(line, quoteDepth)
    if (!quote) quotation = undefined
    else if (quotation === undefined || prefix || quote.changed)
      quotation = index
    quoteDepth = quote?.depth ?? (quoted ? quoteDepth : 0)
    const candidate = quote?.content ?? line
    if (!open && commentStart.test(line)) commentScope ??= item
    if (!open) open = marker ?? ''
    else if (closesFence(line, open)) open = ''
    // Keep candidate markers for the reverse scan, but a fence in a
    // comment cannot own lines beyond the first terminator.
    if (commentScope !== null && line.includes('-->')) {
      commentScope = null
      open = ''
      quoted = false
      quotedBlock = ''
      paragraph = !!afterComment(line)
    } else if (quote) {
      const next = quoteLine(
        quote,
        prefix ? '' : quotedBlock,
        !prefix && quoted,
      )
      quotedBlock = next.block
      quoted = next.paragraph
      paragraph = quoted
    } else {
      quotedBlock = ''
      paragraph =
        !open &&
        !marker &&
        !!raw.trim() &&
        ((!prefix && paragraph) || !indented.test(line)) &&
        (!!prefix || !headingStart.test(line)) &&
        !subheadingStart.test(line) &&
        !thematicBreak.test(line)
      if (!paragraph || prefix) quoted = false
    }
    return {
      marker: quote ? fenceStart.exec(candidate)?.[1] : marker,
      candidate,
      owner: quotation === undefined ? item : `quote:${quotation}`,
      item,
      comment: commentStart.test(line),
    }
  })
  function scan(start: number, end: number, scope: number) {
    type Suffix = { paired: boolean; terminators: number; literal: boolean }
    const ticks = new Map<number | string, Suffix[]>()
    const tildes = new Map<number | string, Suffix[]>()
    let suffix: Suffix = { paired: true, terminators: 0, literal: false }
    let pairedAfterFirst = false
    for (let i = end - 1; i >= start; i--) {
      const line = lines[i] ?? ''
      const fence = markers[i]
      const count = line.match(/-->/g)?.length ?? 0
      if (count) {
        pairedAfterFirst = suffix.paired
        suffix = {
          paired: suffix.paired,
          terminators: suffix.terminators + count,
          literal: false,
        }
      }
      // An opening fence can also carry the terminator in its info string.
      if (fence?.marker) {
        const { marker, owner } = fence
        const owners = marker.startsWith('`') ? ticks : tildes
        const after = owners.get(owner)?.[marker.length]
        if (fence.candidate.trim() === marker) {
          // A bullet after a literal terminator can still be example text.
          // A closer within three raw spaces can close that outer fence too.
          const contexts =
            owner !== -1 && closesFence(line, marker) ? [owner, -1] : [owner]
          for (const context of contexts) {
            const ends = owners.get(context) ?? []
            owners.set(context, ends)
            for (let width = 3; width <= marker.length; width++)
              ends[width] = suffix
          }
        }
        // Subtract the suffix beyond the matching fence. Only a single
        // terminator inside this example can keep the span literal.
        const terminators = suffix.terminators
        if (!after) suffix = { paired: false, terminators, literal: false }
        else if (terminators === after.terminators) suffix = after
        else
          suffix = {
            paired: after.paired,
            terminators,
            literal: terminators - after.terminators === 1 && !pairedAfterFirst,
          }
      }
      if (
        suffix.terminators &&
        !suffix.literal &&
        fence?.item === scope &&
        fence.comment
      )
        complete.add(i)
    }
  }
  scan(0, lines.length, -1)
  for (let end = lines.length; end > 0; ) {
    const item = markers[end - 1]?.item ?? -1
    if (item < 0) end--
    else {
      scan(item, end, item)
      end = item
    }
  }
  return complete
}

function columns(prefix: string) {
  let width = 0
  for (const char of prefix) width += char === '\t' ? 4 - (width % 4) : 1
  return width
}

// Decide block boundaries on the source before reading inline comments and code.
function sections(body: string | null) {
  const result = new Map<string, string>()
  if (body === null) return result
  let section = ''
  let fence = ''
  let blockComment = false
  let quoted = false
  let quotedBlock = ''
  let quoteDepth = 0
  let itemIndent = 0
  const paragraph: string[] = []
  function example(line: string) {
    if (line.trim())
      result.set(section, `${result.get(section) ?? ''}[example]\n`)
  }
  function flush() {
    quoted = false
    if (!paragraph.length) return
    const content = inline(paragraph)
    blockComment = content.blockComment
    result.set(section, `${result.get(section) ?? ''}${content.text}\n`)
    paragraph.length = 0
  }
  const lines = body.split(/\r?\n/)
  const comments = completeComments(lines)
  for (const [i, raw] of lines.entries()) {
    let line = continuationLine(raw, itemIndent)
    if (line === undefined) {
      flush()
      quotedBlock = ''
      blockComment = false
      itemIndent = 0
      fence = ''
      line = raw
    }
    if (fence) {
      if (closesFence(line, fence)) fence = ''
      else example(raw)
      continue
    }
    // Only a comment outside a matched span can survive a paragraph break.
    const prefix = listPrefix(raw, itemIndent, quoted || !!paragraph.length)
    if (prefix) flush()
    if (prefix && !blockComment) {
      itemIndent = prefix.indent
      line = prefix.line
    }
    const separator = !line.trim() || thematicBreak.test(line)
    const marker = fenceStart.exec(line)?.[1]
    const quote = readQuote(line, quoteDepth)
    const isHeading = !prefix && headingStart.test(line)
    const isSubheading = subheadingStart.test(line)
    if (!quote || prefix) quotedBlock = ''
    quoteDepth = quote?.depth ?? (quoted ? quoteDepth : 0)
    if (marker || isHeading || isSubheading || separator) flush()
    if (quote && paragraph.length) flush()
    if (comments.has(i)) flush()
    if (blockComment || (!paragraph.length && commentStart.test(line))) {
      flush()
      const text = afterComment(raw)
      blockComment = text === undefined
      if (text) paragraph.push(text)
    } else if (marker) {
      fence = marker
    } else if (isHeading) {
      const heading = line.trimStart()
      if (/^#{1,2}\s/.test(heading))
        section = heading.startsWith('##') ? heading.slice(3).trim() : ''
    } else if (isSubheading) {
      example(subheadingTitle(line))
    } else if (quote) {
      const next = quoteLine(quote, quotedBlock, quoted)
      flush()
      example(next.text)
      quotedBlock = next.block
      quoted = next.paragraph
    } else if (!separator && !quoted) {
      if (!paragraph.length && indented.test(line)) example(raw)
      else paragraph.push(line)
    }
  }
  flush()
  return result
}

function blockerSet(number: number, blockedBy: number[]) {
  for (const blocker of blockedBy) {
    assertIssueNumber(blocker)
    assert(blocker !== number, `/to-tickets: #${number} blocks itself`)
  }
  const blockers = new Set(blockedBy)
  assert(
    blockers.size === blockedBy.length,
    `/to-tickets: repeated blocker for #${number}`,
  )
  return blockers
}

function graph(source: string, tickets: Ticket[], parent: number) {
  assert(Array.isArray(tickets), `/to-tickets: supply ${source}`)
  const result = new Map<number, Set<number>>()
  for (const { number, blockedBy } of tickets) {
    assertIssueNumber(number)
    assert(
      number !== parent && !result.has(number),
      `/to-tickets: invalid or repeated ${source} #${number}`,
    )
    assert(
      Array.isArray(blockedBy),
      `/to-tickets: supply blockedBy for ${source} #${number}`,
    )
    result.set(number, blockerSet(number, blockedBy))
  }
  return result
}

function field(section: string | undefined, name: string) {
  const value = new RegExp(
    `^(?:[-*+] +)?(?:\\*\\*)?${name}:(?:\\*\\*)?[ \\t]*(.*)$`,
    'im',
  )
    .exec(section ?? '')?.[1]
    ?.trim()
  return value &&
    !/^<(?:screenshot\/output\/(?:failing|passing) test run|one-word description)>$/.test(
      value,
    )
    ? value
    : ''
}

function checkSpec(
  { reserved, decisions }: Pick<Handoff, 'reserved' | 'decisions'>,
  body: string | null,
  reference = '',
) {
  const findings: string[] = []
  assert(
    Array.isArray(reserved) &&
      decisions &&
      typeof decisions === 'object' &&
      !Array.isArray(decisions),
    'supply reserved and decisions',
  )
  for (const name of reserved) {
    assert(
      typeof name === 'string' && name.trim(),
      'name each reserved decision',
    )
    const answer = decisions[name]
    if (
      !Object.hasOwn(decisions, name) ||
      typeof answer !== 'string' ||
      !answer.trim()
    )
      findings.push(`/grill-with-docs: record the decision for ${name}`)
  }
  const spec = sections(body)
  for (const heading of [
    'Problem Statement',
    'Solution',
    'User Stories',
    'Implementation Decisions',
    'Testing Decisions',
    'Out of Scope',
    'Further Notes',
  ]) {
    if (!spec.get(heading)?.trim())
      findings.push(`/to-spec${reference}: fill in ${heading}`)
  }
  return findings
}

function check(input: Handoff) {
  const { parent, approvedParentBlockers, approved, subIssues, pr } = input
  assertIssueNumber(parent.number)
  const findings = checkSpec(input, parent.body, ` #${parent.number}`)
  const expected = graph('approved', approved, parent.number)
  assert(
    typeof parent.repository_url === 'string' && parent.repository_url.trim(),
    '/to-spec: supply parent repository_url',
  )
  function local(issue: NativeIssue) {
    assert(
      issue.repository_url === parent.repository_url,
      `/to-tickets: #${issue.number} must identify the parent repository`,
    )
    return issue.number
  }
  assert(Array.isArray(subIssues), '/to-tickets: supply subIssues')
  const observed = graph(
    'subIssues',
    subIssues.map((child) => {
      const number = local(child)
      assert(
        Array.isArray(child.blockedBy),
        `/to-tickets: supply blockedBy for subIssues #${number}`,
      )
      return { number, blockedBy: child.blockedBy.map(local) }
    }),
    parent.number,
  )
  if (!expected.has(pr.ticket))
    findings.push(`/pr: #${pr.ticket} is not in the approved split`)
  if (approvedParentBlockers !== undefined || parent.blockedBy !== undefined) {
    assert(
      Array.isArray(approvedParentBlockers) && Array.isArray(parent.blockedBy),
      '/to-tickets: supply both approvedParentBlockers and parent.blockedBy',
    )
    expected.set(
      parent.number,
      blockerSet(parent.number, approvedParentBlockers),
    )
    observed.set(
      parent.number,
      blockerSet(parent.number, parent.blockedBy.map(local)),
    )
  }
  for (const [from, to, difference] of [
    [expected, observed, 'missing'],
    [observed, expected, 'unexpected'],
  ] as const) {
    for (const [ticket, blockers] of from) {
      const other = to.get(ticket)
      if (!other)
        findings.push(
          `/to-tickets: ${difference} sub-issue #${ticket} of #${parent.number}`,
        )
      else
        for (const blocker of blockers) {
          if (!other.has(blocker))
            findings.push(
              `/to-tickets: #${ticket} ${difference} native blocker #${blocker}`,
            )
        }
    }
  }
  return findings.concat(checkPullRequest(parent.number, pr))
}

export function checkPullRequest(parent: number, pr: Handoff['pr']) {
  assertIssueNumber(parent)
  assertIssueNumber(pr.ticket)
  assert(typeof pr.changesDesign === 'boolean', '/pr: supply changesDesign')
  const findings: string[] = []
  const pull = sections(pr.body)
  const summary = pull.get('Summary')?.trim().replace(/\s+/g, ' ')
  if (!summary || summary === '<diagram, diff-sketch, or tree>')
    findings.push('/pr: fill in Summary')
  // Actual item markers are already stripped. A leading number left in
  // prose must not introduce a declaration through sentence splitting.
  const declarations = [...pull.values()]
    .join('\n')
    .split(/\n|\.(?<!^\d+\.) +|[!?] +/m)
  const closes = new RegExp(
    `^(?:close[sd]?|fix(?:es|ed)?|resolve[sd]?):? +#${pr.ticket}(?:[.,;\\s]|$)`,
    'i',
  )
  const partOf = new RegExp(`^Part of +#${parent}(?:[.,;\\s]|$)`, 'i')
  if (!declarations.some((line) => closes.test(line)))
    findings.push(`/pr: declare Closes #${pr.ticket}`)
  if (!declarations.some((line) => partOf.test(line)))
    findings.push(`/pr: declare Part of #${parent}`)
  for (const name of ['Before', 'After']) {
    if (!field(pull.get('Evidence'), name))
      findings.push(`/pr: fill in ${name}`)
  }
  const design = pull.get('Design')?.trim().replace(/\s+/g, ' ')
  if (
    pr.changesDesign &&
    (!design ||
      design === '<choices, confirmed departures or changes to constraints>' ||
      /^<only when the PR changes \[code\]:.*>$/.test(design))
  )
    findings.push('/pr: fill in Design')
  const danger = pull.get('Merge Danger')
  if (!/^(one|two)-way\b/i.test(field(danger, 'Door')))
    findings.push('/pr: specify a one-way or two-way Door')
  if (!field(danger, 'Blast Radius')) findings.push('/pr: fill in Blast Radius')
  return findings
}

type Requirement = { id: string; kind: string; blockedBy: string[] }
export type Proposal = {
  version: number
  parent: { blockedBy: string[] }
  existing: Requirement[]
  tickets: (Requirement & {
    title: string
    body: string
    pullRequests: number
  })[]
}

// Walk in finish order, then backwards through dependents. Each group
// reaches itself; tickets merely waiting on a cycle stay out of the report.
function cycles(edges: Map<string, Set<string>>) {
  const reverse = new Map<string, string[]>()
  for (const id of edges.keys()) reverse.set(id, [])
  for (const [id, needs] of edges)
    for (const need of needs) reverse.get(need)?.push(id)

  const seen = new Set<string>()
  const finished: string[] = []
  for (const root of edges.keys()) {
    const stack = [{ id: root, leaving: false }]
    while (stack.length) {
      const step = stack.pop()
      if (!step) break
      const { id, leaving } = step
      if (leaving) finished.push(id)
      else if (!seen.has(id) && edges.has(id)) {
        seen.add(id)
        stack.push({ id, leaving: true })
        for (const next of edges.get(id) ?? [])
          stack.push({ id: next, leaving: false })
      }
    }
  }
  const groups: string[][] = []
  for (const id of finished.reverse()) {
    if (!seen.delete(id)) continue
    const group = [id]
    for (const member of group)
      for (const next of reverse.get(member) ?? [])
        if (seen.delete(next)) group.push(next)
    if (group.length > 1 || edges.get(id)?.has(id)) groups.push(group.sort())
  }
  return groups
}

function prerequisites(text: Map<string, string>) {
  const needs = new Set<string>()
  let none = false
  for (const [heading, content] of text) {
    for (const line of content.split('\n')) {
      if (!line || line === '[example]') continue
      const declaration =
        /^(?:\*\*)?(?:Blocked by|Prerequisites?):(?:\*\*)?\s*(.*)$/i.exec(line)
      const list =
        declaration?.[1] ??
        (/^(Blocked by|Prerequisites?)$/i.test(heading) ? line : undefined)
      if (list === undefined) continue
      if (/^None(?: \(can start immediately\))?\.?$/i.test(list)) none = true
      else for (const name of list.split(',')) needs.add(name.trim())
    }
  }
  return { needs, none }
}

export function proposal({ version, parent, existing, tickets }: Proposal) {
  assert(version === 1, '/to-tickets: supply version 1')
  assert(Array.isArray(existing), '/to-tickets: supply existing issues')
  assert(
    Array.isArray(tickets) && tickets.length,
    '/to-tickets: supply tickets',
  )
  const findings: string[] = []
  const kinds = ['implementation', 'acceptance', 'release']
  const kindById = new Map<string, string>()
  const edges = new Map<string, Set<string>>()
  function blockers(id: string, list: string[]) {
    assert(
      Array.isArray(list) &&
        list.every((b) => typeof b === 'string' && b.trim()),
      `/to-tickets ${id}: supply blockedBy`,
    )
    const needs = new Set(list)
    assert(needs.size === list.length, `/to-tickets ${id}: repeated blocker`)
    return needs
  }
  const inherited = blockers('parent', parent?.blockedBy)
  edges.set('parent', new Set(tickets.map((t) => t.id)))
  edges.set('parent blockers', inherited)
  function add(node: Requirement, pattern: RegExp) {
    const { id, kind, blockedBy } = node
    assert(
      typeof id === 'string' &&
        pattern.test(id) &&
        id !== 'parent' &&
        id !== 'none',
      `/to-tickets: invalid identity ${id}`,
    )
    assert(!kindById.has(id), `/to-tickets: repeated identity ${id}`)
    assert(
      kinds.includes(kind),
      `/to-tickets ${id}: choose ${kinds.join(', ')}`,
    )
    kindById.set(id, kind)
    const needs = blockers(id, blockedBy)
    edges.set(id, needs)
    return needs
  }
  for (const issue of existing) {
    add(issue, /^#[1-9]\d*$/)
    assertIssueNumber(Number(issue.id.slice(1)))
  }
  let parentKind = 'implementation'
  for (const ticket of tickets) {
    const needs = add(ticket, /^[a-z][a-z0-9-]*$/)
    if (kinds.indexOf(ticket.kind) > kinds.indexOf(parentKind))
      parentKind = ticket.kind
    const { id, title, body, pullRequests } = ticket
    assert(
      typeof title === 'string' && title.trim() && !/[\r\n]/.test(title),
      `/to-tickets ${id}: supply a title`,
    )
    assert(typeof body === 'string', `/to-tickets ${id}: supply the issue body`)
    if (pullRequests !== 1)
      findings.push(`/to-tickets ${id}: plan exactly one pull request`)
    const text = sections(body)
    if (!text.get('What to build')?.trim())
      findings.push(`/to-tickets ${id}: fill in What to build`)
    if (!/^\[ \][ \t]+\S/m.test(text.get('Acceptance criteria') ?? ''))
      findings.push(`/to-tickets ${id}: add a checkbox to Acceptance criteria`)
    const declared = prerequisites(text)
    if (declared.none && (needs.size || declared.needs.size))
      findings.push(`/to-tickets ${id}: replace None with the actual blockers`)
    for (const name of declared.needs) {
      if (!needs.has(name))
        findings.push(
          `/to-tickets ${id}: include textual prerequisite '${name}' in blockedBy`,
        )
      needs.add(name)
    }
    for (const blocker of inherited) {
      if (!needs.has(blocker)) {
        findings.push(
          `/to-tickets parent: move ${blocker} to the tickets that need it; ${id} does not`,
        )
        break
      }
    }
  }
  kindById.set('parent', parentKind)
  for (const [id, needs] of edges) {
    const kind = kindById.get(id)
    for (const blocker of needs) {
      const need = kindById.get(blocker)
      if (!need) findings.push(`/to-tickets ${id}: unknown blocker ${blocker}`)
      else if (kind && kinds.indexOf(need) > kinds.indexOf(kind))
        findings.push(
          `/to-tickets ${id}: ${need} requirement ${blocker} cannot block ${kind}`,
        )
    }
  }
  for (const { id } of tickets) edges.get(id)?.add('parent blockers')
  for (const group of cycles(edges))
    findings.push(`/to-tickets: break dependency cycle: ${group.join(', ')}`)
  return {
    findings,
    summary: {
      parentBlockers: parent.blockedBy,
      tickets: tickets.map(({ id, title, kind, blockedBy }) => ({
        id,
        title,
        kind,
        blockedBy,
      })),
    },
  }
}

if (import.meta.main) {
  let findings: string[]
  let summary: ReturnType<typeof proposal>['summary'] | undefined
  try {
    if (process.argv[2] === '--draft') {
      findings = checkSpec(
        JSON.parse(process.env.INTERVIEW ?? ''),
        process.env.SPEC ?? null,
      )
    } else {
      const input = JSON.parse(readFileSync(0, 'utf8'))
      if (process.argv[2] === '--proposal') {
        const report = proposal(input)
        findings = report.findings
        if (!findings.length) summary = report.summary
      } else findings = check(input)
    }
  } catch (error) {
    findings = [
      error instanceof assert.AssertionError
        ? error.message
        : 'supply a complete JSON handoff',
    ]
  }
  console.log(
    JSON.stringify({
      structural: findings.length ? 'fail' : 'pass',
      semanticReview: 'required',
      findings,
      summary,
    }),
  )
  if (findings.length) process.exitCode = 1
}
