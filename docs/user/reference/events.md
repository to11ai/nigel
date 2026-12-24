---
title: Events and permissions
description: Look up task events, distinguish a rejection from a refusal and check what an actor or a tool decision proves on a local machine.
---

Did the reviewer reject a cut, or did nigel refuse an answer for an older cut? In the [task’s thread](../learn/processes.md#history-and-accountability), a rejection is a `gate.answered` event. A `gate.refused` event never counts as a decision.

## Read an event

With the local API running and access to the task, read `GET /tasks/:id/events` or use the [command in Learn](../learn/processes.md#history-and-accountability). The API returns pages, oldest first. The command prints one JSON event per line. Look at `class` to distinguish [process events](#process-events) from [stream events](#stream-events).

- Keep the `task` ID and the last `cursor` you processed. Pass that cursor back as `after` to resume. Don’t parse it, fill in gaps or sort by `at`: events can share a timestamp. Use `run` and `attempt` together when present to identify one attempt at a stage.
- Look up `type` and `v` together in the tables below. `v` selects the [JSON Schema for the payload](https://github.com/to11ai/nigel/tree/main/packages/engine/schemas/events), for example `gate.answered.v1.json`. It isn’t the definition version or the hash version (`hash_v`). Skip unfamiliar types or versions but advance the cursor. Display an unfamiliar actor kind as unknown.
- Check for `payload.removed` before reading the original fields. This mark gives `at`, `by` and the `cursor` of the removal event. Removal doesn’t recall copies that already left nigel.

The contract is the event you can read, not a database row, a raw transcript or a workspace path. A verification head identifies the latest **process** event, not necessarily the last output. Keep the head outside nigel to check later that the thread still includes it. A consistent thread doesn’t prove the original claims were true.

## Actors and trust

nigel sets `actor` to identify who caused an event. Read `actor.id` and, when present, `actor.name`. Read `trust` separately: it describes the source of the text, not who can act or whether the text is true.

| Field | Value | Meaning |
| --- | --- | --- |
| `actor.kind` | `user` | The local account that started nigel. |
| `actor.kind` | `engine` | nigel applied a process rule or performed background work. |
| `actor.kind` | `agent` | The [agent](../learn/processes.md#people-agents-and-actions) named in the stage. |
| `actor.kind` | `runner` | The process that claimed and executed work. |
| `actor.kind` | `service`, `outside` | Readers recognise these names for services and outside accounts. Neither is a separate login on the local API. |
| `trust` | `person` | Text attributed to the authenticated user. |
| `trust` | `agent` | Agent or harness text, even when it quotes a person. The harness is the program that runs the agent. |
| `trust` | `external` | Command output and other text without higher attribution. This is the default. |

## Local permissions

**Keep the API token private.** Anyone who can use it acts as the local owner across projects. They can read tasks and files, apply definitions, start tasks, comment, answer or skip questions, redirect an agent, decide gates and send signals. They can also move, retry or cancel work, raise time limits, supply a result by hand, accept execution risk and remove content when the task allows it.

An agent’s engine tools don’t include gate decisions. Their token doesn’t work on the local API. But local commands and agents run as your operating system user. They can reach your files and credentials, including the API token. Use only trusted projects and inputs.

The API checks the host and any origin before authentication. A mismatch gives HTTP 403 (`wrong_host` or `wrong_origin`). A missing or wrong bearer token gives 401 `unauthorized`. Trying to set `actor`, `trust` or `role` on a gate decision gives 422 `invalid_input`. These failures don’t add task events.

### Gate decisions and refusals

The `role` in a [gate](../learn/processes.md#decisions-and-approvals) event is what the definition requires, not proof of separate reviewers. The local owner can answer either role, even on a task they created. Separate team permissions are planned. [Offline cases](../guides/add-an-approval.md) simulate answers, not identity checks.

| Field | Value | What to check |
| --- | --- | --- |
| `role` | `approver`, `owner` | An approval names a role in `who`. A signal gate without `who` records `owner`. |
| `reason` | `digest_missing` | The answer didn’t identify an opening. Inspect the gate before deciding. |
| `reason` | `digest_mismatch` | The supplied digest doesn’t match. Review the current opening and decide again. Never substitute a fresh digest automatically. |
| `reason` | `not_open` | There’s no open gate to answer. Check the thread for an earlier decision, expiry or closure. |
| `reason` | `subject_removed` | The subject is no longer available. The gate expires without a decision. |

For a refused submission (409), inspect `error.committed`. The first refusal for that user, gate and entry gives a `gate.refused` cursor. A repeat can give `counted: true` without a new cursor, even if the reason changed. A later closing event includes the counts in `refusals`.

On success, read the returned `cursor` for `gate.answered`. The resulting `head` can already point further ahead. `board` and `shown` report what the client declared, not what a person inspected. If the reply is lost, read the history before acting again.

### Tool permissions

For a request from an [agent’s harness](../learn/processes.md#people-agents-and-actions), `permission.decided` has actor kind `runner` but trust `agent`: the harness supplied the text. The decision isn’t evidence that a tool ran. Check `tool.call` separately for reported activity.

| Field | Values | Meaning |
| --- | --- | --- |
| `kind` | `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `other` | The kind of operation the harness reported. A rule can use `*` for all kinds. |
| `permissions.decision` | `allow`, `deny`, `ask` | The agent file’s rule. Today `ask` means deny, with an `ask_is_deny` warning at validation. It doesn’t ask a person. |
| `decision` | `allow`, `deny` | The runner’s answer. `rule`, when present, gives the position of the matching rule, counting from 1. |

The first rule matching both the kind and the whole `subject` wins. In `match`, only `*` is a wildcard. For `edit`, `workspace: true` matches one exact relative path or its absolute spelling in this workspace. Matching uses the original text, before masking or shortening. It doesn’t resolve links.

An unmatched request defaults to allow. When the runner has a checked list of tools but can’t identify the request’s source, it denies without a rule number. Rules only answer requests the harness makes. They don’t isolate local work or stop a command from doing the same thing another way.

## Process events

These events record or explain changes to a task. They survive retention, though their content can be removed.

### Tasks and stages

Follow [the stages of a task](../learn/processes.md#tasks-and-stages) by stage name and entry number. A loop counts rounds separately within each entry.

| Type | v | What happened |
| --- | --- | --- |
| `task.created` | 1 | The task started with the recorded definition snapshot, inputs, dependencies and starting stage. |
| `task.blocked` | 1 | Other tasks in `needs` haven’t finished. |
| `task.unblocked` | 1 | All required tasks finished. |
| `stage.entered` | 1 | The task entered the stage. `entry` counts visits from 1. |
| `stage.skipped` | 1 | The task skipped the stage without entering it. |
| `loop.round_started` | 1 | The loop began another round, starting at 1. |
| `condition.evaluated` | 1 | Check the expression, what it read and its value or fault. A fault isn’t false. This also records a failed `with` expression. |
| `stage.passed` | 1 | This entry passed. |
| `stage.not_passed` | 1 | This entry didn’t pass. A loop may repeat the work. |
| `task.needs_decision` | 1 | The task stopped for a person. Check `reason` and the stage if present. |
| `task.moved` | 1 | The owner chose where to continue. Check for unfinished dependencies and closed gates or questions. |
| `task.retried` | 1 | The owner requested another run for a failed one. `run` in the payload names the failed run. |
| `task.cancelled` | 1 | The owner cancelled the task. This doesn’t undo outside work. |
| `task.finished` | 1 | The task reached the end of its process. |

### Gates and questions

For a [gate](../learn/processes.md#decisions-and-approvals), match the opening and answer by `digest`, not just the stage name. For a question from an agent, match `number` within the task.

| Type | v | What happened |
| --- | --- | --- |
| `gate.opened` | 1 | An approval or signal gate opened. Check the entry, role, deadline and digest. `files` lists any bound attachment cursors. |
| `gate.answered` | 1 | The gate accepted `approved` or `rejected` for an approval, or `received` for a signal payload. |
| `gate.refused` | 1 | An attempted answer didn’t count. Read `reason`. |
| `gate.expired` | 1 | Time ran out or the subject was removed. |
| `gate.closed` | 1 | A move or cancellation closed the gate without an answer. |
| `question.asked` | 1 | The agent asked a question, optionally addressing people in `to`. |
| `question.answered` | 1 | A person answered the open question. |
| `question.skipped` | 1 | A person, redirect, result or end of a run caused the skip. Check `reason`. |
| `answer.refused` | 1 | The question was no longer open. A late answer can still appear as a comment. |
| `comment.added` | 1 | The thread received a comment. Even “approved” in a comment closes nothing. |
| `redirect.requested` | 1 | An owner sent a new instruction. `result_dropped` tells you if it displaced a result. |
| `steering.delivered` | 1 | The runner confirmed delivery of messages to the session. This doesn’t prove the agent followed them. |

### Runs and results

A **run** executes one [agent or action stage](../learn/processes.md#people-agents-and-actions). A **runner** claims the run for one attempt. The same run can need another attempt.

| Type | v | What happened |
| --- | --- | --- |
| `run.queued` | 1 | The stage needs a run. `kind` distinguishes an agent from an action. |
| `run.started` | 1 | A runner claimed an attempt. File selection in `handoff` doesn’t prove anyone opened the files. |
| `run.spec` | 1 | The attempt got its instructions or command, inputs and limits. |
| `run.tools` | 1 | The runner reported the tool servers and tools for the attempt. Listing a tool doesn’t authorise a call. |
| `permission.decided` | 1 | The runner decided whether to allow a [tool request](#tool-permissions). |
| `session.compacted` | 1 | The agent’s runtime shortened its context. A summary is optional. |
| `update.posted` | 1 | The agent reported progress. |
| `memory.recorded` | 1 | The agent left text for later stages. `replaces` points to an earlier memory under the same key. |
| `follow_up.added` | 1 | The agent recorded work left out of the task. This doesn’t start another task. |
| `artifact.added` | 1 | The task gained a [link, document or file](../learn/processes.md#results-and-artifacts). For a file, the event cursor identifies the version. |
| `result.rejected` | 1 | The result didn’t fit. Check the paths and messages in `errors`. |
| `result.submitted` | 1 | The run received a valid result. `by_hand` marks one supplied by the owner. |
| `run.paused` | 1 | The attempt ended while waiting for answers. The run can resume in another attempt. |
| `run.released` | 1 | The runner gave the run back. |
| `run.lease_expired` | 1 | The attempt lost its runner or missed its deadline. Read `outcome` before assuming a retry. |
| `run.retried` | 1 | The attempt couldn’t run. `next_try` gives the earliest time for another attempt. |
| `run.ended` | 1 | The run succeeded, failed or was cancelled. Success means nigel took a result, not that the stage passed. |
| `run.over` | 1 | The runner no longer holds an attempt that had already ended. This doesn’t prove all local work stopped. |

### Recovery and history

Check these events when [work stops unexpectedly](../learn/processes.md#conditions-and-exceptions) or some evidence is missing.

| Type | v | What happened |
| --- | --- | --- |
| `budget.raised` | 1 | The owner set a new total active time limit, not an extra allowance. |
| `execution.inspected` | 1 | nigel checked local execution. Read the evidence, outcome and remaining risk. |
| `execution.risk_accepted` | 1 | The owner accepted the risk for one inspection. This isn’t a verified stop. |
| `background.failed` | 1 | A background action ran out of attempts. Check its kind and fault. |
| `background.armed` | 1 | The owner enabled another attempt at failed background work. |
| `payload.removed` | 1 | The owner removed content. The payload identifies the target cursor and the structure that remains in `kept`. |
| `retention.applied` | 1 | nigel recorded how many stream events and transcripts it discarded after the task ended. |

### Simulated helpers

The [agent](../learn/processes.md#people-agents-and-actions) remains the actor. The schemas support these events in tests. They don’t mean a local agent can launch helpers.

| Type | v | What happened |
| --- | --- | --- |
| `sub_agent.started` | 1 | A helper started. `execution` identifies it within this attempt and `parent` identifies its caller. |
| `sub_agent.finished` | 1 | The helper finished. |
| `sub_agent.failed` | 1 | The helper failed. |
| `sub_agent.cancelled` | 1 | The helper was cancelled. |

## Stream events

These events report output from an attempt. They can disappear from the [thread](../learn/processes.md#history-and-accountability) after retention. Missing output doesn’t mean nothing happened.

| Type | v | What happened |
| --- | --- | --- |
| `setup.output` | 1 | A setup or start command wrote output, or the runner marked omitted bytes. |
| `action.output` | 1 | An action wrote output, or the runner marked omitted bytes. |
| `agent.message` | 1 | The agent produced a message. This isn’t a submitted result. |
| `tool.call` | 1 | The runtime reported a call as started, completed or failed. Match `id` within the session. |
| `usage` | 1 | The runtime reported usage. Tokens are increments, cost is cumulative and missing values aren’t zeros. |
| `harness.notice` | 1 | The runtime or runner reported information about the session. |
