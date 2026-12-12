# Implementation

This document records the choices for milestone 0.1. A choice changes here first and then in the code. Rules for writing code are in [AGENTS.md](../../AGENTS.md), and how the code uses Effect is in [How the code uses Effect](#how-the-code-uses-effect).

## API and CLI

- **Files at task creation (from 0.1).** `nigel task create --start convert --file input/source.mov=./recording.mov` streams a local file to a task path through the authenticated API. Repeat `--file` for more inputs. Record who supplied each file. Apply the same path checks, storage limits, catalogue and removal rules as for attached files. No stage can start until the complete input set is available. An interruption leaves no runnable task with partial inputs.
- **File downloads (from 0.1).** The authenticated API streams an immutable file version with its length and a stable version validator. It supports a single HTTP byte range. The CLI resumes a partial download only after confirming the same version. Otherwise it starts afresh or asks for another destination. No public signed links, multipart ranges or resumable external uploads in 0.1.
- **Removal during download.** Once removal commits, refuse new reads and range requests for that version. The local control plane interrupts active downloads as soon as it learns of the removal. Track the attachment, not just its digest: a separate attachment of the same bytes remains available. Bytes already delivered cannot be recalled.
- **Files at an approval (from 0.1).** Before answering, a person can inspect the open gate with `nigel task approval show <task> <gate>` and download its files with `nigel task download <task> --approval <gate> --output <directory>`. Both use the authenticated API. Show paths, sizes, producing stages and immutable version identities. Resolve each download against the gate opening the person inspected, never against the newest file at a path. Neither a listing nor a download proves that a person inspected the bytes.
- **HTTP API:** webhook endpoints for connector instances; tasks (create, list, read, cancel, move, raise); threads (history from a cursor, live stream, a check of the hashes, the removal of a payload); comments, answers and approvals; runs; definitions (validate, apply); connector instances; users, tokens and secrets. From 0.3 it also serves one typed stream of milestones over the tasks that the reader may see, which boards and the console read.
- **Runner API:** the calls with which a runner reaches the control plane: claim, heartbeat, which delivers the steering messages, append events, the call of an engine tool, the end of an attempt, give-back, the pause of a waiting attempt and the confirmation of an attempt that the engine ended. Every call after the claim names the attempt, and the engine refuses it when the attempt does not hold the lease. One append carries several events and is one write. The **runner protocol** is the form of these calls between two processes, from 0.2. It carries a version, and the control plane refuses a runner whose version it does not speak. When its messages are decided, one of them carries a blob for an attempt: the raw transcript and a file that an agent attached.
- **A call that got no answer.** In 0.1 the runner calls the runner API in the process of the control plane. A call fails with `NoAnswerError` when the connection to the database was lost or could not be opened: the call was carried out or not, and the caller cannot tell. Every other error is an answer, and the caller does not repeat the call for it. [`src/store/database.ts`](../../packages/engine/src/store/database.ts) tells a lost connection from what the installed driver gives: an SQLSTATE of class `08` other than `08P01`, which the server also gives a statement that it answers, or `57P01`, `57P02` and `57P03`, a code of the system such as `ECONNREFUSED` or `ECONNRESET`, or one of the faults without a code that the driver makes when its connection ends or could not be opened in time. A wait for a free connection of the pool and a statement that timed out on an open connection are answers. A test checks that each of these texts is still in the installed driver. A caller repeats only after `NoAnswerError`, with the pause of [Default numbers](#default-numbers), and every call of the runner protocol is safe to repeat after it:
  - a heartbeat answers a steering message again until it is confirmed;
  - a batch is stored once by its key, and a tool call is carried out once by its id;
  - an end or a give-back that went through has ended the attempt, so its repeat is refused, and the runner goes on as for an attempt that the engine ended: its confirmation answers no for held and yes for keep;
  - a confirmation answers again as it did;
  - a repeated claim is a new claim. The attempt of the first one has no runner, runs out at its deadline and counts as a lost attempt.
  - **One service repeats.** The runner reaches the runner API through one service, `RunnerApi` in [`src/runner/api.ts`](../../packages/engine/src/runner/api.ts), and that service repeats every call but the claim. It is made over a form, which tries each call once. The runner and the tool servers hold no repeat of their own. **Why.** From 0.2 the runner is a process of its own, and only a second form of the service is new then. A test loses an answer without a database that breaks.
  - **Two forms in 0.1.** `inProcess` calls the functions of the runner API in the same process, with the database and the clock that it is made with. `losing`, for tests, wraps another form and loses the answer of a chosen call, before the call is carried out or after it, as a `NoAnswerError`. The tests in [`test/runner/api.test.ts`](../../packages/engine/test/runner/api.test.ts) lose answers with it, on a database and with the test clock.
- **CLI:** start the control plane, start a runner, start everything locally, set up a connector, validate and apply a definition, work with tasks (list, show, tail, comment, answer, approve, redirect, stop, cancel, move, verify, remove-payload), and store skills.
- **Engine tool server.** An in-process call needs no listener. In 0.1 a runner serving [engine tools](tasks-and-process.md#what-an-agent-can-do) over MCP has one HTTP listener on loopback at a port the system assigns. Each attempt registers its own call function under a fresh random 32-byte token. At `/mcp` the bearer token selects the function. Closing the attempt's handle removes its registration and leaves the others alone. The listener closes with the runner. Both forms offer the same tools and pass calls to the runner. The engine checks the arguments and limits. The server keeps no counters for them. **Why.** A limit on a run still counts what earlier attempts did. A handle knows only its own attempt.
  - **Registration.** The attempt acquires its registration and arranges its withdrawal in one scoped operation. If the scope has already closed, the token is withdrawn immediately. A new attempt of the same run gets a new token, even in the same runner place.
  - **Order and lifetime.** The runner carries out one call at a time for each attempt, in the order it accepts them, through both forms. Other attempts need not wait. An accepted call belongs to the attempt. If the connection closes, the runner still processes the reply. Before judging the turn, the runner waits for accepted engine calls, including queued ones. A turn cancellation or [redirect](runs-and-sandboxes.md#runs-runners-and-workspaces) suspends new calls during the transition. Closing the attempt interrupts outstanding work. A new request is a new call, even if the harness did not get the previous reply. Only a repeat by the runner API service keeps the call id.
  - **Admission.** The runner sets a positive whole number of outstanding HTTP requests per attempt with `ToolServer.httpWithLimit` or uses [the default](#default-numbers) with `ToolServer.http`. A request counts from the start of the body read until the response closes and any accepted calls finish. Abandoning an upload frees its place. At the limit the server answers 429 `busy` before reading another body. Discovery controls when the runner sends a prompt, not which calls a token permits.
  - **Catalogue.** Both forms use one list of tool names, descriptions and input schemas. The `run.tools` event covers the engine tools with the same digests as other tools. The `result` argument of `submit_result` takes any JSON value. The prompt gives the stage schema and the engine judges the value so a refusal reaches the thread.
  - **Streamable HTTP.** Each `POST /mcp` authenticates on its own. The [HTTP tool server](../../packages/engine/src/runner/http-tools.ts) creates an MCP server for the request. It keeps no MCP session and sends no requests of its own. The [wait for discovery](plug-ins.md#plug-in-interfaces) ends when Node finishes writing the successful `tools/list` response. **Why.** The SDK can open a stream before it has answered the request.
  - **HTTP errors.** The server counts the bytes as it reads the body, before parsing it (see [Default numbers](#default-numbers)). This bounds even a verbose encoding of an otherwise valid call. A missing or unknown token gets 401, an unsupported method 405 and a body above the limit 413. A malformed protocol message or an unsupported method of MCP gets a protocol error.
  - **Tool replies.** MCP carries the whole `ToolReply` as JSON text, with `isError: true` for a refusal, including an unknown tool or invalid arguments. A call that reaches an ended attempt and is refused gets the tool error `lease_lost`. An unexpected failure gives the caller a generic internal error. Only the runner gets the details.
- **User tools over MCP (from 0.2).** An assistant can use the CLI from 0.1. In 0.2 a local assistant can also start `nigel mcp` over standard input and output. Remote assistants use Streamable HTTP. Both forms use the same operations, checks and thread as the HTTP API, with [a token that cannot decide](people-and-boards.md#people-watching-and-steering). Neither needs a runner or claims a run. The server shares the MCP library and protocol conventions with the runner, but has its own tools and credentials. A token for the [engine tools](tasks-and-process.md#what-an-agent-can-do) of an attempt grants no access to user tools.
- **Replies say what happened.** The reply to a comment says whether a running agent gets it or whether the next run reads it. The thread records when the agent got it.
- **Reading a thread.** A client reads from a cursor, in pages of a fixed maximum size, and follows the live stream from the last cursor it got. A cursor is a string that the client does not interpret, and positions are not gapless (see [The event contract](tasks-and-process.md#the-event-contract)). A client skips an event type or a version that it does not know and still moves on, and it shows an actor of a kind that it does not know as unknown. An older client therefore works with a newer server.
- **The live stream** is server-sent events over HTTP, one stream for each thread. The server keeps no queue for a reader. It reads the next page from the database when the reader has taken the last one. A reader that takes nothing for a set time is cut off and reads on from its cursor. The server ends the stream when the task has ended, and a web page closes its stream while it is hidden. **Why.** A queue for each reader has no bound when a reader stalls.
- **The command line shows text safely.** On a terminal it shows every control character of an event text as a mark, except a line break and a tab, and it starts each event on a line of its own with its type. `--raw` prints the stored text. **Why.** A person approves at this terminal, and the output of a run could otherwise move the cursor and write over what the person reads. The colours and the progress lines of a command show as marks.
- **A decision returns the head.** The reply to a decision holds the head of the thread, and the command line prints it (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).
- **Every command can print JSON.** With `--json` a command prints one JSON document and nothing else, so a script can read it.
- **Errors have one form.** An error of the API holds a code that stays the same, a text for a person and the field that it is about.
- **Health** (from 0.2). The control plane and the relay each serve a route that says that the process lives, and one that says that it can work: the database answers, and each worker made its last round in time. The control plane also serves a few numbers for the operator: the queued runs, the lost leases, the age of the oldest row that no worker has claimed, and the depth of the outbox. A log line never holds the content of an event or the value of a secret.
- **A description and a limit** (from 0.2). The API publishes a description of its routes, and it limits the requests of one token in a period.
- **Writes are safe to repeat (from 0.3).** Every write carries a command id. The engine stores the reply under that id in the same transaction as the change, and a repeated command gets the stored reply. A connector derives the id from the outside event, so a webhook or a click that arrives twice changes nothing.
  - The reply is kept under the sender, a user or a connector instance, and the id, together with a digest of the command. The same id with another digest is refused as a conflict and changes nothing.
  - A connector derives the id of a click from the person as well as from the button, so the click of a second person is a command of its own.
  - A stored reply is kept for a set time (see [Default numbers](#default-numbers)).

## Layout

nigel is a pnpm workspace. The engine is its one package for now, `@nigel/engine` in `packages/engine/`. Further packages, such as the plug-in kits and the console, are added beside it. A new package lies under `packages/`, because the guards of the installs read the manifests at the root and under `packages/*` only, and they keep `packages` in `pnpm-workspace.yaml` at `packages/*`.

Node.js 24.12 or later is the only runtime. It runs the TypeScript source directly, without a build step. **Why 24.12.** From this version Node.js marks its stripping of types as stable. By default Node.js runs a TypeScript file only when it holds erasable syntax alone, which is why [AGENTS.md](../../AGENTS.md#code) allows no other.

The root of the workspace:

```
package.json          the pinned package manager, the floor of Node.js, and the script `check`
pnpm-workspace.yaml   the packages of the workspace and the rules for installs
pnpm-lock.yaml        the lock file
turbo.json            the tasks typecheck, lint and test
biome.json            lint and format
.github/workflows/    the workflow `check`
.nigel/               nigel's own definition
scripts/              commands that the action stages of nigel's own definition run
packages/engine/      the engine
```

The engine, in `packages/engine/`:

```
package.json        the dependencies of the engine
schemas/v1/         published JSON Schemas for the definition files
schemas/events/     published JSON Schemas for the payload of each event type, one for each version, and the test vectors of the hashes
src/definition/     reading, parsing and checking a definition; expressions
src/store/          database connection, migrations, definition snapshots, tasks and threads
src/engine/         creating tasks, the process engine, gates, questions, the text for a fresh session
src/runs/           the runner API and leases
src/harness/        the harness adapter interface, the fake, the ACP adapter
src/sandbox/        the sandbox provider interface, the fake, the local provider
src/runner/         claims and heartbeats, agent and action attempts, the tool server and the one step
src/api/            the HTTP API and its client
src/cli/            the command line
src/local/          the one-command local start
test/               tests, fixtures and guards
```

The core is `src/definition`, `src/store`, `src/engine` and `src/runs`. It knows nothing about repositories, pull requests or code.

## Libraries

A tool or dependency is chosen as [AGENTS.md](../../AGENTS.md#dependencies) says. Each "Why" below says only what was checked against the tool's own documentation on 2026-12-06.

| For | Tool or library | Why |
| --- | --- | --- |
| Package manager | pnpm, line 11, at the version that `packageManager` pins | It runs no install script of a dependency that `allowBuilds` does not allow. It can refuse a release that is younger than a set age, a release whose trust evidence is weaker than that of an earlier one, and a dependency deep in the tree that comes from a git repository or a tarball address (see Installs below). |
| Tasks | Turborepo (`turbo`) | It keeps the logs and the outputs of a task and restores them when the inputs of the task have not changed, so an unchanged part is not checked again. It is made for workspaces of several packages. Its cache stays on the machine, and its telemetry is off: Turborepo has no setting for that in the repository, so `pnpm check` sets `TURBO_TELEMETRY_DISABLED=1`. |
| Runtime | Node.js 24.12 or later | It runs TypeScript source without a build step (see [Layout](#layout)). |
| Type check | TypeScript 7 (`typescript`), run through `@effect/tsgo` | `effect-tsgo tsc` runs a build of the installed TypeScript with the diagnostics of Effect added, and it leaves `node_modules` unchanged. Among them are an effect that is neither yielded nor assigned, an API that Effect 4 removed or renamed, and an API that is marked unstable. Options decide whether they fail the check, and here they do. The one exception is `@effect/vitest`, which is marked unstable and is allowed in `test/`. |
| Programming model | Effect 4 (`effect`), its stable core in 0.1 | See [Effect is the programming model](../adr/0001-effect-as-the-programming-model.md). Effect 4 is a release with long-term support, at least three years of bug and security fixes. An API marked `@stability stable` changes in a breaking way only in a major release, and one marked `@stability unstable` may do so in a minor release. |
| nigel's own schemas | The `Schema` module of `effect` | It ships inside `effect`, is marked stable, and defines, validates and transforms structured data with typed encoding and decoding. No second schema library is a direct dependency. |
| Reading YAML | `yaml` | It collects every error and warning of a text, each with a code that stays the same and with its line and column, and it gives the position of every key, so a problem points at its place. A key that comes twice is an error by default, and an alias is found with its position. It is written in TypeScript and has no dependency and no install script. The options with data are in #2. |
| Lint and format | Biome (`@biomejs/biome`) | One tool lints and formats TypeScript, JSON and YAML, applies its safe fixes with `--write`, and reports its diagnostics in context. Its formatter for Markdown is off. |
| Tests | Vitest (`vitest`) | A global setup runs once before the test files, and its teardown after all of them. It hands values to the tests with `provide` and `inject`. |
| Tests that run an effect | `@effect/vitest` | `it.effect` runs a test with the test services of Effect, such as `TestClock`, and with a scope that is closed when the test finishes. `layer` and `it.layer` share a layer between the tests of a file or a block and close its scope after them. |
| Database driver | `pg` | A client for PostgreSQL in plain JavaScript, with pooling, parameterized queries, transactions and `LISTEN`/`NOTIFY`. It lies behind a database service that nigel owns, and no other code sees a type of it, so it can be replaced. |
| Test server, later the database of `nigel up` | `embedded-postgres` with PostgreSQL 18 | A Node.js package that starts a real PostgreSQL server from binaries that its packages for each platform hold, so a test needs no container runtime and no database installed on the machine. Its version names the version of PostgreSQL. 18.7 is the current minor release of 18, which the PostgreSQL project supports until November 2030. Its install script is denied: the option `autoRehydrateSymlinks` makes the links that the script would make. |
| Types for development | `@types/node` on line 24, `@types/pg` | `pg` ships no types of its own. Line 24 of `@types/node` is the line of the oldest Node.js that nigel runs on. |
| CEL expressions | `@marcbachmann/cel-js`, exactly 8.0.0, with `enableOptionalTypes: true` for parsing, checking and evaluation | Checked on 2026-12-07 against its documentation and by trial. It has no dependency and no install script. It parses with a limit on the depth: a limit of 33 takes 32 pairs of parentheses and refuses 33. It takes a function of nigel's own, and an operator registered for `int == string` holds for the other order and for `!=`. Its checker of names and types names the unknown key and the two types. It reads every JavaScript number as a number with a fraction and answers `false` for unlike types that it meets at run time, so [`src/definition/expression.ts`](../../packages/engine/src/definition/expression.ts), the one module that imports it (a guard test fails when another file does), hands it whole numbers as integers. The library takes no operator of nigel's own in place of its `==` for a list or a map, so before an evaluation that module writes each `==`, `!=` and `in` as a call of its own comparison, which fails for unlike types, also inside a list or a map. It writes `a.?key` as `nigel_receiver(a, ".?key").?key` and `a[?0]` as `nigel_receiver(a, "[?0]")[?0]` because the library treats a wrong kind of value as a missing one. The call checks the kind and leaves the lookup to the library. The types of an expression are checked on the text as written, in a second environment without those calls. It limits no list that a macro walks through, and it has no deadline: that module walks the lists that an expression reads first, and it runs an evaluation as a script of `node:vm` with a timeout. Its releases carry no proof of origin, so nothing but the registry vouches for its builds, and the lock file fixes what an install takes. The options with data are in #3. |
| JSON Schema | `ajv`, `^` range from 8.20.0, its class for the dialect 2020-12 | Checked on 2026-12-07 against its documentation, its source and by trial. It has four dependencies and no install script. It takes another pattern engine through its setting `code.regExp`, a function that compiles a pattern and carries a name in `code`, which must not be `new RegExp`. It tells compiled patterns apart by their text form: with a pattern object that had no text form of its own, it ran every pattern of a schema as the first one. It stops a check at the first error unless it is asked for all of them, and it does not check a format when its setting says so; without that setting it refuses a schema that names a format. In strict mode it refuses a keyword that the dialect does not know, and also `$anchor` of the core vocabulary, whose references it resolves; nigel declares `$anchor` to it as a keyword. [`src/definition/declared-schema.ts`](../../packages/engine/src/definition/declared-schema.ts) is the one module that imports it, and a guard test fails when another file does: it compiles a declared schema on one instance, removes what each compile added, and checks a value with one function. An instance keeps the code of every schema and pattern that it compiled for its whole life, so after 1,000 compiles a new instance takes its place. Its releases carry no proof of origin, so nothing but the registry vouches for its builds, and the lock file fixes what an install takes. The options with data are in #3. |
| Patterns | `re2js`, exactly 2.10.0 | Checked on 2026-12-07 against its documentation and by trial. It is a port of RE2 to plain JavaScript, with no dependency and no install script, and its releases carry a proof of origin. It runs a pattern in a time that grows only with the length of the text: `^(a|aa)+$` on a text of 1,000 characters that does not fit ends in a few milliseconds. It refuses a back-reference, a look-ahead, a look-behind and a repeat count above 1,000, each with a message that names the part. [`src/definition/pattern.ts`](../../packages/engine/src/definition/pattern.ts) is the one module that imports it, and a guard test fails when another file does. A pattern that it does not take is a `PatternError` with its message, and a compiled pattern gives its source as its text form. The options with data are in #3. |
| HTTP server | `hono` 4 and `@hono/node-server` 2, both with `^` ranges | The runner and the control plane each serve a separate Fetch application on Node. Hono types stay at the HTTP boundary. The options with data are in #13. |
| MCP | `@modelcontextprotocol/server` 2 and, for tests, `@modelcontextprotocol/client` 2, both with `^` ranges | The SDK speaks Streamable HTTP and standard input and output. The engine keeps its own argument checks. The options with data are in #13. |

A library that a later issue uses first is chosen when that issue starts, from options with current data:

| For | Chosen by | Version |
| --- | --- | --- |
| ACP client | #14, which also chooses the version of the protocol | exact |
| Claude Code over ACP, an optional dependency | #14 | exact |
| Command line | #16 | `^` range |

nigel installs and runs without the Claude Code adapter. No library that calls a model is a dependency.

- **Patterns.** The pattern engine runs a pattern in a time that grows only with the length of the text, in the way of RE2. The schema library takes it as its pattern engine through a setting, so a pattern of a declared schema that the engine does not take fails the compile of the schema with the message of the engine. A CEL library can run its own `text.matches(pattern)` on the engine of the runtime. So nigel registers a function `matches(text, pattern)` of its own, which runs on the pattern engine, and `nigel validate` refuses the form of the library. No library is patched. The engine never asks the schema library for all errors of a check, because a length limit would then not stop a pattern.
- **Versions.** A dependency is written as a `^` range. The lock file fixes what an install takes, so a range moves nothing until a person updates the lock file. A few packages keep an exact version, so that their version changes only by an edit that names it:
  - `embedded-postgres`, because its version names the version of PostgreSQL that the tests run on.
  - `@effect/tsgo`, because each of its releases ships builds for the versions of TypeScript that it names, so it moves together with `typescript`.
  - `@effect/vitest`, because Effect releases it together with `effect` under one version number, and its modules are marked `@stability unstable`, so a minor release can break them.
  - The CEL library, the pattern engine, and later the ACP library and each wrapper, because a stored thread or a stored snapshot depends on their behaviour.
- **Installs.** nigel holds the credentials of its deployment. What gets installed, and when, counts for that.
  - An install takes exactly what the committed lock file names. Continuous integration installs with the frozen lock file, and a change of a dependency carries its change of the lock file in the same commit.
  - A new version of a dependency, also deep in the tree, is taken only after it has been public for a set number of days (see [Default numbers](#default-numbers)). `minimumReleaseAge` in `pnpm-workspace.yaml` holds the same number. An exception names one package at one exact version, and a person approves it. pnpm also takes an exception for a whole package; nigel does not. **Why.** A dependency that was published an hour ago has been read by nobody.
  - No install script of a dependency runs. Each package that has one is denied by name in `allowBuilds`. **Why.** pnpm fails an install that reaches a script on which nobody ruled, so a new script is seen.
  - pnpm refuses a release whose trust evidence is weaker than that of an earlier release (`trustPolicy: no-downgrade`), and a dependency deep in the tree from a git repository or a tarball address (`blockExoticSubdeps`).
  - The actions of the workflow are pinned to full commit hashes and are taken after the same number of days, by hand. Versions move by hand, without an update bot. The check has no audit step; a person runs the audit when a version moves.
  - A release bundles its dependencies.
  - Guard tests under `test/guards` read `pnpm-workspace.yaml`, every `package.json` of the workspace and every workflow file as text. They fail, with the rule and the file, when a change weakens these rules or writes a version in another form than Versions above gives. They also fail on what changes an install from outside these rules: a setting of `pnpm-workspace.yaml` that they do not know, such as `overrides`, until a person adds it to the guard; a `packageManager` in the root `package.json` that is not one exact version of pnpm 11, or that is older than the version that these rules were checked with; `devEngines.packageManager`; an input of `pnpm/action-setup` that names a version of pnpm or another manifest; a registry in `.npmrc`; and a hook file of pnpm (`.pnpmfile.cjs`, `.pnpmfile.mjs`). **Why.** pnpm switches to the version that `packageManager` names, and it takes `devEngines.packageManager` before that. From `.npmrc` it reads the address of a registry, next to credentials and certificates. It loads a hook file when one is there. It reads no setting from the `pnpm` field of `package.json`.

## How the code uses Effect

nigel's code is written with Effect ([why](../adr/0001-effect-as-the-programming-model.md)). The rules for imports, and where the guidance for the installed version lies, are in [AGENTS.md](../../AGENTS.md#effect). This section says how nigel writes a service, an error, a transaction, time, a way in, a test and a plug-in, so that every task does it in the same way. Each point names the code that does it so. The paths are relative to `packages/engine/`. **Why here.** This document holds the choices of 0.1 and the table that chooses Effect, and a document of its own would hold this one section.

- **A service** is a class that extends `Context.Service<Name, Shape>()`, with an identifier of the form `@nigel/engine/<folder>/<Name>`. Its shape names only nigel's own types and those of Effect, never a type of a library that it wraps. A static function makes the service: it takes what the service holds with `Effect.acquireRelease`, so that it is released when the scope that took the service closes, and it returns `Name.of({ ... })`. A static `layer` wraps that function with `Layer.effect`. Code that needs the service takes it with `yield* Name`, and the code that starts it provides it with `Effect.provide(Name.layer(...))`. Another type names the shape as `Name['Service']`. A reused function with a generator body is written with `Effect.fnUntraced`, and code inside a function with `Effect.gen`. The `Database` service in [`src/store/database.ts`](../../packages/engine/src/store/database.ts) does all of this, and the test "the database service is provided by its layer" in [`test/store/database.test.ts`](../../packages/engine/test/store/database.test.ts) provides it through its layer. **Why the function next to the layer.** A layer gives one service, and the helper for tests takes two connections to one database in one scope.
- **An error** is a class that extends `Schema.TaggedError<Name>()('Name', fields)`. Its tag is the name of the class. Its fields are `message`, `cause` as `Schema.Defect()` with what was thrown, and, for an error of an outside system, `code` as that system gives it. Code tells one error from another by the tag and the code, never by the text of `message`. The code stays the same when the text changes: PostgreSQL fixes the SQLSTATE `42501` for a missing privilege, while the message differs with the version and the language of the server. The error is made where a promise becomes an effect, in the `catch` of `Effect.tryPromise`. `DatabaseError` in [`src/store/database.ts`](../../packages/engine/src/store/database.ts) is such an error, and the test "refuses to let the role of the control plane create a table" reads its tag and its code. It also names the constraint that a statement broke, so that code tells a name that is taken from another row that is there twice. A lost connection to the database is `NoAnswerError` and not `DatabaseError` (see [API and CLI](#api-and-cli)). Its one exception to the rule of the code: a few faults of the driver that lose a connection carry no code, and `src/store/database.ts` tells them by their text, which a test finds in the installed driver. **Why.** The driver gives them nothing else, and a runner that took them for an answer would drop a call that may not have happened. An error of the API has a code of its own (see [API and CLI](#api-and-cli)).
  - **An error has no brand.** The type check asks for a brand on a schema class, and `brandedSchemaClasses` in [`tsconfig.json`](../../packages/engine/tsconfig.json) leaves out `TaggedError` and keeps the other kinds. **Why.** The tag already keeps two errors apart in a type: an error with another tag is refused where `DatabaseError` is expected. A brand would add a type argument to every error and change nothing at run time, where an error is told apart by its tag.
- **A transaction** is `database.transaction((tx) => Effect.gen(function* () { ... }))`. The body runs its statements on `tx`, which is the connection of the transaction, and not on `database`. The transaction commits when the body succeeds, and it rolls back when the body fails or is interrupted. The error of the body comes out unchanged, next to `DatabaseError` and `NoAnswerError`. The body does no input or output outside the database (see [AGENTS.md](../../AGENTS.md#code)). `transaction` in [`src/store/database.ts`](../../packages/engine/src/store/database.ts) does this, and the three tests "a transaction ..." in [`test/store/database.test.ts`](../../packages/engine/test/store/database.test.ts) show the commit, the rollback after a failure and the rollback after an interrupt.
- **Time** for a decision comes from the database. The service `TransactionClock` in [`src/store/transaction-clock.ts`](../../packages/engine/src/store/transaction-clock.ts) gives it: `clock.time(tx)` takes the connection of a transaction and gives a point in time, a `DateTime.Utc`. Code calls it inside the transaction that uses the time, after the lock is taken. The one exception is the check of the leases: it reads the time when it starts and keeps it as the time of its last check in a transaction of its own after its changes. **Why.** That time decides whether the next check is late, and a crash during a check must leave it late, not on time. In production its `layer` runs `select clock_timestamp()` on that connection, which gives the time of the call and not the time at which the transaction began (see The time in [States and events](#states-and-events)). The test "the time in production is the time of the call, and not the begin of the transaction" in [`test/store/transaction-clock.test.ts`](../../packages/engine/test/store/transaction-clock.test.ts) sleeps inside a transaction and sees it. **Why a service of its own.** The `Clock` service of Effect answers without a statement, and it cannot ask the database on the connection of a transaction. In a test, `testTransactionClock` in [`test/helpers/clock.ts`](../../packages/engine/test/helpers/clock.ts) gives the service from the `Clock` of Effect instead. `it.effect` provides the `TestClock`, which starts at 0 and moves only when a test calls `TestClock.adjust`, so the time moves only when the test moves it and by exactly that much, and a sleep ends without real time passing. The test "the time in a test moves only when the test moves it" does so, and so does "moves the test clock and sees time pass" in [`test/effect.test.ts`](../../packages/engine/test/effect.test.ts). `Effect.sleep` waits. The guard test [`test/guards/one-clock.test.ts`](../../packages/engine/test/guards/one-clock.test.ts) reads `src/store`, `src/engine` and `src/runs`: only the file of the service names `clock_timestamp`, and no file there calls `now()`, reads another clock of the database such as `current_timestamp`, reads the `Clock` of Effect or reads `Date` without arguments (see [AGENTS.md](../../AGENTS.md#code)).
- **A way in** is an exported function of `src/store`, `src/engine` or `src/runs` that a caller outside the core reaches: a file of `src` outside the core imports it, or no file of `src` imports it, so that only a caller which is not built yet can call it. It declares its input with the function of its kind of caller: `ownerInput` in [`src/engine/input.ts`](../../packages/engine/src/engine/input.ts) for a change or a read of an owner, `runnerInput` in [`src/runs/input.ts`](../../packages/engine/src/runs/input.ts) for a call of a runner, and `storeInput` in [`src/store/input.ts`](../../packages/engine/src/store/input.ts) for a read or a change of the store. The function takes the schema of the input and the body. The schema is a `Schema.Struct` whose texts have the types of `src/store/input.ts` (see Text that cannot be stored in [States and events](#states-and-events)). The way in then takes the input as its caller writes it, with plain strings, decodes it before the body runs, and hands the body what was decoded. A function that takes its texts one by one keeps its arguments: a second function names the texts among them, and the body gets what was decoded and then the arguments. An argument that is a text has a type there that the body cannot use, so the body takes each text from the decoded input. Such a function may answer every fault itself, and the kind then answers none, as `foldTask` in [`src/engine/fold.ts`](../../packages/engine/src/engine/fold.ts) does: a text that names no task folds to what no event gives. `runAction` in [`src/engine/background.ts`](../../packages/engine/src/engine/background.ts) answers for itself as well: a key of an action with a zero character names no row, so it gives false and runs nothing, as for a row that is gone, and a task with one is not there. **Why.** The worker calls it with a row that it read, and no owner calls it, so its key is no input that an owner could fix. The answer of such a way in gets the fault and the arguments as the caller gave them, so `readContent` in [`src/store/content.ts`](../../packages/engine/src/store/content.ts) names the digest that it was asked for, and `deletedTranscripts` in [`src/store/transcripts.ts`](../../packages/engine/src/store/transcripts.ts) answers the other attempts of its list without the one whose run names nothing. The kind answers a `Text` with a zero character by the name of its member, in its own tagged error, and a `Name` with one with `NotFoundError`. The store answers a `Text` under the name `cursor` with `CursorError`, as it answers any cursor that the thread of the task did not give. A member whose name the kind has no answer for fails the type check, and so does a text under a name that the kind lists as refused nowhere, such as `writer`, unless the way in answers every fault itself. A kind may also name members that its way in judges itself as they are given, and it answers nothing for them. `runnerInput` names the two of a tool call: the name of the tool, which is compared with the names of the tools and never stored, and the arguments, which the tool decodes. Both hold a plain value, and both are answered behind the fence of the attempt, as before the decode: a name that no tool has gets the reply `unknown_tool`, also when it holds a zero character. **Why not decoded with the call.** The fence answers a call of an attempt that ended before any tool reads its arguments, and the result of `submit_result` is judged under the lock of its task, where a refused result appends `result.rejected` with its path. The type check reads the members of an input and nothing below them, and it cannot tell a `Text` from a `Name`, which are both plain strings to it. So the declaration reads the schema as well: a `Text`, a `StoredJson` or a `TextMap` at or below a member that the kind does not refuse makes the declaration throw, and the module of that way in does not load. A way in that answers every fault itself may hold any text. A member that is no text keeps its check in the body. A text that no statement takes is no member either, such as the hash of a kept head, which the check of a thread compares with the hash of its event. A way in that takes its input whole may name a bound with its schema: checks that take the input as its caller wrote it, read no state and run before the decode, above all a limit on the work of the decode. `appendEvents` in [`src/runs/append.ts`](../../packages/engine/src/runs/append.ts) checks there the key of a batch, its number of events and the size of each. **Why a bound runs first.** The decode reads the whole value, and a check of a list in a schema runs only after each item is decoded. An engine tool declares its arguments with `toolArguments` in [`src/engine/tool-arguments.ts`](../../packages/engine/src/engine/tool-arguments.ts), which takes the schema, the sentence that says what the tool takes, and the body. Its arguments come from a model, so a member that is missing, unknown or of another type gets the reply with that sentence, and an argument with a zero character gets the reply that names the argument. Arguments with both faults get the sentence. A name of a map among the arguments is written there with U+FFFD in the place of a zero character, so that the reply can be shown and kept. The tests of each function try each of its answers against a small input: [`test/store/input.test.ts`](../../packages/engine/test/store/input.test.ts), [`test/engine/input.test.ts`](../../packages/engine/test/engine/input.test.ts) and [`test/runs/input.test.ts`](../../packages/engine/test/runs/input.test.ts). Two guard tests hold the rule. [`test/guards/ways-in.test.ts`](../../packages/engine/test/guards/ways-in.test.ts) loads the code, finds every way in, and fails for one that neither declares its input nor is listed with the reason that it takes no text of a caller that reaches the database. It also fails for a file of `src` that imports a whole module of the three folders, because it could not tell which names such an import takes. [`test/guards/typed-inputs.test.ts`](../../packages/engine/test/guards/typed-inputs.test.ts) fails for a declared input that holds a plain `Schema.String`, a plain `Schema.Unknown`, a plain map, or a kind of schema that the guard cannot read, such as a class or a schema that changes what it decodes. A place that its way in judges itself is listed there with the reason: the result file that a runner hands in to `endAttempt` for an action, which is checked under the lock of its task and appends `result.rejected` when it does not fit, and the reason of a failed attempt, which is one of a list, and the name and the arguments of a tool call to `callTool`. A type is known by an annotation of its check, so a `Text` with a description or a further check is still a `Text`. **Why the way in decodes itself.** The engine then holds for every caller, and a caller hands in plain data. **Why a fault of the shape is a defect.** The type of the input rules it out for a caller in TypeScript, so only a fault of the code that calls can make one.
- **A test** of an effect imports `describe`, `it`, `assert` and `layer` from `@effect/vitest`. `it.effect` runs the effect with the test services of Effect and with a scope that closes when the test ends. A test without a database is an `it.effect` alone, as in [`test/effect.test.ts`](../../packages/engine/test/effect.test.ts). A test with a database takes one with `yield* testDatabase` from [`test/helpers/database.ts`](../../packages/engine/test/helpers/database.ts): a fresh database on which the migrations have run, with a connection for each role, `owner` and `app`, as the database service, dropped when the test ends. `layer(TestDatabase.layer)((it) => { ... })` gives one database to the tests of a block and drops it after them, and such tests say that they share it. A test of an error takes the error with `Effect.flip` and asserts on its tag and its fields. [`test/store/database.test.ts`](../../packages/engine/test/store/database.test.ts) does each of these. `@effect/vitest` is marked unstable, and [`tsconfig.json`](../../packages/engine/tsconfig.json) allows it in `test/` only. The test server and its variables are in [Testing](#testing).
- **A plug-in** lives in this repository, and its interface (`src/harness/types.ts`, `src/sandbox/types.ts`) is written with Effect, as all other code is ([why](../adr/0003-plug-ins-live-in-the-repository.md)). A function of a plug-in gives an effect, what a session or a process sends is a stream, and an error is a tagged error. No type of an outside protocol, such as ACP, and of no library but Effect appears in an interface. An adapter and a sandbox provider are values and no services, because several of them stand side by side. Two services of the engine hold them by their names, and the runner takes a plug-in from there. [Plug-in interfaces](plug-ins.md#plug-in-interfaces) gives the members of each.
  - **A scope owns what runs on.** A session and a sandbox are made in a scope, and the end of that scope is the one way to end them: an interface has no method that closes or destroys. **Why.** An adapter holds a message until its session is idle, waits after a cancel and keeps a permission request open. Such work runs on after the call that started it. A scope owns that work and ends it, and the type check reports an effect that nothing runs. With a method next to the scope there would be two ways to end, and code that uses one forgets the other.
  - **The runner and its claim ask the same services.** [`HarnessAdapters` and `SandboxProviders`](../../packages/engine/src/runner/plugins.ts) each take a list and refuse a repeated name. A claim gets the versions of each adapter that names any and the names of all providers. A lookup of a missing name fails with a tagged error.
  - **The end has two parts.** The service waits up to the [limit](#default-numbers) for the plug-in to close its scope. It then stops the remaining processes together, even if the close failed: only those of the session for an adapter, all those of the sandbox for a provider. It waits up to the same limit for the group. A separate scope of `spawn` can stop a process sooner, with the same limit. After the end, `cleanedUp` is false if any wait timed out. A close that outlasts the wait can still finish. **Why.** Effect runs a finalizer to its end. In a trial on 2026-12-11 a scope with a finalizer that never ended still held the caller after a second despite a 300 ms limit on the close. Running the close separately and limiting the wait for it let the caller end the process at the limit. The stop itself can stall while it waits for a process to exit.
  - **A method needs a scope from its caller and nothing else.** What a plug-in needs besides, such as the root folder of the `local` provider, it gets when it is made. **Why.** The runner then calls every plug-in alike and does not have to know what one is built on.
  - **One copy of Effect.** Every plug-in lives in the workspace, so one lock file gives all of them the copy of `effect` that the engine runs on. **Why.** Two copies share no fiber, no service and no schema.
  - In 0.1 a process is started with `node:child_process` behind a module of nigel's own, because the process module of Effect is marked unstable.
  - **A fake follows the clock of a test.** It is made inside an effect and waits with `Effect.sleep`, so a turn that waits one minute takes no real time under the `TestClock`. A trial on 2026-12-09 showed that a wait with `setTimeout` takes real time there.
- **The runner.** [`startRunner`](../../packages/engine/src/runner/runner.ts) takes its id, its base environment and the number of its places in a scope. Its services are `RunnerApi`, `HarnessAdapters`, `SandboxProviders`, `Secrets`, [`Transcripts`](../../packages/engine/src/runner/transcripts.ts) and [`ToolServer`](../../packages/engine/src/runner/tools.ts). One fiber claims while a place is free or an idle session can give way. Another sends one heartbeat for all the attempts, counting active time after setup and start finish. Each attempt has its own scope. An agent starts a session. Its transcript reader lives in the attempt scope, outside the scope that closes the session and sandbox (see [The order of an end](runs-and-sandboxes.md#runs-runners-and-workspaces)). An action runs a [command](../../packages/engine/src/runner/command.ts) in a scope of its own, without an adapter or a tool server. The session or command ends before the sandbox. Closing the runner's scope interrupts the work and makes no report, as a crash would. A [test](../../packages/engine/test/runner/runner.test.ts) waits on the state of its task and never on the runner.
  - **Giving way.** A session that is taking an answer cannot give way until the send returns. The runner renews the new lease while the old sandbox closes. Only the replacement waits for the pause report. The two attempts share one place, so other places can take work meanwhile. When a result wins, the old sandbox frees its place as soon as it closes. The runner keeps the attempt in the heartbeat until the success report returns, without blocking later claims.
  - **The first path.** The runner watches for sandbox loss from creation through setup, start and the turn or action command. An action reports [its result](tasks-and-process.md#the-process) at the end of the attempt and carries out no steering message. For an agent the runner waits for answers and reminds the agent once after a turn without a result or a question. Of the steering messages it carries out only `answers` until #11. It sends the prompt of the spec and reports success if `submit_result` answered it kept a result, even when a fault followed. Otherwise it maps typed faults by [the table of reasons](runs-and-sandboxes.md#runs-runners-and-workspaces). The plug-in services tell the runner about abandoned cleanup even when startup gave no handle. The runner appends the cleanup notices after the scope closes and before the report. A fault gets one notice at most: the first piece of the text after the one step.
  - The runner returns one effect, `stop`, for [an orderly shutdown](runs-and-sandboxes.md#runs-runners-and-workspaces). A replacement still waiting for its place gives back its lease at once. The stop waits for both reports, even if the old run already freed the place. Until #11 a running action command keeps its own timeout.
  - **Names of an attempt.** The sandbox id is `<run>-<attempt>`. A send, a batch and a tool call use `<run>:<attempt>:<kind>:<number>`, with `message`, `batch` and `call` counted separately from 1.
  - **Tool discovery.** The in-process handle gives the harness the [catalogue](../../packages/engine/src/runner/catalogue.ts) of the seven [engine tools](tasks-and-process.md#what-an-agent-can-do) in table order. It opens no listener and the runner waits for no connection. `run.tools` records the tools in order under `nigel`. The digest covers the canonical object with `name`, `description` and `inputSchema`. The schema of `get_task` advertises `{}` for the first page and `{"files":{"after":"<cursor>"}}` for continuation. The engine currently serves only the first form. The schema of `ask` sets no count limit per call, and `submit_result` requires `result` but accepts any JSON value there. **Why.** The engine counts open questions across calls and checks the result against the schema of the stage.
  - **When the engine ends the attempt**, a heartbeat that answers not alive or a refused write ends its scope without asking the session to interrupt. The runner then [confirms the end](runs-and-sandboxes.md#runs-runners-and-workspaces) before it frees the place. A cancelled run keeps no result on its row, just as its `run.ended` holds none. An earlier `result.submitted` stays in the thread.
  - **Why the stop is no part of the end of the scope.** Effect runs a clean-up to its end. A stop that reports to a database that is gone would hang the shutdown.

## Starting a harness in 0.1

The rule is in [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach). These are the choices for 0.1:

- The runner starts with the `PATH`, `LANG` and `TERM` it was given. It adds the variables of the spec, then the secrets of the process under their names, then `HOME` and `TMPDIR` from the sandbox. A later value replaces an earlier one.
- The runner reads each distinct secret once per attempt, before creating the sandbox. It masks all those values throughout the attempt. If several are missing, the notice names the first in lookup order: environment, agent, then `auth`.
- The runner runs each `setup` command, then each `start` command, with `/bin/sh -c` in the workspace and no input. It reads both streams while the command runs. At exit or timeout it closes the command's scope before waiting for the streams to end. **Why.** A process that the command left running can keep a pipe open.
- In 0.1 the environment of nigel's own definition sets the author and the committer of a commit with `env`, to the account of the agents.
- `HOME` is new for each attempt, so a package manager finds no cache of the machine there. `PATH` holds the folders of the system and those that the environment adds. With the `local` provider an environment points its package manager at a cache with `env`, and such a shared folder links its runs. In a container, until 0.4, an environment names an image that holds its dependencies.
- The model credential is a token that the person creates for nigel and stores as the secret that `auth` names. For Claude Code it is an API key, which the harness reads as `ANTHROPIC_API_KEY`, or a long-lived token of a plan, which it reads as `CLAUDE_CODE_OAUTH_TOKEN`. The runner passes it to the harness under that name and to no other process.
- `nigel task show` prints the tokens and the active time that a task has used.
- The relay and the proxy come with 0.2.

## The database in 0.1

- `nigel up` starts an embedded Postgres in the data folder. On the first start it creates a random password for each role of the database and keeps the passwords in the data folder, in a file that only the user can read. The server listens on the loopback address only. **Why.** The library starts its server with a password that everyone knows. Any user of the machine could then change a definition, and a definition names commands.
- While the database is created, `nigel up` lets no other user read a new file, and it sets a login method that never sends a password in clear text. **Why.** The library writes the password of the first role to a file in the temporary folder of the system while it creates the database.
- **A migration is a file that is applied once.** The files lie in [`src/store/migrations/`](../../packages/engine/src/store/migrations/), named `<number>_<what>.sql`. `migrate` in [`src/store/migrate.ts`](../../packages/engine/src/store/migrate.ts) applies each file that was not applied before, in the order of the names, each in a transaction of its own, with the owner role. The first file creates the table of applied migrations, `migrations`, which holds the name and the SHA-256 of each file. Before it applies anything, `migrate` compares each applied file with its SHA-256, and an applied file that has changed fails with `MigrationChangedError`, which names the file, so nothing further is applied. Two runs at the same moment apply each file once: a run holds one advisory lock of the database while it applies a file, and under it the run reads again whether the file was applied. One issue adds one file or more with its tables and grants, and no file is edited after it was merged. No migration holds a sequence, a `serial` column, an identity column or `nextval`, and a guard test reads them for these (see [Identifiers](#identifiers)). No column has a default that reads a clock. **Why.** nigel builds nigel in 0.1, so a database lives across pull requests before the first release. A file that was edited after it was applied would leave two databases that differ in silence.
- The database has two roles. The owner role creates and changes the tables. The control plane works with a second role, which can add an event and can neither update nor delete one. Two functions of the database change an event: one replaces a payload by the removal mark, and one deletes the stream events of a task that has ended. The second role can do no more to an event than call them (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).
- Large content that events refer to lies in a table of its own, under its task and its digest. Each reference to stored content is a row of its own that points at the content, and a writer that refers to content writes the content row in the same statement. The step that deletes content which nothing refers to runs in the change of the task. A new reference and that step can then not cross, because both hold the lock of the task. The same text in two tasks is stored twice.
- **A change waits for the lock of its own task alone.** Every row that a change writes belongs to its task: its events, its runs, its contents and their references. No row is shared between tasks, so no change takes a lock that a change to another task can want, and two changes can never wait for each other. **Why.** Content that tasks share needs a lock of its own. Two changes that refer to the same two texts in opposite orders then wait for each other, the server ends one of them after a second, and every change that refers to a shared text waits for every other one. A rule for the order of such locks holds only until one caller forgets it. The guard test [`test/guards/named-locks.test.ts`](../../packages/engine/test/guards/named-locks.test.ts) lists every statement of the store, the process engine and the runs that takes the lock of a row by name, with what it locks, and a new one fails it until it is listed. No code retries a deadlock: the server finds one only after a second, in which both changes hold the locks of their tasks, and a retry would hide the statement that caused it. In a test a deadlock that the server reports is a defect (see [`test/helpers/database.ts`](../../packages/engine/test/helpers/database.ts)), and the test server looks for one after 50 ms.
- The two functions that change an event each need the event that allows the change (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).
- With the `local` provider a run works as the user who started `nigel up`, and it can read the file with the passwords. The passwords keep other users of the machine out. They are no boundary around a run (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).

## The API and the data folder in 0.1

- `nigel up` creates the data folder so that only the user can enter it. The database, the passwords, the token of the API, the stored secrets, the raw transcripts, the home folder of each attempt and the workspaces of the `local` provider lie inside it.
- The API listens on the loopback address only. `nigel up` writes a token into the data folder, in a file that only the user can read. The command line reads it, and every route refuses a request without it, reads and the live stream included. The API also refuses a request whose `Host` header is not its own. **Why.** The API can apply a definition, create a task, approve and redirect. Without the token every user of the machine could do so, and so could a web page in a browser on it.
- `nigel secret set <name>` reads a value from standard input and keeps it in the data folder, in a file that only the user can read. A value is never an argument of a command. The values are not encrypted before 0.2, when the key of the deployment comes, which lies outside the data folder (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).
- `nigel up` tells a `nigel up` that still runs from a database server that a dead one left behind. The control plane holds an advisory lock of its session on a connection of its own. When the lock is held, another control plane works on the data folder, and `nigel up` says so and ends. When the lock is free and a server still holds the data folder, `nigel up` stops that server and starts its own. **Why.** After a kill that cannot be caught, the embedded server runs on and holds the folder and the port.
- The embedded server on macOS does not write through the cache of the disk by default, so a power loss can lose the last commits. `nigel up` keeps that default, because a development machine is the place for it, and it says so when it starts. A deployment uses its own Postgres.
- The one runner of `nigel up` holds a set number of runs at the same time (see [Default numbers](#default-numbers)), and `nigel up --runs <number>` changes it. A run that finds no free place stays queued, and `nigel task show` says that it waits for a free place. No event records that wait, because it follows from what the runner holds at that moment. **Why.** The `local` provider has no limits of a container to count with, so the runner counts runs.
  - **A waiting run keeps its place.** Each run that the runner holds takes one place. When every place is taken and at least one run waits for answers with an idle session, the runner still claims. It first chooses the run that gives way, the one among them that has waited longest, and from the choice until the claim has answered it carries out no steering message for that run. When the claim gives a run, the runner pauses the chosen run. When it gives none, the chosen run waits on, and the runner carries out what it held. That pause names a reason of its own (`place`), so the thread says why a session ended before its warm period. **Why.** With the `local` provider a run waits warm for two hours. Four questions would otherwise stop all other work for that time, and without a place for a waiting run nothing would bound the harness processes that live on the machine. **The cost.** A session is lost before its warm period ends, but only when another run needs the place, and the next attempt starts fresh from the thread.
    - **The choice stands.** An answer can arrive while the claim is under way. The runner pauses the chosen run all the same. Its attempt still waits, because the message that ended the wait is not confirmed, so the engine queues the run again at once, and its next attempt reads the answer in its prompt (see Waiting and continuing in [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). **Why.** The runner then holds no more runs than it has places, and a claimed run always finds its place. **The cost.** An answer that arrives in that moment meets a fresh session. In 0.1 the claim is a call inside one process, so the moment is short.
    - **A session that works does not give way.** A session can start again by itself during a wait. Such a run is not chosen, and while no other run waits, the runner does not claim. A chosen run whose session starts to work before the claim has answered is paused all the same. When it handed in a valid result in that moment, it is not paused, because a result wins over a question. The runner ends that run at once as succeeded, as at a stop, and for the seconds that this takes it holds one run above its places.

## Identifiers

The rule is in [Tasks and the thread](tasks-and-process.md#tasks-and-the-thread). These are the forms:

| What | Form | Example |
| --- | --- | --- |
| Project | `prj_` and a unique id | `prj_01m8xj3jm0ebsacsd61g9d528r` |
| Task | `tsk_` and a unique id | `tsk_01m904g9m0fparxt416r4hcvvb` |
| Run | `run_` and a unique id | `run_01m904j938e4ysf3bc1z9s07zj` |
| Task, for people | The name of the project, `#`, and a number that counts up within the project | `api#42` |

- A unique id is a UUID of version 7 (RFC 9562), written as 26 characters in Crockford's base 32, in lower case. Its first part is the time, so ids sort by the time at which they were made. The rest is random.
- The control plane makes every id. No id comes from a counter of the database, so two fresh databases never give the same id.
- An id holds only lower-case letters, digits and one `_`. It is therefore safe in a branch name, a file name and a URL.
- An attempt is named by its run and its number. An event of a run carries both, and so does the name of a sandbox.

## States and events

```ts
type TaskState = 'open' | 'blocked' | 'waiting' | 'needs_decision' | 'finished' | 'cancelled'
type RunState = 'queued' | 'running' | 'waiting' | 'paused' | 'succeeded' | 'failed' | 'cancelled'   // waiting and paused: see Waiting and continuing in runs-and-sandboxes.md
type GateState = 'open' | 'approved' | 'rejected' | 'received' | 'expired' | 'closed'   // expired: its timeout passed, or its subject was removed. closed: a move or a cancel ended the entry while the gate was open. A gate with `count` (from 0.2) stays open until its last approval
type QuestionState = 'open' | 'answered' | 'skipped' | 'closed' | 'expired'   // closed: as for a gate. expired (from 0.3): its timeout passed
// task.moved and task.cancelled list the numbers of the questions they closed in `questions`, in increasing order, and omit it when they closed none. No event is written for each question.

// who caused an event; the control plane sets it
interface Actor { kind: 'user' | 'service' | 'agent' | 'engine' | 'runner' | 'outside'; id: string; name?: string }   // service (from 0.2): a principal that is no person. outside (from 0.3): an account of an outside system that is linked to no user; its id is the connector instance, ':' and the id at the outside system

// who wrote a text; the control plane sets it, and 'external' is the default
type Trust = 'person' | 'agent' | 'external'

// a process event moves or explains the task
type ProcessEventType =
  | 'task.created' | 'task.blocked' | 'task.unblocked' | 'task.moved' | 'task.needs_decision' | 'task.retried' | 'task.finished' | 'task.cancelled'
  | 'stage.entered' | 'stage.skipped' | 'stage.passed' | 'stage.not_passed' | 'loop.round_started' | 'condition.evaluated'
  | 'run.queued' | 'run.spec' | 'run.started' | 'run.tools' | 'run.lease_expired' | 'run.released' | 'run.retried' | 'run.paused' | 'run.ended' | 'run.over'
  | 'permission.decided'
  | 'sub_agent.started' | 'sub_agent.finished' | 'sub_agent.failed' | 'sub_agent.cancelled'
  | 'steering.delivered' | 'session.compacted'
  | 'update.posted' | 'question.asked' | 'question.answered' | 'question.skipped' | 'answer.refused'
  | 'comment.added' | 'redirect.requested' | 'result.submitted' | 'result.rejected' | 'artifact.added' | 'follow_up.added' | 'memory.recorded'
  | 'gate.opened' | 'gate.answered' | 'gate.refused' | 'gate.expired' | 'gate.closed'
  | 'payload.removed' | 'retention.applied' | 'background.failed' | 'background.armed' | 'budget.raised'
  | 'run.late_report' | 'permission.requested' | 'budget.part_booked' | 'usage.late' | 'outbox.failed' | 'thread.checkpoint' | 'task.read'   // these seven from 0.2

// a stream event is what a run puts out
type StreamEventType = 'setup.output' | 'action.output' | 'agent.message' | 'tool.call' | 'usage' | 'harness.notice'

type EventType = ProcessEventType | StreamEventType

// the log of the deployment (from 0.2) has the form of a thread and event types of its own
type DeploymentEventType =
  | 'user.added' | 'user.removed' | 'role.granted' | 'role.withdrawn' | 'token.issued' | 'token.withdrawn'
  | 'runner_credential.issued' | 'runner_credential.withdrawn' | 'connector.added' | 'connector.changed' | 'connector.removed'
  | 'secret.stored' | 'secret.removed' | 'hold.set' | 'hold.lifted' | 'registry.labelled' | 'definition.applied'

interface Event {
  task: string
  cursor: string            // a client keeps it and sends it back, and never interprets it
  class: 'process' | 'stream'
  type: EventType
  v: number                 // the version of the payload schema of this type
  run?: string
  attempt?: number
  actor: Actor
  trust: Trust
  payload: unknown          // fits the published schema of its type and version, or is the removal mark
  salt?: string             // 16 random bytes; removed together with the payload
  payload_hash: string      // it stays when the payload is removed
  prev_hash: string         // the hash of the event before it in its chain
  hash_v: number            // the version of the recipe below
  hash: string
  at: string
}

// why a task needs a decision
type DecisionReason =
  | 'not_passed'             // a stage outside a loop did not pass, or a loop used up its rounds
  | 'stopped'                // `stops` was true
  | 'file_fault'             // the stage could not keep a declared file
  | 'max_visits' | 'expression_error' | 'gate_expired' | 'budget_time' | 'needed_task_cancelled'   // expression_error: also a value of `with` that a claim cannot work out
  | 'engine_fault'           // a background action failed every time
  | 'removed_content'        // the prompt of a run would hold a title, a body or a result that a removal emptied and no move has decided
  | 'prompt_too_large'       // the thread cannot record the prompt of a run after its cut: it is longer than one stored content, or its events do not fit in `run.spec`
  | 'budget_tokens' | 'budget_money' | 'publish_failed' | 'no_runner'   // from 0.2
  | 'question_expired'       // from 0.3
  | `run_failed:${string}`   // the run's own reason: no_result, result_invalid, setup_failed, setup_timeout, harness_silent, interrupt_timeout, harness_version, tool_server,
                             // quota, owner_limit, login, provider_refused, could_not_run, reported_could_not_run, runner_lost, outcome_unknown, release_limit, budget_time, timeout,
                             // model_refused, harness_limit, harness_error, harness_protocol,
                             // secret_missing, command_killed,
                             // and from 0.2 out_of_memory, out_of_disk, image_not_pulled, sandbox_killed, …
```

`permission.decided` is a process event. The runner is its actor and its level is `agent`, because the harness supplied the text. It holds the `kind`, `subject` and `title` of the call, the `decision` (`allow` or `deny`) and, when a rule matched, its number `rule` counted from 1. The subject and title are content.

`tool.call` holds the `id`, `kind`, `title` and `status` of the call. When a sub-agent made it, `sub_agent` names it separately from the title. Both texts are content.

From 0.1 the thread keeps the tree of sub-agents as process events, so it survives removal of the stream. The actor is the agent of the stage and the level is `agent`. The run, attempt and `execution` together name one helper. `sub_agent.started` gives its `parent` (an execution number, or null for a child of the root), `name` and, when known, `model`. The name and model are content. The runner masks both and cuts the name first, then the model, to fit the same 16 KB as a tool call.

`sub_agent.finished`, `sub_agent.failed` and `sub_agent.cancelled` give the execution number and `duration_ms` between observations at the runner. **Why.** The start and end can reach the store in one batch with one timestamp. The fold gives each helper in launch order. A helper without an observed end is `running` until its attempt ends and `unconfirmed` thereafter. No event claims that it stopped.

`session.compacted` records the attempt even when the harness kept no summary. In that case the event leaves out `summary`. A summary that is present has the limit in [Default numbers](#default-numbers).

`run.paused` names the reason: `place` when another run needs the place, `warm_period` when the wait runs out, or `released` when the runner gives a waiting attempt back (see [Waiting and continuing](runs-and-sandboxes.md#runs-runners-and-workspaces)).

`condition.evaluated` names the key of the stage that holds its expression: `when`, `passes` or `stops`, or `with` together with the variable, for a value of `with` that a claim cannot work out. An event with `with` holds the fault and no value, because it is written for a fault only (see [The event contract](tasks-and-process.md#the-event-contract)).

`artifact.added` has three forms, and never two of them in one event: a link (`url`), a document (`document`, a reference to stored content) and a file. A link can have a `title`, and a document has one. A file has `path`, `digest`, `size` and `stage`, an optional `title`, and `replaces` when it takes the place of the file of its path. `path` is the name of the file among the files of its task, `digest` the SHA-256 of its bytes in hex, `size` its bytes, `stage` the stage that kept it, and `replaces` the cursor of the file that it takes the place of. The title, the URL, the reference, the path and the digest are content, and a removal empties them. The size, the stage and `replaces` are structure, so the removal event keeps them (see [What an agent can do](tasks-and-process.md#what-an-agent-can-do)).

**Declared files at the claim.** When a stage declares files, the claim gives the runner their paths in `spec.declaredFiles`, in declaration order. These are the files to read after success. The definition snapshot holds the declarations, so `run.spec` keeps no second copy.

**Declared files at the end of an attempt.** With `state: succeeded`, the runner sends `outcome.files`, a list in any order. Each item names `path` and gives either `digest` and `size` as for `artifact.added`, or `fault`: `missing`, `not_regular`, `too_large` or `secret`. The runner API refuses a repeated path, a report with both forms, a malformed digest or size, or a zero character in a path or digest with `RunnerInputError` at `outcome`. The engine takes only declared paths. An absent list reports no files. The reports go straight to the walk, never into the result or `run.ended`. **Why.** A second copy of a digest would survive removal of its artifact.

With `file_fault`, `task.needs_decision` names the stage and holds `files` as content. Each item gives a `fault` and all its `paths` in declaration order. The fault is one of the runner's four, `unreported` for a path without a report, `paths` for a new path above the task limit or `task_size` for bytes above it. The engine checks the size of one file itself too. It counts the largest size reported for each digest once, including files that another file replaced. **Why a member of the decision.** One event tells a person where the task stopped and which files to fix. Grouping the paths keeps the event within its limit even when the runner reports no files.

The reason of a failed run comes from the closed list after `run_failed:`, which the code holds in one place ([`src/runs/reasons.ts`](../../packages/engine/src/runs/reasons.ts)). The runner API refuses another reason, and nothing is written. The payload schema of `run.ended` holds a pattern for a reason and no list, so a later release adds a reason without a new version of the event. **Why.** The reason never comes from text that a model wrote, and a decision of a person reads it. A run that succeeded has no reason, except a result by hand, which has the reason `by_hand` (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).

With `secret_missing`, the task needs a decision without another attempt. The `harness.notice` before `run.ended` names the missing secret.

An expression that fails to evaluate puts the task into `needs_decision`. It is never read as false. An expression that passes one of its limits fails in the same way.

**The time.** In production the service of the time (see Time in [How the code uses Effect](#how-the-code-uses-effect)) reads `clock_timestamp()` of the database: in the statement that takes the lock, above the lock, or in the statement after it. It never reads `now()`, which gives the time at which the transaction began, and that can lie before a long wait for the lock. A guard test waits behind a holder of the lock and compares the two times.

**How an event is hashed.** The recipe is written here once, and every other document links to it.

- `payload_hash` is the SHA-256 of the bytes of the salt, followed by the payload in the canonical form of RFC 8785.
- The canonical form refuses a value that nests maps and lists deeper than the limit in [Default numbers](#default-numbers). **Why.** The code that writes the form goes down level by level, and a value of a few hundred KB that nests 100,000 deep would run it out of stack. The caller would then get a fault of the engine in the place of a refusal with a reason.
- `hash` is the SHA-256 of one JSON object in the canonical form of RFC 8785. The object holds `hash_v`, `task`, `cursor`, `class`, `type`, `v`, `run`, `attempt`, `actor`, `trust`, `payload_hash`, `prev_hash` and `at`. A field that an event does not have is left out. The payload and the salt are not in the object, so a removal changes no hash.
- `prev_hash` of a process event is the hash of the process event before it in the thread. The first one names 64 zeros. `prev_hash` of a stream event is the hash of the stream event before it in the same attempt. The first one names the `run.started` event of the attempt.
- `hash_v` is 1. A recipe that changes gets a new number, and an old event is checked by the recipe that it names.
- The digest of the subject of a gate and, from 0.2, the digest of a tool call in a permission request are written out in the same way where they are defined (see [What an approval binds](tasks-and-process.md#what-an-approval-binds) and [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). When a digest is signed, the signed bytes begin with a word that names its kind, so a signature for one kind never fits another.
- The schemas ship with test vectors for the canonical form, for both hashes and for the digest of a gate.
- **Numbers.** A result holds only numbers that every language reads alike: an integer up to 2^53 − 1 in size, or a number with a fraction that a double holds. Another number is refused when the result is handed in.
- **Text that cannot be hashed.** The canonical form refuses a string with half of a character pair. The step on the runner replaces such a half in every string, and the API does so for text that enters there. An append whose payload the canonical form still refuses is answered with a reason that the sender does not repeat.
- **Text that cannot be stored.** The database holds no zero character (U+0000), neither in a text nor in a JSON value. The engine refuses one in every text that a caller hands it, and replaces none. Each way in answers as it does for a fault of its input that it knows, and nothing is written. An engine tool replies with the fault `arguments` and names the argument; it keeps no reply, so the same call can come again without the character. A result that an agent submits, that an action hands in or that an owner hands in by hand is refused like a result that does not fit, with the path of the text. A name that holds a zero character is reported at the path of its map, and the path of another fault below such a name holds U+FFFD in the place of the character, so that every path can be stored. A call of a runner fails with the tagged error of its inputs, which names the input: the id of the runner, a provider, a type or a version of a harness, the key of a batch, the id of a tool call, or an event of a batch by its place. A change by an owner fails with the tagged error of its inputs, which names the input: the title, the body, a label, a need, the start, the stage, the name of a gate, a comment, a note, the digest of an answer, the payload of a signal gate, or the actor, for its id and its name. A change checks these before it reads the state of its task, so the answer is the same in every state. A removal and an apply name the reason or the actor in a tagged error of their own. A cursor with a zero character is one that the thread did not give. A text that names a task, a project, a run or a content names nothing when it holds a zero character: the decode of its way in answers that it is not there, and no statement runs. **Typed inputs.** A way in declares what it takes as a schema, and every text in it has a type that refuses a zero character. A `Text` is a text that the database keeps, such as a title, a comment, a key or the id of an actor. A `Name` is a text that names something, and it says what: `Name.task`, `Name.project`, `Name.run` or `Name.content`. A `StoredJson` is a JSON value that the database keeps, such as a result or a payload; it reports the path of the text, or of the map whose name holds the character, and it looks as deep as the canonical form takes a value. A map from a text is a `TextMap`, which refuses a name with a zero character at the path of the map. The way in decodes its input before the lock of its task and before any statement, and the function of its kind of caller turns a fault of the decode into the answer of that caller (see A way in under [How the code uses Effect](#how-the-code-uses-effect)). A JSON value that an owner hands in, the result by hand and the payload of a signal, is decoded before its size is checked, so one with a zero character is refused for that character in every state, also when it is too large. **Why.** The caller has already read the whole value, and the walk of the decode reads nothing and holds no lock. A type is no brand: a text is a plain string once it is decoded, and no schema of a payload holds one of these types. **Why a type.** A check that each way in writes for itself covers the ways in that its author thought of, and a new way in or a new member of an input gets none until someone remembers it. A member gets its check with its type. **Why no brand.** A brand would change the type of every text inside the engine. The cost is that the type check does not find a path inside the engine that stores a text which came from no decoded input, and the two guards and the test of the ways in hold that. **Why refuse.** An id or a key names something, and a changed one names something else. A text that is changed in silence is not the text that was sent, and a model that reads the reply sends the text again without the character. It is also what a definition does (see [Definition files](definitions.md#definition-files)). **Why in the engine.** The engine then holds for every runner and every client, as it does for a limit. A caller that skipped the step of its edge got an error of the database, which names neither the input nor the place.

The classes, the cursor, the versions and the hashes are explained in [The event contract](tasks-and-process.md#the-event-contract) and [What the thread proves](tasks-and-process.md#what-the-thread-proves). The trust levels are explained in [Trust levels](tasks-and-process.md#trust-levels).

## Default numbers

The table gives the current file limits. Once the whole [file handoff](runs-and-sandboxes.md#storage) streams and the catalogue fits the prompt and reply bounds, 0.1 raises them to **5 GiB per file, 50 GiB per task, 2,000 paths per task and 200 tool attachments per run**. These limits are fixed across deployments. Files declared by a stage bypass only the count of tool attachments.

| What | Default |
| --- | --- |
| Lease of a run | 60 s |
| Heartbeat of a runner | 15 s |
| Heartbeat of the runner of `nigel up` | 1 s, so that a steering message arrives within about a second; 15 s stay the longest gap that the engine asks for |
| Lost attempts after which a run fails | 2 |
| Times a run can be given back | 5 |
| Check of the engine | every 5 s |
| Attempts of a background action or of a message of the outbox | 8, with a pause that starts at 5 s and doubles, 10 min at most |
| A check of the engine counts as late when it comes more than | 2 intervals after the check before it |
| Times in a row that a late check moves a deadline | 3 |
| Entries of one stage per task | 5 |
| Warm period after a question | 10 min unless set, 2 h with the `local` provider |
| Wait between SIGTERM and SIGKILL for a local process group | 5 s |
| Unread bytes drained per local pipe at cleanup | 1 MB |
| Wait for a session or sandbox to clean up, then for the remaining processes to stop together | 15 s per wait |
| Wait for a turn to end after an interrupt | 15 s (`runner.interruptMs`) |
| A runner that stops waits for the running command of an action | 15 s |
| Wait for harness startup including its connection to the engine tool server | 5 min |
| Wait for the first event after the first send | 5 min |
| Wait for a harness to take a reminder | 5 min |
| One HTTP request body for the engine tool server | 8 MiB (8,388,608 bytes) |
| Outstanding HTTP requests to the engine tool server per attempt | 4 by default, set by the runner |
| Silence inside a turn, while no tool call is in flight | the thread says so after 5 min, and the run fails after 30 min |
| Time limit of an agent run whose agent names no budget | 2 h |
| A session that is idle with background work and without a result | 10 min, then the reminder |
| A session that works on after its newest valid result | 10 min (`runner.afterResultMs`), then the runner interrupts the turn, and the run ends as succeeded |
| The clocks of the relay and the database may differ by (from 0.2) | 5 s |
| Timeout of a setup or start command | 30 min |
| Follow-ups of one task | 50 |
| The key of one follow-up | 200 bytes, counted as the bytes of its UTF-8 form |
| The title of one follow-up | 500 bytes, counted as the bytes of its UTF-8 form |
| The key of one memory | 200 bytes, counted as the bytes of its UTF-8 form |
| The text of one memory | 2 KB, counted as the bytes of its UTF-8 form |
| Keys of the memories of one task | 50 |
| Memories that one run records, over all its attempts | 100 |
| Failures in a row after which a signal file or an environment is held (from 0.3) | 5 |
| Share of a budget or of a limit at which people are told (from 0.3) | 80 % |
| Timeout of a question that declares none (from 0.3) | 7 d |
| Tasks that the agents of one task may create (from 0.2) | 5 |
| Events in one page of a thread | 500 |
| The payload of one event | 2 MB, counted as the bytes of its canonical form; a larger one is a fault of the caller of the store, which checks a text when it is handed in |
| One stored content | 16 MB, counted as the bytes of its text in UTF-8; a larger one is a fault of the caller of the store, which checks a text when it is handed in |
| A runner repeats a call that the control plane did not answer | after 1 s, then after twice the pause before, 15 s at most |
| A runner asks for a run | every 1 s, while it has a free place or a run of it waits with an idle session |
| A runner sends the events that it holds | after 500 ms, or at 50 events |
| A run that could not run is tried again | after 10 s, then after twice the pause before, 5 min at most, for 30 min |
| A queued run that no runner can execute: the thread says why after (from 0.2) | 1 min |
| A queued run that no runner can execute: the task needs a decision after (from 0.2) | 30 min |
| Open questions of one run | 30 |
| Artifacts of one run | 20 |
| One file of a task | 100 MB |
| The files of one task together | 1 GB |
| The paths of one task | 200 |
| Usual chunk of a task file with streaming in 0.1 | 256 KiB |
| File section of a prompt with the catalogue in 0.1 | At most 50 entries and 16 KiB including marks |
| File catalogue entries on one page of `get_task` in 0.1 | At most 100, fewer when the encoded size requires it |
| The path of one file | 500 bytes, counted as the bytes of its UTF-8 form |
| Agent messages and tool calls of one attempt | 50,000 events; the runner counts after splitting messages, leaves out the rest and reports their count in one notice at session end |
| One tool call event | 16 KB; the same limit holds for a permission decision, and [the cut](runs-and-sandboxes.md#runs-runners-and-workspaces) ends in `…` |
| Events in one batch of a runner | 500 |
| The key of one batch of a runner | 200 bytes, counted as the bytes of its UTF-8 form |
| The usage of one attempt | 64 KB, counted as the bytes of its canonical form; a usage event that would pass it refuses its batch |
| Timeout of a gate that declares none | 7 d |
| Timeout of an action | 30 min |
| Rounds of a loop that declares no `max` | 3 |
| Text given to a fresh session | 400,000 characters with its marks, counted as code points; above that the engine leaves out updates and then shortens results |
| What a result keeps that a prompt above its limit shortens | its first 2,000 characters, counted as code points |
| The line of an open tool call in the part of a prompt for earlier attempts | 200 characters; a longer line is cut, and its last character, `…`, says so |
| Open tool calls that the part of a prompt for earlier attempts lists | the newest 100; a line says how many older ones were left out, and `run.spec` does not list their events |
| The end of the output of a failed action in a prompt | the last 4,000 characters of the newest 100 blocks, with characters counted as code points |
| One output event | 16 KB |
| Raw transcript of one attempt | 64 MB after compression; what comes later is left out, and a mark says so |
| Output of one attempt | 1 MB over all its commands: the first 768 KB and the last 256 KB, with a mark between them that says how much was left out |
| One result | 256 KB |
| Results of one run that are refused | 3, then the run fails |
| Valid results of one run | 20, then a further result is refused |
| One value of `with`, and any text that an evaluation gives | 32 KB, counted as the bytes of its UTF-8 form; a longer one fails as an expression that passed a limit, and is never cut |
| The `document` of an artifact | as long as one result |
| The payload of a signal gate | as large as one result, counted as the bytes of its canonical form |
| A value of a variable that `run.spec` holds by its digest | longer than 16 KB |
| Versions of one type of harness that a claim names | 20, each of at most 100 bytes in its UTF-8 form; a claim that names more or a longer one is refused |
| The longest cursor that the check of a definition counts | 21 characters: `e`, a position of up to 2^53 − 1 in base 36, which is 11 characters, `.` and 8 hex characters; the engine holds a position as a number of JavaScript, which is exact up to 2^53 − 1, so it writes no larger one |
| Updates of one run | 200 |
| One update, one question, one agent message, one notice or one summary of a compaction | 64 KB |
| One note of a decision | 64 KB, counted as the bytes of its UTF-8 form |
| One comment or one answer | 64 KB, counted as the bytes of its UTF-8 form |
| One redirect | 64 KB, counted as the bytes of its UTF-8 form |
| One request of an attempt through the proxy or the relay (from 0.2) | 32 MB |
| Requests that one attempt has open at the same time (from 0.2) | 64 |
| The relay writes what an attempt used of its part of a budget (from 0.2) | every 30 s |
| A part of a budget that was taken and not reported is booked as used (from 0.2) | after 2 min |
| A secret value that is masked | 8 characters or more |
| One expression | 2,000 characters, 32 levels deep |
| Items of a list that an expression walks through | 1,000 |
| Values that one part of an expression stands for, which the checks of a definition follow through `+`, `? :`, a list or a map written in the expression, each list and map that it holds counted as well, and the values inside them | 64; a read below a part that stands for more is `read_unchecked` |
| Text that `matches` reads | 1,000 characters |
| `maxLength` next to a `pattern` in a declared schema | 1,000 characters at most |
| Time for one evaluation | 1 s |
| A new version of a dependency is taken after it has been public for | 7 d; `minimumReleaseAge` in `pnpm-workspace.yaml` holds it as 10080 minutes |
| Files of one definition | 1,000 |
| One file of a definition | 1 MB |
| All files of one definition | 16 MB |
| Maps and lists inside one another in one file of a definition | 64 levels |
| Real time without progress in one [case](definitions.md#tests-of-a-definition) | 30 s |
| Maps and lists inside one another in a value that is written in the canonical form | 64 levels |
| Stages of one process, a loop and each stage inside it counted | 1,000 |
| Folders and links that reading one definition passes through | 10,000 |
| Stream events and raw transcripts of a task that has ended | kept, until the project sets `retention.stream` |
| A live reader that takes nothing is cut off after | 60 s |
| Hosts that were refused, recorded for one run (from 0.2) | 50 |
| A runner stops before the end of its lease by (from 0.2) | 10 s |
| The sweep for sandboxes that no run owns (from 0.2) | every 10 min; a sandbox that is younger than 10 min stays |
| Every open thread is verified (from 0.2) | once a day |
| A polling connector asks (from 0.3) | every 30 s |
| The payload of a signal that was ignored or was a duplicate (from 0.3) | kept for 30 d |
| The stored reply of a command (from 0.3) | kept for 7 d |
| Rounds of a check inside a stage (from 0.4) | 3 |
| Items of a list that gets one run each (from 0.4) | 20 |
| Sub-processes inside a process (from 0.4) | three levels deep |
| A turn is sent again after the provider was unreachable or overloaded (from 0.4) | five times, after a pause that grows |
| Wait for a quota whose end the provider does not name (from 0.4) | 6 h |
| Runs that a runner holds at the same time with the `local` provider | 4; `nigel up --runs` changes it, and from 0.2 a setting of the runner does |

## Commands in 0.1

```
nigel init [<dir>]                           # writes a starting definition that the tests cover
nigel up [--data <dir>] [--port <number>] [--runs <number>]
nigel doctor                                 # names what this machine lacks; it sends no model request
nigel secret set <name>                      # reads the value from standard input
nigel validate <dir>
nigel test <dir>                             # runs the cases of a definition with the fakes
nigel apply <dir> [--project <id or name>]   # --project names the project to apply to, and a new name renames it
nigel task create --project <name> --title <text> [--body <text> | --body-file <path>] [--label <label>]... [--start <stage>] [--needs <id>]...
nigel task list [--project <name>] [--state <state>]
nigel task show <id>
nigel task tail <id> [--from-start] [--follow] [--raw]
nigel task answer <id> <number> <text>
nigel task skip <id> <number>
nigel task comment <id> <text>
nigel task redirect <id> <text>
nigel task approve <id> <gate> [--digest <digest>] [--note <text>]   # without a digest it prints the subject and asks
nigel task reject <id> <gate> [--digest <digest>] [--note <text>]
nigel task signal <id> <gate> --digest <digest> --payload <json>
nigel task move <id> <stage> [--comment <text>]                     # the comment is needed when the move closes an open gate
nigel task retry <id> [--comment <text>]
nigel task raise <id> --duration <duration> [--comment <text>]      # the new limit of the active time of the task
nigel task result <id> <stage> --result <json> --comment <text>
nigel task cancel <id> [--comment <text>]
nigel task verify <id> [--head <cursor>:<hash>]
nigel task wait <id> [--timeout <duration>]  # ends when the task ends, needs a decision or waits for a person
nigel task remove-payload <id> <cursor> --reason <text>
```

`<id>` is the id of a task or its short form, `<project>#<number>`. `nigel task verify` checks the hashes of a thread. `nigel task remove-payload` replaces the payload of one event by the removal mark, and `nigel task tail` prints the cursor of each event (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)). `--head` takes the cursor and the hash of a head that a person kept, and the command then also checks that the thread still holds that event. Every command takes `--json`. `nigel task wait` ends with 0 when the task finished, 2 when it was cancelled, 3 when it needs a decision, 4 when it waits for a person and 5 when the timeout passed. 1 is a fault of the command itself.

## Upgrades

nigel is built with nigel, so it restarts on new code while tasks are open. A task keeps its snapshot for as long as it lives, and that can be weeks.

- Each definition snapshot records the version of the engine and of the definition schema that it was applied with, and the default numbers that held then. A task keeps the defaults of its snapshot. In 0.1 every snapshot holds the numbers of the code. A release that changes a number reads the recorded one for a task that started before the change.
- The engine reads every version of an event that a release wrote, through a reader that stays next to each schema. It runs every snapshot schema that an open task holds. An engine that cannot do so refuses to start and names the tasks. No command moves a running task to a newer snapshot: a task keeps the snapshot that it started with.
- The tests fold stored threads of each earlier release, kept as fixtures, and compare the outcome with the state that was stored with them.
- **One control plane.** The control plane holds an advisory lock of its session on a connection of its own. It ends when it cannot get the lock or loses that connection. A deploy therefore stops the old process before it starts the new one, and that one connection goes around a connection pooler that hands a connection out for one transaction only. **Why.** Nothing else refuses a second control plane on one database, and a rolling update starts one.
- From 0.2 a runner of another release is told apart by the version of the runner protocol, and the control plane refuses one that it does not speak (see [API and CLI](#api-and-cli)). In 0.1 the one runner is part of `nigel up` and has its release.
- What a backup holds, and how a deployment starts after a restore, is in [Storage](runs-and-sandboxes.md#storage).
- A new version of the definition schema ships with a command that rewrites a definition folder from the version before it.

## Testing

- **Task files in 0.1.** `pnpm check` runs the provider-free content factory with small binary fixtures, local storage, approval and download. Exercise boundaries, split secrets, interrupted transfers, disk exhaustion, concurrent work and accounting at 50 GiB without allocating that much space.
- **Large-file integration in 0.1.** A separate job attaches, restores and downloads a real 5 GiB file, checks the downloaded digest and compares peak resident memory with a smaller transfer. Measure the increase over idle including native buffers, excluding filesystem page cache and unrelated processes. The targets are at most 64 MiB for one transfer and 256 MiB for four concurrent transfers. These are acceptance targets, not deployment settings.

- **The groups of tests and their variables** are described here.
  - `pnpm check` runs `turbo run typecheck lint test` (see [AGENTS.md](../../AGENTS.md#tests)). Continuous integration runs it on every pull request and on every push to `main`.
  - Biome refuses focused tests such as `test.only`. Vitest also refuses focus at collection, including `it.effect.only`, outside CI as well as in it. Use a file or `-t` to select a test locally.
  - `pnpm test:review origin/main` compares tracked work, including staged changes, with the named tree. Stage new files first. Review removed checks and cases, generator bounds, timeouts, skips and golden or fixture changes. Explain changed expectations in the pull request. These line and path matches can flag replacements and miss indirect changes. They cannot judge intent and never reject a change on counts. For a quarantine put `// owner: alice; reason: clock race; exit condition: passes with delayed replies` on the skip line. The command names each missing field. A comment grants no exemption.
  - `pnpm test:flake 731` runs the [leases](../../packages/engine/test/runs/leases.test.ts) and [steering](../../packages/engine/test/runs/steering.test.ts) files uncached. Two messages written in reverse order share a handoff time of 10,000 ms. Compare one worker in normal order with one in seeded order and two in normal order. Tests within a file stay serial. The first failure stops the comparison after one diagnostic rerun with identical settings. Its original exit status stands. Neither CI nor `pnpm check` retries the suite.
  - Each invocation prints a fresh `.amp/out/flake-…/attempts.jsonl` path. It records settings before each attempt, case results in reporter order, numeric assertion evidence and exits, without names of cases, messages or raw logs. To replay, restore the same checkout (including local changes if any) and run the command with the recorded seed. The seed controls the shuffle, not random ids, database latency or OS scheduling. A passing replay cannot explain away the failure.
  - `pnpm --filter @nigel/engine test test/guards` runs the source guards without starting or connecting to PostgreSQL. Use `--project pure` in place of `test/guards` for all files that need no database. [The Vitest configuration](../../packages/engine/vitest.config.ts) gives every other test file to the `database` project. A file with both kinds of test belongs there. A run that selects files from both projects starts the shared server once.
  - `pnpm test:live` runs the tests under `test/live`, which need a model or a login.
  - `pnpm test:crash` runs the tests that inject faults (see below).
  - `NIGEL_TEST_DATABASE_URL` names a PostgreSQL server of the contributor in place of the embedded test server. The address logs in as the owner role, and such a server serves one run at a time. An empty value starts the embedded server.
  - `NIGEL_TEST_DATABASE_LOG=1` prints the log of the embedded test server as it comes. Without it the log is shown only when the server does not start.
- The embedded server runs the migrations once and closes that database to connections. Each test database starts as a copy. **Why.** Running every migration for each fresh database costs more than copying it. Upgrade tests run migrations up to the version they need. Watch mode and a contributor's server run migrations for each database because files can change between runs and the server can outlive them.
- [Cases of a definition](definitions.md#tests-of-a-definition) and integration tests use the same scripts for the fake harness and sandbox. A script gives results, failures and workspace files by stage and entry. An interrupted attempt and its replacement see the same inputs. The script for [nigel's own acceptance path](../roadmap.md#01-nigel-builds-nigel) supplies the scenarios for the crash tests and the stored threads as well.
- Test `nigel validate` and `nigel test` on fixtures independent of `.nigel/`. Both commands use the same CLI routing, path rules and reporting of problems. `nigel test` uses the PostgreSQL startup of `nigel up` with a fresh folder. It needs neither a running deployment nor a real harness.
- Test each generic capability on a definition outside software development. For example, run a command that fails without starting a harness, give an editor the article without the writer's notes, and publish the approved version after a revision. The cases need no model, login or live service.
- Accept [`reads`](tasks-and-process.md#the-process) in a definition only when all the ways the engine supplies context enforce it. In one integration test try to retrieve the same hidden result and file through the prompt, both forms of `get_task`, the file catalogue, the workspace and `with`. Check that a selected producer still reaches the agent.
- Each plug-in interface has a conformance kit, and every shipped plug-in passes it.
- An adapter for a real harness is also tested with recorded sessions. The frames that the harness sent are replayed through the adapter, without a model.
- A change of the version of the protocol library, of a wrapper or of a harness runs the tests under `test/live` for that harness before it is merged (see [AGENTS.md](../../AGENTS.md#tests)). **Why.** A recorded session replays what the older version sent. It cannot show that a new version starts in another mode, loads another file or asks about fewer calls.
- The acceptance path of each milestone runs as an automated test with the fakes, and by hand with real harnesses.
- Every end-to-end test folds the process events of its tasks and compares the outcome with the tables of tasks, runs, gates and questions (see [The event contract](tasks-and-process.md#the-event-contract)). The same is done for stored threads of earlier releases (see [Upgrades](#upgrades)).
- A test starts two fresh databases and creates a task in each. The two ids differ.
- **Faults are injected.** Next to the `Clock` the engine takes a seam for faults. A test runs the acceptance path once for each point at which the engine commits: the engine is dropped after that commit and started again, every task must still end, and the fold must give the tables. Every claimed action is run twice. A test store refuses a call to a plug-in while the lock of a task is held. This group grows with the number of commit points, so it runs with `pnpm test:crash`, next to `pnpm check` and not inside it.
- Tests that need a container runtime are a group of their own, as the tests under `test/live` are. They run outside `pnpm check`, on a machine that can be lost, such as a job of the code host that holds no secret. A test that starts containers cannot run inside a Docker sandbox, so a task waits for that verdict at a `signal` gate.
- From 0.2 the model requests of each pinned harness are recorded at the address of the relay and replayed through the relay, and the relay must pass every one. The fields that the relay knows and the pinned wrappers belong to one release and change together. The tests also plant requests that the relay must refuse: a source by URL, the id of a stored file, and a known field with a value of an unknown kind.
- From 0.2 a test moves each of the three clocks of a runner on its own, and the deadline of the runner follows the clock that leaves the least time (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).
