# Rules for working on nigel

These rules apply to people and to agents.

## Read first

- [README.md](README.md) says what nigel is, why it exists, what it must be best at, what it must also do well and what it must never become.
- The design is in [docs/design](docs/design/). Read [Overview](docs/design/overview.md) and the document for the part you change before you change code. [Implementation](docs/design/implementation.md) has the layout, the libraries, the form of the ids, the states and events, and the default numbers.
- [docs/roadmap.md](docs/roadmap.md) says what each milestone builds.
- Work is tracked in GitHub issues. One issue is one pull request. A large piece of work is a spec: a parent issue whose tickets are its sub-issues, linked by the issues that block them.

## Documents

- The repository holds design documents. They describe what exists and what a milestone builds, and they say from which milestone a part holds.
- `README.md` is for a reader who decides whether nigel fits. It lets that reader understand the project without opening another document. It holds what nigel is, its status, what can be built with it, why it exists, what it must be best at, must also do well and must never become, how it works in short with one example of a process, the milestones in one table, and where to read more. Do not shorten it and do not move these parts out.
- `docs/design/` is for a reader who is about to read or change the design. Definition syntax, interfaces, states and numbers go there, one document per topic, and not into `README.md`. Milestones go into `docs/roadmap.md`.
- A piece of text has one home. "Why", "What nigel must be best at", "What nigel must also do well" and "What nigel must never become" are in `README.md` only, and `docs/design/overview.md` links to them. Do not copy text from one document into another; link to it. A guard test enforces this.
- The repository holds no plans and no proposals. A plan belongs to its issue. The reason for a choice goes into a short "Why" next to what it explains.
- A decision gets a record under `docs/adr/` only when it is hard to reverse, surprising without its context and the result of a real trade-off. The record is short and links to the design. It does not repeat it.
- A decision that changes the design goes into the design when it is made, in the pull request that closes its issue. **Why.** Later work is specified from the design, and it does not see a decision that only an issue holds.
- The code follows the design. A pull request that changes behaviour which the design describes changes the design with it.
- An agent builds what the design says. Where it would build something that the design contradicts, it asks a person before it builds. Where the design leaves a case open, it chooses and writes the choice into the design. The pull request lists both: each departure from the design with who confirmed it, and each choice.

## Dependencies

- A tool or dependency is added only after its issue has shown the options with data and a person has chosen. The options are judged by four criteria: documentation made for agents, output and errors that are clear and can be read by a machine, use wide enough that models know the tool, and types that catch a mistake before the code runs.
- The tools and dependencies, the form of their versions and the rules for installs are in [Libraries](docs/design/implementation.md#libraries).
- pnpm is the package manager, at the version that `packageManager` in the root `package.json` pins. Run its commands from the root: `pnpm install`, `pnpm check` (see [Tests](#tests)), and `pnpm lint --write`, which applies the safe fixes of Biome.

## Code

The engine lies in `packages/engine/`. The paths in these rules (`src/...`, `test/...`, `schemas/...`) are relative to it.

- ESM only (`"type": "module"`). Relative imports carry the `.ts` extension.
- Only erasable TypeScript syntax: no `enum`, no `namespace`, no parameter properties.
- No `Bun.*` API in `src/`.
- A comment says what the code next to it does, or why it is so. A reason starts with `Why` and gives the constraint that holds now, not how the code came to be. A comment does not repeat the name next to it.
- A comment holds no number of an issue or a pull request and no link to one, no marker such as `TODO` and no plan for later work. These belong to the issue and to the commit message. A guard test enforces the numbers, the links and the markers.
- A comment names what it means and does not point by position alone ("as above", "see below"). A guard test enforces this. A change that moves or removes code moves or removes its comments with it.
- The core is `src/definition`, `src/store`, `src/engine` and `src/runs`. It must not mention git, GitHub, repositories or pull requests. A guard test enforces this.
- The engine never writes a request to a model. The relay forwards requests that a harness wrote. No code in `src/` builds the body of a model request, and no `package.json` of the workspace depends on a model SDK, the provider packages of Effect included. Guard tests enforce both.
- Every change to a task happens inside `withTask` and appends at least one event. A body that saves the task and appends nothing fails with a defect. The exceptions are changes that only claim, count or mark a row and leave the task as it is: a claim that finds the task no longer blocked, a failed attempt before the last one and the mark that the object of a raw transcript was deleted ([why](docs/design/tasks-and-process.md#tasks-and-the-thread)), a further refusal of the same person at a gate, and a timer that finds its gate no longer open ([why](docs/design/tasks-and-process.md#the-process)). Such a change appends nothing.
- A change to a task, its events and every intention that follows from it commit in one transaction. An intention is a run to queue, a gate to open, a timer or a message to an outside system. No code acts first and records afterwards.
- Every background action is a row that a worker claims. Before it acts, the worker checks under the lock of the task that the action is still wanted. Every such action can run twice without harm. The one exception is the delete of the object of a raw transcript that is not wanted: the control loop reads the unwanted rows, claims none and checks nothing under a lock, and the delete can run twice without harm as well ([why](docs/design/tasks-and-process.md#tasks-and-the-thread)).
- Everything outside Postgres happens at least once. A call to an outside system carries an idempotency key.
- No input or output happens while the lock of a task is held. Inside `withTask`, code reads and writes the database and computes. It calls no outside system, reads no file and calls no plug-in function that can wait. The body of `withTask` takes no service, so the type check refuses such a call, and a guard test over the imports is the second line.
- No code updates or deletes an event. A payload is removed, and the stream events of a task that has ended are deleted, only through the two database functions for it.
- Every event type has a class, a version and a payload schema in `schemas/events`. A payload that changes gets a new version.
- When a change to the definition language would make a valid definition fail, say so and suggest a new version. Change the version only after a person approves it. During early development it stays at `v1` ([Definition files](docs/design/definitions.md#definition-files)).
- An event type ships with the issue that first writes it: an entry in the registry in `src/store/event-types.ts` and the schema file that the code generates. Until 0.1 is released, every version stays 1.
- A column or a table that keeps text or a value from a payload, or anything that is worked out from one, such as a digest, is emptied by `removePayload`, and the test in `test/store/removal.test.ts` that no table holds a removed text names it. Taking content out of a thread is a removal, never an erasure.
- When code may keep a digest of content, and when that digest needs a salt, is in [A hash that cannot be guessed](docs/design/tasks-and-process.md#what-the-thread-proves). A statement that makes a digest is listed in the guard test `test/guards/digests.test.ts`, with what the digest covers and what a removal does to it.
- A table, a column or a grant comes from a migration file in `src/store/migrations/`. A migration file that was merged is never edited; a change is a new file. No migration holds a sequence, a `serial` or identity column or `nextval`, and no column has a default that reads a clock. Guard tests enforce the counters, and `migrate` refuses an applied file that changed.
- An event's `actor` is set by the control plane. It is never taken from agent input.
- An event's trust level is set by the control plane from who wrote the text. It is never taken from the writer, and the default is `external`.
- The control plane makes the id of a project, a task and a run, in the form that `docs/design/implementation.md` gives. No id comes from a counter of the database.
- Nothing leaves the runner without the one step that makes text safe to store and masks secrets.
- A way into the engine that takes text refuses a zero character in it with the answer that it gives for a fault of its input, and a text with one that names a task, a project, a run or a content names nothing ([Text that cannot be stored](docs/design/implementation.md#states-and-events)). A way in declares its input as a schema whose texts have the types `Text`, `Name`, `StoredJson` or `TextMap`, with the function of its kind of caller ([How the code uses Effect](docs/design/implementation.md#how-the-code-uses-effect)). Two guard tests enforce this: `test/guards/ways-in.test.ts` finds every way in and lists each that declares no input with its reason, and `test/guards/typed-inputs.test.ts` refuses a text of an input without a type, unless it lists the place with why its way in judges that text itself. `test/engine/zero-character.test.ts` tries every way in, and a new way in adds its case there.
- A write for a run names its attempt. It checks, in the transaction that writes and under the lock of the task, that the attempt is the current one. The task is locked first, then the run.
- A change takes no lock that a change to another task can want. Every row that a change writes belongs to its task, and no row is shared between tasks. The one exception is the change that finishes or cancels a task: it writes an `unblock` row for each blocked task that needs it, and takes the lock of none of them ([why](docs/design/tasks-and-process.md#tasks-and-the-thread)). A statement that names the lock of a row is listed in the guard test `test/guards/named-locks.test.ts`, with what it locks. A deadlock is a fault of the engine, and no code retries one ([why](docs/design/implementation.md#the-database-in-01)).
- A transaction that needs the locks of several tasks takes them in the order of their ids. Unblocking a task is a change under the lock of that task alone, done by a claimed row.
- A process that a run starts gets a written-out environment. Only `src/sandbox/process-guard.mjs` imports `node:child_process`. Its `startProcess` requires the environment. Nothing passes on the environment of the runner.
- `src/store`, `src/engine` and `src/runs` take time only from the service `TransactionClock`, inside the transaction that uses it, after the lock is taken. The one exception is the check of the leases: it reads the time when it starts and keeps it as the time of its last check in a transaction of its own after its changes ([why](docs/design/implementation.md#how-the-code-uses-effect)). In production it reads the database's time with `clock_timestamp()` and never with `now()`. No code there reads the `Clock` of Effect or `Date` without arguments, and no statement calls `now()` or `current_timestamp`. Tests provide `testTransactionClock` and move the `TestClock`. A guard test enforces this ([Time](docs/design/implementation.md#how-the-code-uses-effect)).
- A plug-in lives in this repository, and its interface (`src/harness/types.ts`, `src/sandbox/types.ts`) is written with Effect ([why](docs/adr/0003-plug-ins-live-in-the-repository.md)). No type of an outside protocol, such as ACP, and of no library but Effect appears in it.
- A default number changes in the table of `docs/design/implementation.md` and in the code together.
- A check of a definition reports a fault once, and its message names everything that takes part in it. Stages that meet in one stage are one problem at that stage, and not one for each pair of them.
- The time, the memory and the number of problems of a check grow in step with the size of the definition, up to its limits. A check that walks the stages has its worst case in `test/definition/scale.test.ts`. Where a check cannot keep this, its issue names a limit before the code is written.

## Effect

- nigel's code is written with Effect 4 ([why](docs/adr/0001-effect-as-the-programming-model.md)).
- Before you write Effect code, read the guidance that ships inside the installed package: `packages/engine/node_modules/effect/AGENTS.md` and the examples under `packages/engine/node_modules/effect/ai-docs/src/`. They match the version in the lock file. Most examples elsewhere are for Effect 3. The source and the guidance of Effect are not copied into the repository.
- How nigel declares a service, an error, a transaction, time and a test is in [How the code uses Effect](docs/design/implementation.md#how-the-code-uses-effect). Write it in that way.
- In 0.1 `src/` uses the stable core of Effect only. It imports no module that the installed Effect does not mark `@stability stable`: none marked `unstable`, such as `effect/sql`, `effect/http`, `effect/cli` or `effect/workflow`, and none marked `experimental`. A guard test enforces this.
- `src/` never imports the model abstraction that ships inside the Effect package (`effect/ai`, which also holds the MCP modules of Effect). A guard test enforces this.
- nigel's own schemas are written with the `Schema` module of `effect`, which is stable. The modules under `effect/schema` are not.

## Tests

- Before writing code or reviewing a change, follow the [testing guide](docs/agents/testing.md). It governs failing proof, which cases to keep, how to wait and what evidence to review.
- `pnpm check` runs the type check, the lint and the tests. It passes before every commit.
- Tests use the fake harness and the fake sandbox. Only tests under `test/live` may need a model or a login. They run with `pnpm test:live` and not in `pnpm check`. The other test groups are in [Testing](docs/design/implementation.md#testing).
- Fixtures and examples use neutral names such as `acme/api` and `alice`.

## Commits and pull requests

- Before selecting implementation work, run [pnpm ready](docs/agents/issue-tracker.md#ticket-readiness). Refresh claims, blockers, base and decisions in the issue and discussion before starting. Get approval for the work or batch separately. Reports are advisory. An unknown result never grants permission.
- Commit message: `<type>(<scope>): <summary in imperative mood, max 60 chars>`, a blank line, then why the change was needed. `type` is one of feat, fix, docs, refactor, test, chore. `scope` is the top-level folder or package.
- A pull request names the issue it closes. A ticket of a spec also names the spec with `Part of #<spec>`.
- Tickets that build on each other are stacked pull requests: each is based on the branch of the ticket before it and names that pull request. When the one below merges, the next is based on `main`. Each merges in the order of the stack.
- An agent commits and pushes each finished fix to the branch of an open pull request, and does not ask again for each push.
- Before landing, run `pnpm eligibility <pr> --json` from a trusted checkout. Follow [Merge eligibility](docs/agents/issue-tracker.md#merge-eligibility) to verify the exact integration, prerequisites, discussions and confirmations independently. Refresh on any change to the PR, head or base. Resolve gaps in the evidence and check authority separately under the rules below.
- A pull request is merged, by a person or by an agent, when `pnpm check` passes on its last commit and every review comment is settled: its finding is fixed, or the answer says why it is not. An objection of a person stands until that person lifts it, and no answer of an agent settles it.
- An agent may merge only while nigel is built as it is today: by agents that work under the login of a maintainer. When nigel builds nigel, its agents use an account of their own that has no right to merge, as the Fence check of the [roadmap](docs/roadmap.md#01-nigel-builds-nigel) says, and a person merges.
- An agent does not force-push.
- Never commit a secret, a token or a private name.

## Agent skills

Before using `/grill-with-docs`, `/to-spec`, `/to-tickets`, `/implement`, `/implement-spec`, `/diagnosing-bugs`, `/code-review` or `/pr`, follow [Development checks](docs/agents/development.md). These repository rules override conflicting steps in both the copied skills and the Claude Code plugin. Pass them to anyone doing a step on your behalf.

### Issue tracker

Issues and specs are GitHub issues of this repository. See `docs/agents/issue-tracker.md`.

### Triage labels

The five default labels: `needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: `GLOSSARY.md` at the root holds the terms, and decision records lie under `docs/adr/`. See `docs/agents/domain.md`.
