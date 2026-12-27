---
title: HTTP API
description: Connect to local nigel, create and inspect tasks, follow live events, answer gates and recover after a lost reply.
---

Does a video still need review? Your application can [find waiting tasks](#get-tasks), [inspect the open gate](#get-tasksidgatesname) and show the reviewer the exact cut before sending a decision.

## Connect to local nigel

Use a running local server on a trusted machine. The default address is `http://127.0.0.1:4646`. If you chose a different port, use it throughout. The routes below have no version prefix. Calls between nigel, the runner and agent tools are private, not application endpoints.

**Treat the token like access to your account.** Anyone who can use it can change projects, start work and approve it. Local commands and agents can access your files and credentials. Use only trusted projects and inputs. The [history](../learn/processes.md#history-and-accountability) identifies the account that started nigel, not individual token holders.

Read `token` from the server’s private data folder (default `~/.nigel`) in your client. Send `Authorization: Bearer <token>` on every request, including streams and downloads. Never put the token in URLs, logs or browser code. Connect directly, without a proxy or redirects.

### `GET /health`

Check the connection before starting a [task](../learn/processes.md#tasks-and-stages). Expect **200** and `{"ok":true}`. This proves the API answers, not that it can start work. Writes can still return **503** `unavailable` during startup.

## Requests and errors

Never compress a POST body. Use UTF-8 JSON with `Content-Type: application/json`, except for file uploads and question skips. An optional `charset=utf-8` is fine. For large bodies you can send `Expect: 100-continue` and wait for permission to upload. A **100** response is not a receipt.

Encode each path segment separately. Replace `:id` with the stable task ID or a project name and task number, for example `video%2342` for `video#42`. Keep the ID for later requests. Names can change and another project can take the old name. Send query parameters only where listed, each at most once.

Expect **200** and JSON unless the entry says otherwise. Ignore extra response fields. On failure read `error.code` for your program and `error.message` for the person. Check `error.field`, `error.details` and `error.problems` when present. **Read `error.committed` even on a refusal**: a late answer can become a comment.

| Status and code | What to do |
| --- | --- |
| 403 `wrong_host` or `wrong_origin` | Use `Host: 127.0.0.1:4646` and omit `Origin` or send the exact local address including `http://`. Use the bound port for both. nigel checks these before the token and grants no cross-origin access. |
| 401 `unauthorized` | Check the bearer header and data folder. A tool credential cannot replace the API token. |
| 400 `invalid_json` or `invalid_cursor` | Check JSON and UTF-8, or use a cursor from this task. |
| 404 `not_found` | Check the route, task ID and whether the resource still exists. |
| 409 | Inspect the task again. See the specific conflict under the operation. |
| 413 `body_too_large` | Count encoded bytes including escapes and whitespace. Allow 32 MiB for definitions, 2 MiB for task JSON, 1 MiB for gate signals and 512 KiB otherwise. |
| 415 `unsupported_media_type` | Check the content type and remove compression. |
| 422 `invalid_input` | Correct missing, unknown or invalid fields. Don’t send `actor`, `owner` or `trust`. nigel determines authorship. |
| 500 `internal` | Stop and investigate the server failure. |
| 503 `capacity_exceeded` | Respect `Retry-After`. Applications, downloads, live streams and long waits have separate limits. |
| 503 `unavailable` or `masking_unavailable` | Check server readiness, storage and access to masking values. |
| 503 `outcome_unknown` | The write may have succeeded. Check the thread before acting again, or follow the steps for [definitions](#post-definitions), which have no thread. Treat a lost or unreadable reply after sending a write the same way. |

Never automatically repeat a write. nigel acts on each one without asking for confirmation, even where the CLI would ask, such as retrying `run_failed:outcome_unknown`. For [task creation](#post-tasks), keep a creation reference before sending so you can recover the original task.

Keep secrets out of requests. nigel masks known values in text and can return `masking.replacements` with the count. It refuses matches in definition files, labels, object keys or uploaded paths and bytes with **422** `secret_in_input`. Masking can miss secrets, including short ones. On **422** `possible_secret`, remove the suspect text. Only for a confirmed false positive, set `keep_possible_secrets` to `true` in the JSON body. This optional boolean applies to writes with content, not verification or skips. It doesn’t disable known-secret checks.

## Projects and tasks

### `POST /definitions`

**Omitted files can disappear from the active definition.** Existing tasks keep their original version, but **a new or shorter [`retention.stream`](./definitions.md#project-file) also applies to them**. It can permanently delete the output and transcripts of ended tasks shortly afterwards.

**Body:** `files`. Optional: `project`, `keep_possible_secrets`.

Apply the full definition of a [project](../learn/processes.md#projects-and-processes). Map relative paths to file text in `files`, including `project.yaml`. Omit `tests/`. To update or rename an existing project, supply its ID or current name in `project`. Otherwise nigel selects or creates the project by the name in `project.yaml`.

The reply gives the stable `project` ID, `name`, `created` (boolean), `renamed_from` on rename, `version`, sorted `changed` paths including deletions and `problems`. Even an unchanged application advances the version. **422** `invalid_definition` leaves the active definition intact. Check `error.problems` for each `level`, `code`, `path` and `message`, plus `file`, `line`, `column` and `hint` when available.

After a lost reply, ask anyone else who applies definitions whether they have since applied or renamed this project or used its name. The API can’t show who applied a definition, and sending your files again replaces theirs. Repeat the request unchanged only once you know nobody has. If the first one succeeded, this only advances the version again. When renaming by the old name, **404** `not_found` means no project has that name now: either the rename succeeded or the name was wrong.

### `POST /tasks`

**Creating a [task](../learn/processes.md#tasks-and-stages) can start work immediately.**

**Body:** `project`, `title`. Optional: `body`, `labels`, `start`, `needs`, `creation_ref`, `keep_possible_secrets`.

Send `project` (ID or current name) and `title` (up to 1 KiB). Optional fields:

- `body`: text up to 256 KiB, empty by default.
- `labels`: up to 100 strings of up to 256 bytes each, default `[]`.
- `start`: a permitted starting stage. Omit to use the project default.
- `needs`: up to 100 task IDs or short references in the same project, counting duplicates, default `[]`. Unfinished dependencies block the task. For a new task, unknown or cancelled dependencies give **422**. A matching replay still returns **200** if a dependency was cancelled after creation.
- `creation_ref`: a fresh lowercase UUID v4. Save it with the request, using the stable project ID and dependency IDs from the start.

For example, use a trusted test project that needs only a title. Have your HTTP client fill in the token, the project ID from [applying the definition](#post-definitions) and a fresh UUID in place of the sample. Let the client set the content length.

```http
POST /tasks HTTP/1.1
Host: 127.0.0.1:4646
Authorization: Bearer <token>
Content-Type: application/json

{
  "project": "<project ID>",
  "title": "Review the cut",
  "creation_ref": "b5745889-1076-485c-b1d2-e82abdf0ae14"
}
```

| Outcome | Reply |
| --- | --- |
| New task | **201** with `id`, project task `number` and `replayed: false` |
| Same project, reference and input | **200** with the original `id`, `number` and `replayed: true`. No new work starts. |
| Different input for that reference | **409** `creation_conflict` |
| Creation or input file content removed | **409** `creation_input_removed` for that reference |

After a lost reply, repeat only with the original project ID, reference and input, including label order, whether you supplied `start`, and file paths, order and bytes. nigel compares masked input, so changed secrets can affect replay. Without that ID and reference, reconcile by hand. Sending again by name could create a second task.

**Upload:** `task`, `files`.

With files, change the content type to `application/vnd.nigel.task`. Send a four-byte unsigned big-endian length, that many bytes of UTF-8 JSON, then each file’s raw bytes in order with nothing extra. The JSON contains `task` (the request above) and `files` (a nonempty array of objects with `path` and integer byte `size`). Only the JSON counts towards 2 MiB. Plain JSON creation takes no file list.

Use distinct relative paths within the [file limits](./configuration.md#time-and-file-limits). Separate components with `/`. Avoid drive prefixes, backslashes, control characters, empty components, `.` and `..`. A file can’t also be a directory. Bad paths or byte counts give **422** `invalid_input`. Look for the files under stage `@input`.

### `GET /tasks`

**Query:** optional `project`, `state`.

Find recent [tasks](../learn/processes.md#tasks-and-stages). Filter by `project` (current name) or `state`, or both. States are `open`, `blocked`, `waiting`, `needs_decision`, `finished` and `cancelled`. An unknown project matches nothing.

The `tasks` array holds up to 20 matches, newest first by creation time, then descending ID. Each row has `id`, `reference`, `title`, `state` and `stage` (`null` before entry). An older task can fall outside this list even if it just changed.

### `GET /tasks/:id`

Inspect one [task and its stages](../learn/processes.md#tasks-and-stages) before acting. The snapshot includes:

| Fields | What to read |
| --- | --- |
| `id`, `number`, `project`, `project_name`, `definition_version`, `title`, `labels` | Stable IDs, current name and pinned version. Read the event at `created_cursor` for the body. |
| `state`, `reason`, `stage`, `visits`, `needs` | Reason and stage can be null. Visits count entries by stage. Dependencies list ID, state and optional reference. `failure` appears for a retryable failure. |
| `questions`, `gates` | Open questions give `number`, `run`, `text` and `asked` (names or null). Gates give `gate`, `entry`, `kind`, `role`, `digest`, `subject` (stage and optional field, or null), `removed` and `file_count`. |
| `run`, `queued_run` | Current run or null. Look for `id`, `stage`, `entry`, `kind`, `agent` (null for an action), `state` and `attempt` (null before the first attempt). For a queued run, `queued_run` gives its ID and `waits_for_place` (boolean or null if unknown). Otherwise it’s null. |
| `results`, `removed_results`, `files` | Current [result sources](#get-tasksidresultsstage), stage names with removed results and current file versions. Each file gives `path`, `stage`, `trust`, `cursor`, `digest` and byte `size`. |
| `used`, `time_limit_ms`, `provisional` | Compare `active_ms` with the limit (null if unset). `tokens` lists model, kind and count (large counts as decimal strings). `cost_usd` can be null. `complete`, `partial` and `unknown` count ended agent attempts by usage coverage. A live attempt’s `run`, `attempt`, `active_ms` and `usage` appear separately, or null. |
| `steering` | Counts `outstanding` and `unconfirmed_at_attempt_end`. Each entry in `messages` gives `run`, `id`, `kind`, source `events`, `state` and, for delivery, `way`. |
| `head`, `stream_cursor` | Save the [head](#history-and-live-updates) for verification. Follow live events after the stream cursor, which can include later output. |

### `GET /tasks/:id/wait`

**Query:** optional `timeout`.

Wait for a [task](../learn/processes.md#tasks-and-stages) to finish, be cancelled or need input. Set `timeout` to a whole number of milliseconds from 0 to 30000 (default 0 for one observation). Only `open` and `blocked` can wait. Expiry still returns **200** with the last `state`, `reason` and `head`. When waiting for input, `waits_for` lists gate names in `gates` and question numbers in `questions`.

### `GET /tasks/:id/results/:stage`

Use the stage name to get the current [result](../learn/processes.md#results-and-artifacts). The reply includes `value` with its original keys, `stage`, producing `visit`, event `cursor` and `type`. A `run.ended` source adds `run`, `by_hand` and, for actions, `verdict` with `ok` and `exit_code`. A `gate.answered` source adds `gate`. The producing visit need not be the latest visit.

An unknown stage gives **422** `invalid_input`, no result gives **404** `result_not_found` and a removed result gives **409** `result_removed`. Don’t substitute an older value.

## History and live updates

A cursor identifies a place in one thread. Keep it as an opaque string. Don’t increment it or assume there are no gaps. A **head** contains `task`, `cursor` and `hash` for the latest process event. A change receipt gives the initiating event’s `cursor` and the resulting `head`, which can already be further along.

### `GET /tasks/:id/events`

Read [history](../learn/processes.md#history-and-accountability) oldest first. Choose one query form:

**Query:** optional `class`, `after`.

Omit parameters for all retained events. Limit the class to `process` or `stream` and start strictly after a cursor if needed.

**Query:** `view`. Optional: `after`, `recent`, `through`.

Set `view=activity` for selected updates and decisions or `view=all` for everything. Don’t combine a view with `class`. Start `after` a cursor or take the last `recent` matches (a nonnegative integer), never both. Optionally bound the read with an inclusive `through` cursor.

Read `events` and, while `has_more` is true, pass `next_cursor` as `after`. Empty pages keep the starting cursor or return null. A page holds at most 500 events or 4 MiB of event JSON, except that a larger first event travels whole. After retention, `retention` gives `stream_events_deleted` and `transcripts_deleted` totals.

Views also return the stable `task` ID, `through` and `actions` (action run IDs among the run endings). Use that ID and the same view and `through` on subsequent pages, dropping `recent`. To switch to live updates after the last page, resume after `through`, even when the view matched nothing.

### `GET /tasks/:id/events/:cursor`

Read a single retained [event](../learn/processes.md#history-and-accountability). Expect `task`, `cursor`, `class`, `type`, version `v`, UTC time `at`, `actor` (kind, ID and optional name), `trust`, `payload`, integrity fields `hash_v`, `payload_hash`, `prev_hash`, `hash` and optional `salt`, `run` and `attempt`. Removed content leaves a mark. Skip unfamiliar types and versions but advance the cursor. A valid cursor with no retained event gives **404** `not_found`.

### `GET /tasks/:id/events/:cursor/reads`

Use the cursor of a [condition](../learn/processes.md#conditions-and-exceptions) evaluation. Each array item gives the `read` name with its `value` at the time, `missing: true` if absent, or neither if the evidence was removed. A removed condition gives `[]`. Other events give **404** `not_found`.

### `GET /tasks/:id/contents/:digest`

Use the digest of stored text referenced by this task’s [history](../learn/processes.md#history-and-accountability). Expect `text/plain`, not JSON. An absent or no longer referenced value gives **404** `not_found`. For a file, use its attachment cursor instead.

### `GET /tasks/:id/events/stream`

**Query:** optional `after`.

**Header:** optional `Last-Event-ID`.

Follow both classes of [event](../learn/processes.md#history-and-accountability) as `text/event-stream`. Start from retained history or supply a cursor in `after` to resume after that event. A nonempty `Last-Event-ID` header takes precedence. An invalid cursor gives **400** `invalid_cursor` before streaming. `HEAD` gives **405**.

Each frame has `id: <cursor>`, then `data: <event JSON>`, then a blank line. Check that the event cursor matches the ID. Ignore idle comments. On disconnect without `event: end`, discard a partial frame, back off and reconnect after the last complete event you processed. Save that checkpoint alongside any effects of processing the event.

Once the task finishes or is cancelled and the runner releases its last attempt, nigel drains the remaining events and sends `event: end` with `data: {}` and no ID. Stop there. Later changes need a new read.

### `POST /tasks/:id/verify`

**Body:** optional `head`.

Check the [thread](../learn/processes.md#history-and-accountability) with `{}` or send `head` containing only a saved `cursor` and `hash`. Use the matching task ID in the path. **200 does not mean the thread verified.**

- `fits: true` gives the `events` count and optional `retention` entries with `run`, `attempt` and `stream_events`.
- `fits: false` identifies the first mismatch by `cursor`, `field` and, when known, `type`. For a missing or mismatched saved head, `field` is `head`.

## Files and decisions

### `GET /tasks/:id/files/:cursor`

Download the [file version](../learn/processes.md#results-and-artifacts) identified by its `artifact.added` cursor. Expect `application/octet-stream`, `Content-Disposition: attachment`, `Cache-Control: private, no-store`, `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`. `HEAD` gives **405**.

Check `Content-Length`, `Content-Digest: sha-256=:<base64>:` and the strong `ETag` `"<task ID>:<cursor>:<lowercase hex digest>"` against the expected version and actual bytes before using the file. If the transfer breaks, discard the partial copy and restart from the beginning. Don’t resume with a byte range.

An unknown or foreign attachment gives **404** `file_not_found`, a removed one **410** `file_removed`, unavailable storage **503** `file_unavailable` and a failed integrity check **500** `file_integrity_error`. After headers, failure can interrupt the stream instead.

### `GET /tasks/:id/gates/:name`

Inspect the open [gate](../learn/processes.md#decisions-and-approvals) by stage name. Check `task`, `gate`, `kind` (`approval` or `signal`), `entry`, `role`, UTC `deadline`, `subject` (null for a signal) and `digest`. The reply can also include `description`, subject `size` in bytes and `salt`. Unknown names give **422** `invalid_input`. A closed gate gives **409** `not_open` and a removed subject **409** `subject_removed`.

For a file approval, match the entry and digest to the task snapshot. Only a positive `file_count` binds files. Check that `subject.files` has exactly that many versions, download each by its cursor and check the same opening is still current. A result can contain a field named `files` without binding any file.

Both gate writes take the inspected digest. Optional `board` is `api` (default) or `cli`. Optional `shown` is `none` (default) or `client`. These describe your client, not proof of review. Success returns a change receipt for `gate.answered`. On **409** `digest_missing`, `digest_mismatch`, `subject_removed` or `not_open`, check `error.committed` for `type: "gate.refused"` and a cursor, or `counted: true` for a repeat. Neither answers the gate. `subject_removed` also expires it, so the task then needs a decision. Never fetch a new digest and automatically resubmit.

### `POST /tasks/:id/gates/:name/decision`

**Approval can release the work.** Inside a loop, a rejection, or an approval that fails the gate’s [`passes`](./definitions.md#stages) condition, can start another round and repeat changes outside nigel.

**Body:** `digest`, `decision`. Optional: `note`, `board`, `shown`, `keep_possible_secrets`.

Send the reviewer’s [decision](../learn/processes.md#decisions-and-approvals) as `approved` or `rejected`, with the [inspected digest](#get-tasksidgatesname) and optionally a text note up to 64 KiB. Ask for a fresh decision if the opening changed.

### `POST /tasks/:id/gates/:name/signal`

**An accepted payload closes the signal gate and can start the next stage immediately.** nigel doesn’t check that it fits the gate: even `false` or `null` counts as an answer. If the payload fails the gate’s [`passes`](./definitions.md#stages) condition inside a loop, another round can start and repeat changes outside nigel.

**Body:** `digest`, `payload`. Optional: `board`, `shown`, `keep_possible_secrets`.

For a [gate](../learn/processes.md#decisions-and-approvals) waiting for data, send the [inspected digest](#get-tasksidgatesname) and a JSON payload (up to 256 KiB in canonical form). The result wraps the value under `payload`. Sending the wrong answer kind gives **422** `invalid_input`.

## Questions and instructions

Use nonblank `text` up to 64 KiB. A successful write doesn’t prove the agent saw it. Look for `steering.delivered` in the thread. Answering, skipping or commenting on an ended task gives **409** `task_ended`.

### `POST /tasks/:id/questions/:number/answer`

**Answering a run’s last open question can resume work immediately or start the agent from the beginning**, repeating changes it already made outside nigel. It can start over when the run is `paused`, for example after nigel restarts, or pauses before the answer arrives.

**Body:** `text`. Optional: `keep_possible_secrets`.

Use the positive question number from the task and send `text` to answer the [agent](../learn/processes.md#people-agents-and-actions). Success gives a change receipt. An unknown question gives **422** `invalid_input`. On **409** `not_open`, `error.details` gives `state` (`answered`, `skipped` or `closed`) and sometimes `by`. If nigel saved your answer as a comment, `error.committed` gives `type: "comment.added"`, `cursor` and `destination`. Don’t send it again.

### `POST /tasks/:id/questions/:number/skip`

**Skipping leaves the choice to the agent.** If this is the run’s last open question, work can resume immediately or [start from the beginning](#post-tasksidquestionsnumberanswer).

Close the [agent’s](../learn/processes.md#people-agents-and-actions) numbered question without answering. Send **no body**, not even `{}`. Expect a change receipt or the same question errors as for an answer. A late skip adds no comment.

### `POST /tasks/:id/comments`

**Body:** `text`. Optional: `keep_possible_secrets`.

Send `text` to add a comment to the [thread](../learn/processes.md#history-and-accountability) without closing a question. Read `cursor` and `destination`: `run` means queued for a live run, `thread` means saved for later reading.

### `POST /tasks/:id/redirect`

**A redirect requests an interruption, skips open questions and can discard a pending result.** The receipt doesn’t prove that the agent or its background work stopped. If you [remove the instruction](#post-tasksidremove-payload) before the runner receives it, the original attempt can still submit a result.

**A redirect can start the agent from the beginning**, repeating changes it already made outside nigel. Check `run.state` first. A `paused` run needs a new attempt. So does a working Claude Code agent when the runner handles the redirect, because it can’t interrupt the turn. A `waiting` run usually continues, but can start over if it is still finishing its turn or pauses first. If the run or task has reached a limit, the run can fail instead.

**A new attempt loses files that exist only in the previous workspace.** Before redirecting, check `files` in the [task snapshot](#get-tasksid) to see what the agent has already attached.

**Body:** `run`, `text`. Optional: `keep_possible_secrets`.

Send an [agent](../learn/processes.md#people-agents-and-actions) a new instruction. Use the inspected `run.id`. Expect a change receipt. A new attempt of the same run still matches. **409** `stale_run` means a replacement run, `no_live_run` means no running, waiting or paused agent. Inspect again before redirecting.

## Recovery and removal

Check the task first. Successful writes below return a change receipt. A state that disallows a move, manual result, time change or cancellation gives **409** `invalid_state`.

Make every `comment` below nonblank and at most 64 KiB, or nigel refuses the whole request with **422** `invalid_input`. Leave out an optional one if you have nothing to say.

### `POST /tasks/:id/retry`

**A retry can repeat effects outside nigel.** Check what the previous attempt did before retrying. If the reply has no `run`, nigel can still start one later, so don’t also do the work by hand.

**Body:** `failure`. Optional: `comment`, `keep_possible_secrets`.

When a [task needs a decision](../learn/processes.md#conditions-and-exceptions) for `run_failed:*` or `engine_fault`, send the task snapshot’s `failure` cursor. Only a newly queued run adds `run` to the reply. An engine fault can instead restart a background action. **409** `stale_retry` means the failure no longer awaits retry. Check for a different failure, even if the reason looks identical.

### `POST /tasks/:id/raise`

**Raising the limit can repeat changes outside nigel.** Wait for the task to stop at its time limit (`budget_time`), then check what the stage already did. A run in progress keeps its old limit, whether you raise or lower the total. If the run fails at the old task limit and the new budget has time left, nigel can restart the stage **without asking**, even for an action that isn’t [`repeatable`](./definitions.md#actions-and-agent-stages).

**Body:** `duration_ms`. Optional: `comment`, `keep_possible_secrets`.

Set the **whole** active time limit for the [task](../learn/processes.md#tasks-and-stages), in integer milliseconds above time already used. Read `budget.old_ms` (null if previously unlimited), `budget.new_ms` and `budget.active_ms`.

### `POST /tasks/:id/move`

**A move can bypass a [gate](../learn/processes.md#decisions-and-approvals) or repeat work, including changes outside nigel.** It enters the target stage without checking its [`when`](./definitions.md#stages) condition. Once a blocked task has stopped for a decision, a move no longer waits for the tasks it needs.

The move closes open questions and gates and ends live runs. Their submitted results stay in the thread but can’t advance the stage. Files not yet attached to the task are lost. Later stages can still use files already attached.

Ending an active attempt can interrupt setup in other projects and block new work across the deployment until nigel [confirms termination or you accept the risk](#get-tasksidrecovery). Commands already running elsewhere can continue.

**Body:** `stage`. Optional: `comment` unless closing a gate, `keep_possible_secrets`.

For a task that isn’t blocked, finished or cancelled, send the target `stage`. Include a nonblank `comment` explaining why if the move closes an open gate. The receipt identifies `task.moved`.

### `POST /tasks/:id/result`

**A manual [result](../learn/processes.md#results-and-artifacts) can advance the task without rerunning the failed stage** or start another round of a loop. It can’t supply files: if the stage declares [file artifacts](./definitions.md#files-and-artifacts), the task stops for `file_fault` and can’t be retried.

**Body:** `stage`, `result`, `comment`. Optional: `keep_possible_secrets`.

When the task needs a decision for `run_failed:*`, send the failed `stage`, a nonblank `comment` explaining the source and a `result` of up to 256 KiB in canonical form for that stage:

- **Agent:** Send a value that matches the stage’s result schema, or `{}` if it declares none.
- **Action:** Send an object with a boolean `ok` and a safe integer `exit_code`, even without a result schema. When `ok` is `true`, the other fields must match the declared schema, if any. When `ok` is `false`, nigel skips that schema check.

An invalid result gives **422** `invalid_input`. On success, check the new `run` ID and `run.ended` cursor.

### `POST /tasks/:id/cancel`

**Cancellation ends the task for good.** It doesn’t undo outside effects or prove all local work stopped. A live run’s submitted result remains in the thread but can’t advance the stage. The task keeps attached files and loses any not yet attached. Blocked tasks that need this one stop for a decision.

As with a [move](#post-tasksidmove), cancelling an active attempt can interrupt setup in other projects and block new work across the deployment until nigel [confirms termination or you accept the risk](#get-tasksidrecovery).

**Body:** optional `comment`, `keep_possible_secrets`.

End the [task](../learn/processes.md#tasks-and-stages) with `{}` or a `comment`. The receipt identifies `task.cancelled`.

### `GET /tasks/:id/recovery`

Check local work even after a [task](../learn/processes.md#tasks-and-stages) ends. The reply gives `task` and `executions` in start order. Each outstanding or inspected attempt has `run`, `attempt`, `scope`, original `policy` (possibly null), `termination_pending` and `cleanup_pending`.

`inspection` gives the latest `cursor`, `evidence`, `outcome` and `risk`. `accepted` gives the decision `cursor`, `by` and `inspection` cursor. Each is null before its event. Read the decision event for the note. A policy alone doesn’t prove that work stopped.

Only a restart inspects processes again. If `termination_pending` stays true and `inspection` is null or its evidence is `occupied`, let running work finish, then restart nigel. **Don’t stop a process based on `occupied`.** The host can reuse a process group number. Check which processes belong to the attempt on the host and leave the hold in place if you’re unsure.

### `POST /tasks/:id/accept-risk`

**The old attempt may still act.** Check local processes and outside effects before accepting that risk for a [task](../learn/processes.md#tasks-and-stages). While any attempt has `termination_pending: true`, nigel blocks new attempts across all projects. Open agent sessions and running commands can still act.

Accepting the last such risk can start queued work beside a process that is still running. If `nigel up` reported `recovery_required`, resolve every hold, then restart nigel. Accepting risk alone won’t start the runner.

**Body:** `inspection`, `note`. Optional: `keep_possible_secrets`.

Send the latest inspection cursor only for `outcome: "needs_person"`, a risk other than `none` and evidence other than `occupied`. Give a nonblank note up to 64 KiB. This records `execution.risk_accepted`. It doesn’t stop processes or finish cleanup. **409** `stale_inspection` includes repeated decisions and occupied process groups. Inspect again instead of forcing acceptance.

### `POST /tasks/:id/remove-payload`

**Removal permanently takes content out of an [event](../learn/processes.md#history-and-accountability).** It can break an approval, prevent creation replay or stop work that needs the content. It leaves structure and a removal mark. Revoke exposed credentials at their source.

Removing a comment, answer or redirect prevents nigel from offering that text again. It can’t recall a copy already with the runner. The agent may still receive it even if `steering` shows `removed` and you see no delivery confirmation.

**Body:** `cursor`, `reason`. Optional: `keep_possible_secrets`.

Send the event `cursor` and a nonblank `reason` up to 64 KiB. The `payload.removed` receipt includes `removed: true`, `emptied` copies, `deleted` (contents count and transcript references), `prompts`, reader `runs` and `same` (other events holding equal content by cursor and type). An absent event gives **404** `unknown_event`, a repeat **409** `already_removed`.
