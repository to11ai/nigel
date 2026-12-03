# Implementation

This document records the choices for milestone 0.1. A choice changes here first and then in the code. Rules for writing code are in [AGENTS.md](../../AGENTS.md).

## API and CLI

- **HTTP API:** webhook endpoints for connector instances; tasks (create, list, read, cancel, move); threads (history from a cursor, live stream, a check of the hashes, the removal of a payload); comments, answers and approvals; runs; definitions (validate, apply); connector instances; users, tokens and secrets.
- **Runner protocol:** claim, heartbeat, append events, deliver steering messages, finish, release. Every call after the claim names the attempt, and the engine refuses it when the attempt does not hold the lease.
- **CLI:** start the control plane, start a runner, start everything locally, set up a connector, validate and apply a definition, work with tasks (list, show, tail, comment, answer, approve, redirect, stop, cancel, move, verify, erase), and store skills.
- **Replies say what happened.** The reply to a comment says whether a running agent gets it or whether the next run reads it. The thread records when the agent got it.
- **Reading a thread.** A client reads from a cursor, in pages of a fixed maximum size, and follows the live stream from the last cursor it got. A cursor is a string that the client does not interpret, and positions are not gapless (see [The event contract](tasks-and-process.md#the-event-contract)). A client skips an event type or a version that it does not know and still moves on, so an older client works with a newer server.
- **Writes are safe to repeat (from 0.3).** Every write carries a command id. The engine stores the reply under that id in the same transaction as the change, and a repeated command gets the stored reply. A connector derives the id from the outside event, so a webhook or a click that arrives twice changes nothing.

## Layout

Node.js 24 or later runs the TypeScript source directly, and so does Bun. Bun is the package manager. nigel is one package for now; it is split into packages when the plug-in kits are published.

```
schemas/v0/         published JSON Schemas for the definition files
schemas/events/     published JSON Schemas for the payload of each event type, one for each version
src/definition/     reading, parsing and checking a definition; expressions
src/store/          database connection, migrations, definition snapshots, tasks and threads
src/engine/         creating tasks, the process engine, gates, questions, the text for a fresh session
src/runs/           the runner API and leases
src/harness/        the harness adapter interface, the fake, the ACP adapter
src/sandbox/        the sandbox provider interface, the fake, the local provider
src/runner/         the runner: agent runs, action runs, permissions, the tool server
src/api/            the HTTP API and its client
src/cli/            the command line
src/local/          the one-command local start
.nigel/             nigel's own definition
scripts/            commands that the action stages of nigel's own definition run
test/               tests, fixtures and guards
```

The core is `src/definition`, `src/store`, `src/engine` and `src/runs`. It knows nothing about repositories, pull requests or code.

## Libraries

| For | Library |
| --- | --- |
| Postgres client | `postgres` |
| Local database for `nigel up` and for tests | `embedded-postgres`, a real Postgres server |
| JSON Schema | `ajv` |
| YAML | `yaml` |
| CEL expressions | `@marcbachmann/cel-js` |
| HTTP server | `hono` |
| Engine tools for agents | `@modelcontextprotocol/sdk` |
| ACP client | `@agentclientprotocol/sdk` |
| Claude Code over ACP | `@agentclientprotocol/claude-agent-acp`, an optional dependency |
| Tests, lint and format | `vitest`, Biome |

nigel installs and runs without the Claude Code adapter. No library that calls a model is a dependency.

## Starting a harness in 0.1

The rule is in [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach). These are the choices for 0.1:

- The variables of a process are `PATH`, a `HOME` that the runner creates for the attempt, `LANG`, `TERM`, `TMPDIR`, the variables of the run, what the definition declares, and the secrets that the file which starts the process names.
- The model credential is a token that the person creates for nigel and stores as the secret that `auth` names.
- The relay and the proxy come with 0.2.

## The database in 0.1

- `nigel up` starts an embedded Postgres in the data folder. On the first start it creates a random password for each role of the database and keeps the passwords in the data folder, in a file that only the user can read. The server listens on the loopback address only. **Why.** The library starts its server with a password that everyone knows. Any user of the machine could then change a definition, and a definition names commands.
- The database has two roles. The owner role creates and changes the tables. The control plane works with a second role, which can add an event and can neither update nor delete one. One function of the database replaces a payload by the removal mark, and the second role can do no more to an event than call it (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).
- Large content that events refer to lies in a table of its own, under its digest.
- With the `local` provider a run works as the user who started `nigel up`, and it can read the file with the passwords. The passwords keep other users of the machine out. They are no boundary around a run (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).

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
type RunState = 'queued' | 'running' | 'waiting' | 'paused' | 'succeeded' | 'failed' | 'cancelled'
type GateState = 'open' | 'approved' | 'rejected' | 'received' | 'expired'
type QuestionState = 'open' | 'answered' | 'skipped'

// who caused an event; the control plane sets it
interface Actor { kind: 'user' | 'agent' | 'engine' | 'runner'; id: string; name?: string }

// who wrote a text; the control plane sets it, and 'external' is the default
type Trust = 'person' | 'agent' | 'external'

// a process event moves or explains the task
type ProcessEventType =
  | 'task.created' | 'task.blocked' | 'task.unblocked' | 'task.moved' | 'task.needs_decision' | 'task.finished' | 'task.cancelled'
  | 'stage.entered' | 'transition.evaluated'
  | 'run.queued' | 'run.spec' | 'run.started' | 'run.lease_expired' | 'run.released' | 'run.retried' | 'run.ended'
  | 'permission.decided' | 'skill.skipped' | 'steering.delivered'
  | 'update.posted' | 'question.asked' | 'question.answered' | 'question.skipped' | 'answer.refused'
  | 'comment.added' | 'redirect.requested' | 'result.submitted' | 'result.rejected' | 'artifact.added' | 'follow_up.added'
  | 'gate.opened' | 'gate.decided' | 'gate.refused' | 'gate.expired'
  | 'payload.removed'

// a stream event is what a run puts out
type StreamEventType = 'setup.output' | 'action.output' | 'agent.message' | 'tool.call' | 'usage'

type EventType = ProcessEventType | StreamEventType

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
  payload_hash: string      // SHA-256 of the payload in the canonical form of RFC 8785; it stays when the payload is removed
  prev_hash: string         // the hash of the event before it in the thread
  hash: string              // SHA-256 over every other field, with payload_hash in the place of the payload
  at: string
}

// why a task needs a decision
type DecisionReason =
  | 'no_transition' | 'max_visits' | 'expression_error' | 'gate_expired' | 'budget_time' | 'needed_task_cancelled'
  | `run_failed:${string}`   // the run's own reason: no_result, result_invalid, setup_failed, setup_timeout, harness_silent, could_not_run, runner_lost, outcome_unknown, budget_time, timeout, …
```

An expression that fails to evaluate puts the task into `needs_decision`. It is never read as false. An expression that passes one of its limits fails in the same way.

The classes, the cursor, the versions and the hashes are explained in [The event contract](tasks-and-process.md#the-event-contract) and [What the thread proves](tasks-and-process.md#what-the-thread-proves). The trust levels are explained in [Trust levels](tasks-and-process.md#trust-levels).

## Default numbers

| What | Default |
| --- | --- |
| Lease of a run | 60 s |
| Heartbeat of a runner | 15 s |
| Lost attempts after which a run fails | 2 |
| Times a run can be given back | 5 |
| A check of the engine counts as late after | two intervals |
| Times in a row that a late check moves a deadline | 3 |
| Entries of one stage per task | 5 |
| Warm period after a question | 10 min |
| Wait for a turn to end after an interrupt | 15 s |
| Wait for the first event of a harness | 5 min |
| Timeout of a setup or start command | 30 min |
| Follow-ups of one task | 50 |
| Timeout of a gate that declares none | 7 d |
| Timeout of an action | 30 min |
| Text given to a fresh session | 60,000 characters |
| One output event | 16 KB |
| Output of one run | 1 MB: the first 768 KB and the last 256 KB, with a mark between them that says how much was left out |
| One result | 256 KB |
| One expression | 2,000 characters, 32 levels deep |
| Items of a list that an expression walks through | 1,000 |
| Text that `matches` reads | 1,000 characters |
| Files of one definition | 1,000 |
| One file of a definition | 1 MB |
| All files of one definition | 16 MB |
| Stream events and raw transcripts of a finished task | kept, until the project sets `retention.stream` |

## Commands in 0.1

```
nigel up [--data <dir>] [--port <number>]
nigel validate <dir>
nigel apply <dir>
nigel task create --project <name> --title <text> [--body <text> | --body-file <path>] [--label <label>]... [--start <stage>] [--needs <id>]...
nigel task list [--project <name>] [--state <state>]
nigel task show <id>
nigel task tail <id> [--from-start] [--follow]
nigel task answer <id> <number> <text>
nigel task skip <id> <number>
nigel task comment <id> <text>
nigel task redirect <id> <text>
nigel task approve <id> <gate> --digest <digest> [--note <text>]
nigel task reject <id> <gate> --digest <digest> [--note <text>]
nigel task signal <id> <gate> --digest <digest> --payload <json>
nigel task move <id> <stage> [--comment <text>]
nigel task retry <id>
nigel task result <id> <stage> --json <result>
nigel task cancel <id>
nigel task verify <id>
nigel task erase <id> <cursor> --reason <text>
```

`<id>` is the id of a task or its short form, `<project>#<number>`. `nigel task verify` checks the hashes of a thread. `nigel task erase` replaces the payload of one event by the removal mark, and `nigel task tail` prints the cursor of each event (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).

## Testing

- The fake harness adapter and a fake sandbox allow end-to-end tests of the control plane without a model.
- Each plug-in interface has a conformance kit, and every shipped plug-in passes it.
- An adapter for a real harness is also tested with recorded sessions. The frames that the harness sent are replayed through the adapter, without a model.
- A change of the version of the protocol library, of a wrapper or of a harness runs the tests under `test/live` for that harness before it is merged (see [AGENTS.md](../../AGENTS.md#tests)). **Why.** A recorded session replays what the older version sent. It cannot show that a new version starts in another mode, loads another file or asks about fewer calls.
- The acceptance path of each milestone runs as an automated test with the fakes, and by hand with real harnesses.
- Every end-to-end test folds the process events of its tasks and compares the outcome with the tables of tasks, runs, gates and questions (see [The event contract](tasks-and-process.md#the-event-contract)).
- A test starts two fresh databases and creates a task in each. The two ids differ.
