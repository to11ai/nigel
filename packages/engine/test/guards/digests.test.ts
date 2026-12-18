import { expect, test } from 'vitest'
import { filesUnder } from './source.ts'

// Why: content is what a removal can take, and a digest of it that stays
// lets a reader of the database hash guesses of the content against it. The
// rule that says when a digest needs a salt is in "A hash that cannot be
// guessed" in docs/design/tasks-and-process.md. A statement that makes a
// digest is therefore listed here, with what the digest covers and what a
// removal does to it. A new one fails this test until it is listed. The
// guard reads comments too.

const folders = ['src']

// For each file, one line for each statement in it that makes a digest.
const listed: Readonly<Record<string, ReadonlyArray<string>>> = {
  'src/api/client.ts': [
    'downloaded bytes: compared with the response digest in memory and never kept',
  ],
  'src/api/files.ts': [
    'streamed bytes: compared with the attachment digest in memory and never kept',
  ],
  'src/cli/download.ts': [
    'staged bytes: compared with the selected attachment before publication and never kept as a digest',
  ],
  'src/cases/agent.ts': [
    'expected case output: compared in memory with the attachment digest and never stored',
  ],
  'src/definition/run-spec.ts': [
    'each file of a skill, which run.spec records: a file of the definition snapshot, which no removal takes',
    'the instructions of an agent, which run.spec records: a file of the definition snapshot, which no removal takes',
  ],
  'src/engine/artifacts.ts': [
    'the document of an artifact, stored without a salt: its reference is a content member of artifact.added, so the digest goes with a removal, which also deletes the content that no other event refers to',
  ],
  'src/engine/create.ts': [
    'normalized masked task input and ordered file versions: removing task.created or any input attachment clears the comparison digest but keeps the reference',
  ],
  'src/engine/digest.ts': [
    'the digest of a gate, which gate.opened holds and which stays: it covers the salt of the gate, which the removal that empties the subject empties with it',
  ],
  'src/engine/spec.ts': [
    'the prompt of a run, stored with a salt: run.spec holds the digest outside its content, so it stays, and the salt is deleted with the prompt',
    'the catalogue and selected files share one salt per attempt: run.spec keeps the salted digest, and removal of any catalogue entry deletes both lists and the salt, even for metadata alone',
    'a long value of a variable, stored with a salt: its reference is content of run.spec, and the salt is deleted with the value',
  ],
  'src/local/consent.ts': [
    'local consent for this folder, account and machine: no task content, unaffected by removal',
  ],
  'src/runner/blobs.ts': [
    'the bytes of a task file: removal takes the digest from the event and queues deletion of the last copy under that digest',
  ],
  'src/runner/continuation.ts': [
    'the bytes of a required file: compared with the attachment and never kept',
  ],
  'src/runner/restore.ts': [
    'the bytes restored from storage: compared with the claim in memory and never kept',
  ],
  'src/runner/tools.ts': [
    'the definition of an engine tool, which run.tools records: it holds no task content and stays after removal',
  ],
  'src/store/content.ts': [
    'the digest of a stored content, with a salt when its caller asks for one: each caller of `store` is listed with what a removal does to it',
  ],
  'src/store/cursor.ts': [
    'the check part of a cursor: it covers the task and the position, which are no content',
  ],
  'src/store/hash.ts': [
    'the SHA-256 of a text, the function itself: each caller is listed',
    'the hash of a payload with its salt, the function itself: each caller is listed',
    'the hash of a payload in its canonical form with its salt, the function itself: each caller is listed',
    'the hash of an event: it covers the hash of the payload and neither the payload nor the salt, so a removal does not change it',
  ],
  'src/store/migrate.ts': [
    'the text of a migration that is applied: a file of the source, which no removal takes',
    'the text of a migration that was applied, compared with what was recorded: a file of the source, which no removal takes',
  ],
  'src/store/migrations/0005_contents.sql': [
    'the check that a stored content fits its digest, with its salt when it has one: the digest of src/store/content.ts, and nothing of its own is kept',
  ],
  'src/store/snapshots.ts': [
    'the digest of a definition snapshot, which task.created holds: a definition is no content, and no removal takes it',
  ],
  'src/store/thread.ts': [
    'the hash of a payload that the check of a thread works out again: it is compared and not kept, and a removed payload is not checked',
  ],
  'src/store/with-task.ts': [
    'the hash of the payload of an event, which the chain covers and which stays: it covers the salt of the event, which remove_payload takes away with the payload',
  ],
}

const forms = [
  // A function that hashes and is called, in TypeScript or in SQL.
  /(?<!\w)(?<!function\s+)(?:md5|sha(?:1|224|256|384|512)|saltedHash|payloadHash|createHash|createHmac)\s*\(/gi,
  // The two functions of pgcrypto, without white space before the bracket.
  // Why without: a comment can say "the digest (see the design)".
  /(?<![.\w])(?:digest|hmac)\(/gi,
  // A function that hashes and is handed on as a value. Why not in front of
  // `values`: a column of an `insert` can have the name of such a function.
  /(?<=[,(]\s*)(?:sha256|saltedHash|payloadHash)(?=\s*[,)])(?![^()]*\)\s*(?:values|VALUES)\b)/g,
  // The hash of Web Crypto and the hash of Node.js in one call.
  /\bsubtle\s*\.\s*digest\b|\bcrypto\s*\.\s*hash\b/g,
  // Stored content: `store` makes its digest, with a salt or without.
  /\.store\s*\(/g,
]

// The text with each import written over by spaces, so that the name of a
// function in an import is no statement and every line keeps its number.
const imports =
  /^[ \t]*(?:import|export)\b[^'"`;=()]*?\bfrom\s*['"][^'"]+['"]/gm

function withoutImports(text: string): string {
  return text.replace(imports, (found) => found.replace(/[^\n]/g, ' '))
}

// The lines of a text on which a statement makes a digest, one for each
// statement.
function digestsIn(text: string): number[] {
  const code = withoutImports(text)
  const starts = new Set<number>()
  for (const form of forms) {
    for (const match of code.matchAll(form)) starts.add(match.index)
  }
  return [...starts]
    .sort((a, b) => a - b)
    .map((start) => code.slice(0, start).split('\n').length)
}

test('every statement that makes a digest in the source is listed', async () => {
  const found: string[] = []
  const files = await filesUnder(folders)
  for (const file of files) {
    const lines = digestsIn(file.text)
    const count = listed[file.path]?.length ?? 0
    if (lines.length !== count) {
      found.push(
        `${file.path} makes a digest on the lines ${lines.join(', ')} and lists ${count}`,
      )
    }
  }
  for (const path of Object.keys(listed)) {
    if (!files.some((file) => file.path === path)) {
      found.push(`${path} is listed and is not there`)
    }
  }
  expect(found).toEqual([])
})

// The guard is only as good as its patterns, so the patterns have tests too.
test('the guard finds each way to make a digest', () => {
  const texts = [
    'const digest = sha256(key)',
    'const digest = sha256 (key)',
    "const hash = createHash('sha256')",
    "const hash = crypto.createHash('sha256')",
    "const mac = createHmac('sha256', secret)",
    'const payload_hash = saltedHash(salt, form)',
    'const hash = yield* payloadHash(event.salt, event.payload)',
    'return Effect.map(canonical(fields), sha256)',
    'return texts.map(sha256)',
    'return Effect.map(canonical(payload), sha256, options)',
    "const bytes = await crypto.subtle.digest('SHA-256', data)",
    "const digest = crypto.hash('sha256', text)",
    'document: yield* context.store(document)',
    'yield* context.store(spec.prompt, { salted: true })',
    "check (digest = encode(sha256(convert_to(text, 'UTF8')), 'hex'))",
    "check (digest = encode(SHA256(convert_to(text, 'UTF8')), 'hex'))",
    'update t set key_digest = md5(key)',
    "update t set key_digest = encode(digest(key, 'sha256'), 'hex')",
    "update t set key_digest = encode(hmac(key, secret, 'sha256'), 'hex')",
    'update t set key_digest = sha512(key::bytea)',
  ]
  expect(texts.filter((text) => digestsIn(text).length !== 1)).toEqual([])
})

test('the guard gives the line of each digest, and one line for one statement', () => {
  expect(
    digestsIn(
      "import { sha256 } from './hash.ts'\n\nconst a = sha256(one)\nconst b = [\n  sha256(two), sha256(three),\n]",
    ),
  ).toEqual([3, 5, 5])
})

test('the guard allows what makes no digest', () => {
  const texts = [
    "import { payloadHash, sha256 } from '../../src/store/hash.ts'",
    "import {\n  payloadHash,\n  sha256,\n  saltedHash,\n} from './hash.ts'",
    "export { payloadHash, sha256, saltedHash } from './hash.ts'",
    'export function sha256(text: string): string {',
    'export function saltedHash(salt: string, form: string): string {',
    "return hash.update(bytes).digest('hex')",
    '/** The SHA-256 of the UTF-8 bytes of a text, as 64 hex characters. */',
    '// Content that is stored once under its digest (see the database).',
    "digest text not null check (digest ~ '^[0-9a-f]{64}$'),",
    'payload_hash text not null,',
    "const reference = { digest: '', size: 0 }",
    "s.payload -> 'prompt' ->> 'digest' as digest,",
    'const digests = only.map((row) => String(row.digest))',
    'const salt = yield* newSalt',
    'store: (text, options) => store(change, text, options),',
    "const store = (change: Change, text: string) => 'x'",
    'return yield* eventHash(event)',
    "'insert into migrations (name, sha256) values ($1, $2)',",
    'insert into migrations (name, sha256, at)\n  VALUES ($1, $2, $3)',
  ]
  expect(texts.filter((text) => digestsIn(text).length > 0)).toEqual([])
})
