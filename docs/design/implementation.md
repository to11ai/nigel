# Implementation

This document records the choices for milestone 0.1. A choice changes here first and then in the code. Rules for writing code are in [AGENTS.md](../../AGENTS.md).

## API and CLI

- **HTTP API:** webhook endpoints for connector instances; tasks (create, list, read, cancel, move); threads (history from a cursor, live stream); comments, answers and approvals; runs; definitions (validate, apply); connector instances; users, tokens and secrets.
- **Runner protocol:** claim, heartbeat, append events, deliver steering messages, finish, release. Every call after the claim names the attempt, and the engine refuses it when the attempt does not hold the lease.
- **CLI:** start the control plane, start a runner, start everything locally, set up a connector, validate and apply a definition, work with tasks (list, show, tail, comment, answer, approve, redirect, stop, cancel, move), and store skills.
- **Replies say what happened.** The reply to a comment says whether a running agent gets it or whether the next run reads it. The thread records when the agent got it.
- **Reading a thread.** A client reads from a position, in pages of a fixed maximum size, and follows the live stream from the last position it saw. It skips an event type that it does not know and still moves its position, so an older client works with a newer server.
- **Writes are safe to repeat (from 0.2).** Every write carries a command id. The engine stores the reply under that id in the same transaction as the change, and a repeated command gets the stored reply. A connector derives the id from the outside event, so a webhook or a click that arrives twice changes nothing.

## Layout

Node.js 24 or later runs the TypeScript source directly, and so does Bun. Bun is the package manager. nigel is one package for now; it is split into packages when the plug-in kits are published.

```
schemas/v0/         published JSON Schemas for the definition files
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
- The relay and the proxy come with 0.3.

## States and events

```ts
type TaskState = 'open' | 'blocked' | 'waiting' | 'needs_decision' | 'finished' | 'cancelled'
type RunState = 'queued' | 'running' | 'waiting' | 'paused' | 'succeeded' | 'failed' | 'cancelled'
type GateState = 'open' | 'approved' | 'rejected' | 'received' | 'expired'
type QuestionState = 'open' | 'answered' | 'skipped'

// who caused an event
interface Actor { kind: 'user' | 'agent' | 'engine' | 'runner'; id: string; name?: string }

type EventType =
  | 'task.created' | 'task.blocked' | 'task.unblocked' | 'task.moved' | 'task.needs_decision' | 'task.finished' | 'task.cancelled'
  | 'stage.entered' | 'transition.evaluated'
  | 'run.queued' | 'run.started' | 'run.lease_expired' | 'run.released' | 'run.retried' | 'run.ended'
  | 'setup.output' | 'action.output' | 'agent.message' | 'tool.call' | 'usage'
  | 'permission.decided' | 'skill.skipped' | 'steering.delivered'
  | 'update.posted' | 'question.asked' | 'question.answered' | 'question.skipped' | 'answer.refused'
  | 'comment.added' | 'redirect.requested' | 'result.submitted' | 'result.rejected' | 'artifact.added' | 'follow_up.added'
  | 'gate.opened' | 'gate.decided' | 'gate.refused' | 'gate.expired'

// why a task needs a decision
type DecisionReason =
  | 'no_transition' | 'max_visits' | 'expression_error' | 'gate_expired' | 'budget_time' | 'needed_task_cancelled'
  | `run_failed:${string}`   // the run's own reason: no_result, result_invalid, setup_failed, setup_timeout, harness_silent, could_not_run, runner_lost, outcome_unknown, budget_time, timeout, …
```

An expression that fails to evaluate puts the task into `needs_decision`. It is never read as false.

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
| Output of one run | 1 MB, then cut |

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
```

## Testing

- The fake harness adapter and a fake sandbox allow end-to-end tests of the control plane without a model.
- Each plug-in interface has a conformance kit, and every shipped plug-in passes it.
- An adapter for a real harness is also tested with recorded sessions. The frames that the harness sent are replayed through the adapter, without a model.
- The acceptance path of each milestone runs as an automated test with the fakes, and by hand with real harnesses.
