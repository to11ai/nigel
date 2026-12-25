# HTTP API and client

From 0.1-alpha the CLI and scripts use the [authenticated local API](implementation.md#the-api-and-the-data-folder-in-01) to run a task and verify its thread. This is the control plane's contract for people. A runner and its engine tools use [separate interfaces](implementation.md#api-and-cli).

## Alpha routes

`:id` accepts a task id or the short form `<project>#<number>`. Encode each path segment, including `#` as `%23`. Resolve the task before reading or changing it. The control plane sets the actor from the authenticated local user and attributes that user's text to a person. The API applies the [masking rules](../internals/agent-access.md#who-gets-a-secret) before passing content to the engine.

| Method and path | Input and reply |
| --- | --- |
| `GET /health` | Local health only |
| `POST /definitions` | `files` maps relative paths to text. Optional `project` selects an existing project. Return the stable id `project`, current `name`, `created` (boolean), `renamed_from` only on rename, `version`, `problems` and sorted `changed` paths, including deletions. On 422 `invalid_definition` keep the active definition. |
| `POST /tasks` | `project`, `title` and optional `body`, `labels`, `start`, `needs`, `creation_ref`. See [creation and replay](#creation-references). |
| `GET /tasks` | [Recent tasks](#task-inspection) across all projects. [Filters](#local-administration) start in 0.1. |
| `GET /tasks/:id` | [Current snapshot](#task-inspection) with a verification head and stream cursor |
| `GET /tasks/:id/results/:stage` | Current result and source |
| `GET /tasks/:id/events` | [Historical page](#reading-events) by class or activity view |
| `GET /tasks/:id/events/:cursor/reads` | Values read by one condition |
| `GET /tasks/:id/events/stream` | [Live events](#live-reads-and-waits) after the selected cursor |
| `GET /tasks/:id/events/:cursor` | One retained event |
| `GET /tasks/:id/contents/:digest` | `text/plain` only for content still referenced by this task, otherwise 404 `not_found` |
| `GET /tasks/:id/files/:cursor` | [One immutable attachment](#downloading-a-file-version) |
| `POST /tasks/:id/verify` | Optional `head` with `cursor` and `hash`. Return the verification verdict. |
| `GET /tasks/:id/wait` | Optional `timeout` in milliseconds. Return `state`, `reason`, `head` and, while waiting, `waits_for` with `gates` and `questions`. |
| `POST /tasks/:id/questions/:number/answer` | `text`. A [late answer](#errors-and-refusals) can become a comment. |
| `POST /tasks/:id/questions/:number/skip` | No body. Close the question without an answer. |
| `POST /tasks/:id/comments` | `text`. Return the comment cursor and destination. |
| `POST /tasks/:id/redirect` | Require `text` and `run` (the inspected `run.id` from `GET /tasks/:id`). Under the task lock, refuse a replacement with 409 `stale_run` and the absence of a running, waiting or paused agent with 409 `no_live_run`. A new attempt of the same run still matches. |
| `GET /tasks/:id/gates/:name` | [Complete open gate](#gate-inspection-and-answers) |
| `POST /tasks/:id/gates/:name/decision` | Approve or reject the inspected opening. |
| `POST /tasks/:id/gates/:name/signal` | Supply the payload for the inspected opening. |
| `POST /tasks/:id/retry` | Required `failure` cursor, optional `comment`. Include `run` when queued. A retry of an engine fault rearms the background action without a new run. |
| `POST /tasks/:id/raise` | `duration_ms` sets the new task time limit. Optional `comment`. |
| `GET /tasks/:id/recovery` | [Local execution recovery](#local-execution-recovery) for this task, including resolved inspections. No query parameters. |
| `POST /tasks/:id/accept-risk` | Accept the residual execution risk for one `inspection` cursor. Require a nonblank `note`. |
| `POST /tasks/:id/cancel` | Optional `comment`. Cancel the task. |

The engine returns evidence from the transaction that made the change. For a human action, return the initiating event's `cursor` and the resulting process `head` when these can differ. Record an accompanying comment in the same transaction. **Why.** Looking up the newest event after committing could return another person's action.

An answer, skip or redirect returns 200 with `cursor` and `head` (`task`, `cursor`, `hash`), even when both cursors match. A comment returns 200 with `cursor` and `destination`. For each request with `text`, `keep_possible_secrets` is optional. Report [masking](../internals/agent-access.md#who-gets-a-secret) on the reply, or inside `error.committed` for a late answer. A finished or cancelled task refuses an answer, skip or comment with 409 `task_ended`. The client uses the health reply byte limit for these four writes.

Verification returns 200 even when the [thread does not verify](tasks-and-process.md#what-the-thread-proves). `fits: true` gives the event count and any retention report. `fits: false` identifies the first mismatch by cursor, field and event type when known. A missing or mismatched retained head gives `field: "head"` and no type. An incomplete head gives 422 `invalid_input` on `head`. A bad cursor gives 400 `invalid_cursor` on `head` or `after` as applicable.

Send `{}` to verify without a saved head. On success `events` counts the events and `retention`, when present, lists `run`, `attempt` and `stream_events` for each affected attempt. The client [bounds the reply](implementation.md#default-numbers) separately from health and lets the caller interrupt the read. **Why.** Walking the thread can outlast a health check and the retention report grows with the number of attempts.

## Local administration

From 0.1 `GET /tasks` accepts `project` (current name) and `state` (one [task state](implementation.md#states-and-events)). `listTasks({ project, state })` accepts either, both or neither. Apply both filters before taking the newest 20. An unknown project matches nothing. Reject a repeated filter, an empty name or an unknown state with 422 `invalid_input`.

The local owner can make these changes. Each takes optional `keep_possible_secrets` and returns the event `cursor`, resulting `head` and any masking count. A bad field gives 422 `invalid_input`. A move or manual result the task state disallows gives 409 `invalid_state`.

| POST path | Client call and reply |
| --- | --- |
| `/tasks/:id/move` | `move(id, { stage, comment })` returns the `task.moved` cursor. A [move](tasks-and-process.md#the-process) needs a comment only when closing an open gate. |
| `/tasks/:id/result` | `handInResult(id, { stage, result, comment })` requires a nonblank comment and a valid result for the failed stage. Return the new `run` and its `run.ended` cursor so the caller can compare it directly with the current result. |
| `/tasks/:id/remove-payload` | `removePayload(id, { cursor, reason })` requires a nonblank reason within the comment byte limit. Return the `payload.removed` cursor, `removed: true` and the report below. |

The [removal](tasks-and-process.md#what-the-thread-proves) report gives `emptied` copies, `deleted` contents count and transcript references, deleted `prompts`, reader `runs` and `same` (other events holding equal content, by cursor and type). The client uses the inspection reply limit because the report grows with the thread. A malformed or foreign cursor gives 400 `invalid_cursor`, a missing event 404 `unknown_event` and a repeat 409 `already_removed`.

## Local execution recovery

From 0.1-alpha `recovery(id)` returns the stable `task` id and `executions` in start order. One snapshot pairs each outstanding obligation or inspected attempt (`run`, `attempt`) with its `scope`, original `policy` (`null` if unrecorded), `termination_pending` and `cleanup_pending`. The latest `inspection` gives its `cursor`, `evidence`, `outcome` and `risk`. A separate `accepted` gives the decision cursor, who accepted (`by`) and the inspection cursor. Each is `null` before its event. Read the decision event for the retained note. A `verified` policy alone proves no stop.

An ended attempt that still has a holder shows both termination and cleanup pending, even before the runner confirms or its lease expires. A live claim alone is not a recovery obligation.

`acceptRisk(id, { inspection, note })` resolves the run and attempt from that task's event. The [execution decision](../internals/run-lifecycle.md#verify-termination-or-ask-a-person) still checks the latest inspection under lock, even after cancellation. A foreign cursor gives 400 `invalid_cursor`. An inspection that no longer allows acceptance, including an occupied group or a repeat, gives 409 `stale_inspection`. Success returns the `execution.risk_accepted` cursor, head and any masking count. It leaves cleanup and outside effects alone.

## Requests and compatibility

- **The HTTP contract (from 0.1-alpha).** Scripts can use the documented routes directly. Through 0.1 the paths have no version. Keep existing replies compatible when adding fields. The versions of definitions and events are independent of the routes. Introduce a route version only when a breaking change must support clients and servers that upgrade separately.
- **The CLI's client.** The TypeScript client in `src/api` changes with the CLI and has no separate release or compatibility promise. It returns typed Effects and a `Stream` for live events. The server calls the engine through Effect. Hono and `fetch` stay inside the HTTP layer. The CLI checks a definition offline and applies it through the API.
- **Field names.** HTTP fields use `snake_case`. The client's typed schemas translate them to `camelCase`. Keep registered event payloads, user results, signal payloads and definition files unchanged.
- **Requests and replies.** Refuse an unknown request field with 422 `invalid_input` and name the field. This includes a caller's `actor`, `trust` or `owner`. Check the fields of the request around a signal, not the names inside its payload. Pass a missing digest on a decision or signal to the engine so it records the refusal. Clients ignore extra reply fields.
- **A write without a reply (0.1-alpha).** The HTTP client never repeats a write on its own. For a JSON write it waits for `100 Continue` before uploading so that an early refusal can arrive without competing with the upload. Before upload, a disconnect without headers gives `ConnectionError` and an unusable reply gives `ProtocolError`. Once upload starts, a lost or unusable reply means the change may have committed. The client distinguishes this from an explicit refusal. A live read can reconnect from its last cursor.
- **Task creation.** From 0.1-alpha a caller can recover a lost reply with the original project id and [creation reference](#creation-references). Without both, repeating the request can create a second task.
- **Task input.** The engine checks the [limits](implementation.md#default-numbers) for every caller. Count `needs` before looking up references or dropping duplicates. Check the canonical size of the complete `task.created` payload, including resolved ids and generated fields, before appending it. Refuse oversized input without creating a task. **Why.** The store treats an oversized event as a defect.
- **Local health.** In 0.1-alpha authenticated `GET /health` returns only `{ "ok": true }`. It says the API answers. The client calls the loopback port directly, follows no redirect and expects 200 with UTF-8 `application/json` on success. It [bounds the wait and reply bytes](implementation.md#default-numbers), including streamed errors. A timeout before headers gives `ConnectionError`. An oversized or incomplete reply gives `ProtocolError`. `nigel up` warns on standard error when it cannot delete a raw transcript. The structured report of those failures comes with diagnostics in 0.1.
- **Origin.** After checking Host and before checking the bearer token, accept a missing `Origin` or exactly `http://127.0.0.1:<port>` for the bound port. Refuse every other value with 403 `wrong_origin`. Send no cross-origin grants.
- **Control requests (from 0.1-alpha).** Check the Host (403 `wrong_host`) before the token (401 `unauthorized`). For JSON requests require uncompressed UTF-8 JSON (415 `unsupported_media_type` for an unsupported type or encoding). Check the declared length and count bytes as they arrive, even without a length header. Stop at the first byte over the [route limit](implementation.md#default-numbers) with 413 `body_too_large`, before parsing or calling the engine. Malformed JSON or invalid UTF-8 gives 400 `invalid_json` before field checks. Stream task files separately under the file limits. **Why.** Escapes, paths and whitespace count toward the HTTP limit even when the decoded value fits the engine limit.
- **JSON fields.** Accept `application/json` with an optional UTF-8 charset and absent or identity content encoding. After parsing, replace unpaired surrogates with U+FFFD in names and values. Return 422 `invalid_input` if two names then coincide or the value exceeds the canonical nesting limit. Name an unknown nested field with its path, such as `head.owner`. A zero character in the hash gives 422 on `head`; one in a cursor makes the cursor invalid.
- **Apply.** The CLI leaves `tests/` out of the request. All bytes sent by other callers count, including files the engine discards. Reserve capacity before reading the body and release it on every exit. The client bounds the reply by the same byte limit as the request. Each successful application advances the version, even when `changed` is empty. Select an existing project by id or current name. Without `project`, use the name in `project.yaml`, creating the project if necessary.
- **Capacity.** Bound definition applications, binary downloads, subscriptions and long waits [separately per control plane](implementation.md#default-numbers). Return 503 `capacity_exceeded` with a short `Retry-After` instead of queuing excess work. Keep health, inspection and recovery available. Release capacity on every exit, including interruption.
- **Recovery.** From 0.1-alpha `retry(id, options)`, `raise(id, options)` and `cancel(id, options)` return the initiating `cursor` and the resulting `head`. The cursor names `task.retried`, `background.armed`, `budget.raised` or `task.cancelled`. Only a retry that queued a run includes its new `run` id. A retry alone cannot raise the time budget. The new `duration_ms` is the whole limit in milliseconds and must exceed active time already used. A state that disallows a raise or cancellation gives 409 `invalid_state`. Send `{}` for a cancellation without a comment.
- **Retry target.** From 0.1-alpha the task detail includes `failure` only while the task needs a decision for `run_failed:*` or `engine_fault`. It is the cursor of the latest `task.needs_decision`. Every caller must return it in `retry`. Under the task lock the engine checks that this failure still awaits retry before changing anything. A missing cursor gives 422 `invalid_input`. A replaced or resolved failure gives 409 `stale_retry`. Inspect the task again. **Why.** A comment advances the head without changing the failure. A new failure can have the same reason.
- **Raise reply.** From 0.1-alpha a raise also returns `budget` with `old_ms` (`null` for no previous limit), `new_ms` and `active_ms` from the transaction that set the limit. **Why.** Another raise or a run ending can change the figures before a later read.
- **Recovery timeout.** If the [total wait](implementation.md#default-numbers) expires before the reply finishes, the client closes the connection and reports `OutcomeUnknownError`. The change may already have committed.
- **Replies say what committed.** A comment returns the `cursor` of `comment.added` and its `destination`: `run` when the engine queued steering for a live run, `thread` when it kept the comment for later reading. A successful comment, answer or redirect does not confirm insertion into a session. Only `steering.delivered` does. Detailed steering metrics and structured action progress come with 0.2.
- **Reading a thread.** A client reads from a cursor, in pages of a fixed maximum size, and follows the live stream from the last cursor it got. A cursor is a string that the client does not interpret, and positions are not gapless (see [The event contract](tasks-and-process.md#the-event-contract)). A client skips an event type or a version that it does not know and still moves on, and it shows an actor of a kind that it does not know as unknown. An older client therefore works with a newer server.
- **The [live stream](#live-reads-and-waits)** uses server-sent events over HTTP, one stream per thread. A web page closes its stream while hidden and resumes from its cursor.

## Errors and refusals

Both sides use Effect Schema. Derive client types from the schemas and validate required reply fields and types at runtime. No Hono type belongs in the client contract.

Return errors under `error` with a stable `code` and a safe `message` for a person. Include `field` for a single offending input, `problems` for definition diagnostics, `details` for structured information about this error and `committed` for a change that took effect despite a refusal. Omit irrelevant members. Never expose raw causes, database errors, stacks, credentials or request bodies. Programs use codes and structured fields, never message text.

- **Input or state.** A missing resource gives 404, invalid fields or definitions 422 and conflicts with the current state 409. For example, an unknown question number or gate name gives 422 `invalid_input` on `question` or `gate`. A known one that closed gives 409 `not_open`. Forbidden operations give 403, temporary unavailability 503 and unexpected faults 500 `internal` without details.
- **Late answer.** Include the question's `state` (`answered`, `skipped` or `closed`) and, when known, `by` in `details`. If the engine kept the answer as a comment, say so and give `committed` with `type: "comment.added"`, its `cursor` and `destination`. A late skip saves no comment.
- **Gate refusal.** For a new refusal, `committed` gives `type: "gate.refused"` and its `cursor`. If the engine only counted a repeat, `committed` gives `counted: true` without a cursor. Neither case answers the gate.
- **Uncertain commit.** Return 503 `unavailable` for a lost connection during lookup, connection checkout, `BEGIN` or the transaction body. Only a successful body can reach `COMMIT`. If the database gives no answer to `COMMIT`, return 503 `outcome_unknown`. The client reports `OutcomeUnknownError`. Never retry either write automatically.
- **Typed failures.** `ApiError` carries a structured server error and HTTP status. `ConnectionError` means communication could not be established. `ProtocolError` means an invalid or incompatible reply. For a write that may have committed, a lost or unusable reply gives `OutcomeUnknownError` instead. `IntegrityError` means a gate digest or file failed verification. Cancellation uses Effect interruption.

## Streamed task inputs

From 0.1, send `POST /tasks` with `Content-Type: application/vnd.nigel.task` and no compression. Send a four-byte unsigned big-endian length, that many bytes of UTF-8 JSON, then the raw files in order. The JSON holds `task` (the ordinary creation request) and `files` (a nonempty array of `{ "path": "input/clip", "size": 3 }` entries). The [control limit](implementation.md#default-numbers) applies to the JSON. The typed client takes `files` alongside the task fields, with a `bytes` iterable per entry. It waits for `100 Continue` and checks each source against its size. **Why lengths.** Binary data needs no escaping and the server can stream one file at a time without searching for separators.

Require exactly the declared bytes and end of body. If a local read or size check fails and the client aborts before ending the body, creation cannot commit. Report `IntegrityError` (`invalid_input` in the CLI). Preserve a refusal already arriving from the server. A lost reply after sending the complete body still gives `OutcomeUnknownError`.

Refuse duplicate paths, file/directory conflicts and invalid paths with 422 `invalid_input`. Check the task text, destination paths and raw bytes against one snapshot of masking values. Hold the read lock on secret declarations until creation commits or rolls back. Refuse known secrets in paths or bytes rather than rewriting them. Storage failure gives 503 `unavailable`. Plain JSON creation still accepts no file descriptors.

The API allocates a fresh task id before streaming, without taking a task number. It shares the runner's publication permit for that id through creation. It commits `task.created`, one `artifact.added` per file in request order and the first process steps together. Each attachment names the authenticated actor, has `person` trust and uses `@input` in `stage` throughout the catalogue. **Why.** No stage name can start with `@`. A refused or replayed upload leaves no task under the fresh id. Cleanup and crash recovery discard its unreferenced objects.

After a lost commit reply, a missing task row alone cannot prove rollback. Creation takes a shared transaction advisory lock keyed by the upload id before insertion. If cleanup or recovery finds no task, it waits for the exclusive lock on that key and checks again in a fresh statement. Only a second miss allows deletion. File deletion runs outside the transaction.

## Creation references

From 0.1-alpha `POST /tasks` accepts an optional `creation_ref`, a UUID v4 in canonical lowercase form. A malformed reference gives 422 `invalid_input` on `creation_ref`. The CLI generates one before sending unless the caller gives `--creation-ref`.

`project` accepts an id or a current name. For recoverable creation, use the project id returned by `POST /definitions` and stable task ids in `needs` from the first request. Never resolve an id as a name. **Why.** After a [rename](definitions.md#definition-files) another project can take the old name. The same reference there would create a different task.

If the outcome is unknown, the CLI prints the reference. With a project id it explains how to repeat with that id and reference. With a name it warns against resending by name. Establish which project held the name at creation before repeating. A lookup of the current name cannot prove that. If the caller cannot establish the original id, stop and reconcile the outcome by hand. An explicit `--creation-ref` requires `--project` to be an id.

After authentication and input checks, resolve the project and compare the normalized input after masking. Use the project id, the exact title and body, labels in order with duplicates, and the sorted distinct ids of the tasks in `needs`. A missing body means `""`, and missing labels or needs mean empty lists. Keep an omitted `start` distinct from an explicit stage. Exclude the reference itself. **Why.** A new definition can change the default start between the creation and its repeat.

For [streamed inputs](#streamed-task-inputs), include each destination, size and SHA-256 in order. Exclude local source names and the fresh upload id. Leave the comparison unchanged for requests without files.

Under the project lock, check the reference before checking the current definition or the states of dependencies. Record a new reference and the comparison digest in the transaction that creates the task. A reference is unique within its project for the [lifetime of the task](../adr/0004-creation-references.md). A concurrent repeat waits for that transaction. A repeat never takes another task number, appends an event, queues a run or changes the task, even if the task has finished or was cancelled.

| Request | Reply |
| --- | --- |
| New creation, with or without a reference | 201 with `id`, `number` and `replayed: false` |
| Same reference and input | 200 with the original `id`, `number` and `replayed: true` |
| Same reference and different input | 409 `creation_conflict` |
| Same reference after removal of `task.created` or any input attachment payload | 409 `creation_input_removed` regardless of input. The reply may identify the task. |

The client returns `replayed` and the CLI exits with zero for either success. If secret rotation changes the masked input, the comparison can give `creation_conflict`. Never keep a second digest of the unmasked input to avoid the conflict. The [removal rules](tasks-and-process.md#what-the-thread-proves) govern the comparison digest.

## Task inspection

From 0.1-alpha `GET /tasks` returns `tasks`, an array of up to [20 tasks](implementation.md#default-numbers) in descending order of creation time, then descending task id for equal times. Each row has the stable `id`, `reference` (current project name and task number, such as `api#42`), `state`, `stage` (null before entry) and `title`. The client reads the list in one request. **Why creation time.** Activity on an older task should not push a newly created task off the list.

From 0.1-alpha `GET /tasks/:id` shows where the task stands. Read the task and its process head in one repeatable-read transaction without taking the task's write lock. **Why.** A decision between two reads could otherwise leave a waiting task with no open gate or question in the reply.

The client reads `task(id)` and `result(id, stage)` under the [inspection limits](implementation.md#default-numbers). Both routes take no query fields. The task reply lists `needs` as id and state pairs, `questions` and `gates` as open entries, and `files` with the attachment cursor, path, stage, trust, digest and size. `run` is the queued, running, waiting or paused run, otherwise `null`. `time_limit_ms` includes any raise and is `null` without a limit. The runner reports capacity from the same occupied places it counts when claiming, sampled when the API sends the reply.

`project_name` gives the current name alongside the stable `project` id. Each dependency can include its current `reference` (`name#number`). `created_cursor` names `task.created` for a separate body read. `run.agent` names the agent from the pinned definition or is `null` for an action. An open gate names its stage in `gate`, with `role`, `entry`, `kind`, `digest`, the `subject` reference (stage and optional field, or `null`), `removed` and `file_count`. Count only versions bound at opening, never the task's current files. Result-only approvals bind none.

`results` lists `stage`, `visit`, `type`, `cursor` and either `run` with `by_hand` or `gate`. For an action both the snapshot and the result route give the current `verdict` (`ok` and `exit_code`). The result route gives the source and `value` without changing the value's keys. `removed_results` lists the affected stage names. `provisional` gives the running or waiting attempt's `run`, `attempt`, reported `active_ms` and `usage`, otherwise `null`.

- **Joining a live thread.** Return `stream_cursor` from the same snapshot. It names the last event of either class. Subscribe after it to catch changes since the read. **Why.** The head anchors verification and names only the newest process event. Output may already follow it.
- **Current state.** Show identity, title, labels, definition version, state, reason, stage, visits, dependencies and their states, open questions, open gates with their digests, the current run, active time, time limit and current file catalogue. The thread holds the body in `task.created`, earlier stage entries, closed questions and gates, earlier attempts and replaced file versions. File bytes travel separately.
- **Results.** Give the stage, producing visit, source event type and cursor, and the run or gate that supplied each current result. Use `run.ended` for agent, action and manual results (`by_hand` for a manual result), and `gate.answered` for an approval or signal. Never infer the source from equal values or the current visit. **Why.** Visit 3 can still hold the result of visit 2.
- **Current result.** `GET /tasks/:id/results/:stage` returns the complete current value with that provenance. An unknown task gives 404 `not_found`, an unknown stage 422 `invalid_input` on `stage`, and a stage without a result 404 `result_not_found`. Show an affected stage in task detail but omit its removed result. The result read gives 409 `result_removed` until a new result replaces it. Never fall back to an older value. Read the source event by cursor for an exact historical value.
- **Usage.** `used` gives `active_ms`, `tokens` by model and kind, `cost_usd` and counts of ended agent attempts by [coverage](tasks-and-process.md#the-event-contract): `complete`, `partial` and `unknown`. Include known partial amounts. Preserve reported zeros, omit missing token kinds, use `null` for missing cost and decimal text for token totals beyond the safe integer range. Show the current attempt's latest measurements separately as provisional. Count them in durable totals only once the attempt ends. Actions contribute no coverage counts.
- **Steering.** Count queued and pending messages as `outstanding`. Count messages retired without confirmation as `unconfirmed_at_attempt_end`. Exclude removed messages from both. From 0.1 return the [same evidence](runs-and-sandboxes.md#runs-runners-and-workspaces) used to compute both counts in `steering.messages`, ordered by run and id. Each entry gives `run`, `id`, `kind`, source cursors in `events` and `state`. Only `delivered` includes `way`. Return no message text and an empty array when there are no messages.
- **Queue.** `queued_run` is `null` without a queued run. Otherwise give its `id` and `waits_for_place`: `true` when the runner holds every place, `false` when it has capacity and `null` when capacity is unknown. This observation creates no event.
- **Cost of a read.** In alpha compute usage and steering summaries on demand in the same snapshot, using only the relevant rows and event types and the engine's accounting rules. The work can grow with attempts and messages. Keep no extra counters and do not load the whole thread or return its history.
- **Waiting.** `GET /tasks/:id/wait` reads only state, reason, open gate names, open question numbers and the process head in one snapshot per check. **Why.** Polling should not repeat the work of task inspection.

## Reading events

`GET /tasks/:id/events/:cursor` returns one event, including its removal mark if the payload was removed. A malformed or foreign cursor gives 400 `invalid_cursor`. A valid cursor with no retained event gives 404 `not_found`.

`GET /tasks/:id/events` reads oldest first, optionally after a cursor and filtered by class. It returns `events`, `next_cursor` and `has_more`. The cursor is that of the last event returned. An empty page keeps the supplied cursor or gives `null` on an initial read. `has_more` says whether another matching event existed at the time of the read. The client's historical `Stream` walks the pages without collecting the thread.

From 0.1-alpha, choose `view=activity` for supported updates, transitions, questions, decisions, conditions and outcomes, or `view=all` for every event. Neither takes `class`. Use `recent=N` for the last N matches (a non-negative safe integer), `after` for an exclusive start, or neither for all retained matches. Reject both together with 422. Seek back over matching positions before reading payloads. Return the same forward pages with `task`, the stable task id, and `through`, the inclusive cursor of either class at the start of the read, even for zero matches. Use that id for later pages and live connections so a rename cannot break a quiet watch. Pass `through` back with `after` instead of `recent` on later pages. A caller can supply the task snapshot's stream cursor as `through` on the first page. Include `actions`, the action run ids among the page's run ends. **Why.** An agent result can also have fields named `ok` and `exit_code`.

The client's `activity` read validates each envelope without dropping extra fields. A malformed envelope fails the read. Advance past unfamiliar types and versions without interpreting their payloads. Default text omits them, verbose text identifies only type, version and cursor, and JSON Lines keeps each entire wire event. An unfamiliar actor appears as `unknown` in text. The typed history stream keeps its own skip rules.

`GET /tasks/:id/events/:cursor/reads` returns a list of `read` names with their `value` at that evaluation, `missing: true` for an absent field, or neither for removed evidence. Return an empty list for a removed condition and 404 for any other event. Fold the relevant history only up to that condition, using later removal records for structure. Never store the reconstructed values or substitute current results.

Read incrementally from the database for both historical pages and the live stream. Apply the class filter before the [page limits](implementation.md#default-numbers). Only matching events count towards either limit. Never split an event. If the first matching event alone exceeds the byte budget, send it alone so the reader can advance. Check for one more matching event to set `has_more` without advancing the cursor past it. An empty page always has `has_more: false`.

Count the UTF-8 bytes of each compact JSON event, excluding the page envelope and separators. Read the page, lookahead and retention totals in one snapshot. Reject repeated query fields with 422 `invalid_input`. The client's page and exact reads preserve unfamiliar events as evidence. Its historical `Stream` skips unfamiliar types and versions and shows unfamiliar actor kinds as `unknown`.

After retention, every historical page, even an empty or filtered one, includes `retention` with `stream_events_deleted` and `transcripts_deleted`. These are the recorded totals for the task, regardless of the cursor. Omit `retention` until it has run. Historical and live reads continue after a valid cursor even if retention deleted its event. Keep the original cursors and leave gaps empty.

## Live reads and waits

From 0.1-alpha `GET /tasks/:id/events/stream` follows both classes. Use a non-empty `Last-Event-ID` before `after`, or start at the beginning of the retained thread if neither is given. Check the cursor before opening the response. A bad cursor gives 400 `invalid_cursor` in JSON.

- **Client.** `follow(task, after?)` opens a stream when consumed. `HEAD` gives 405 without taking a place. The client bounds each frame by the [event reply limit](implementation.md#default-numbers) and requires its id to match the event cursor. `wait(task, timeout?)` takes milliseconds. A zero timeout requests one observation.
- **Evidence.** `followEvidence(task, after?, connection?)` returns the complete validated envelopes, including unfamiliar fields, types and versions. `follow` uses that stream and skips unfamiliar types and versions. Both advance after every complete event. The optional callback reports loss once per outage and recovery when the server accepts the stream again.
- **Frames.** Send `id: <cursor>` and `data: <event JSON>` on separate lines followed by a blank line. Use the same events as historical reads. Send a comment line while idle. Neither a comment nor the final `event: end` with `data: {}` carries an id or advances the cursor.
- **End.** When the task is finished or cancelled and no attempt is held, take the last stored cursor of either class in that same snapshot. Drain retained events through that cursor, then send `end` and close. Later writes are available on a new read. **Why.** `run.over` can follow cancellation. A stream need not stay open for future removals or retention.
- **Backpressure.** Hold at most one bounded page per reader plus transport buffers. Release the database connection before writing. Read another page only after the last drains. Close without `end` after the [write timeout](implementation.md#default-numbers) without progress on a blocked write. A quiet task is not a stalled reader.
- **Reconnect.** After a connection failure, close without `end`, or HTTP 502, 503 or 504, the client backs off and resumes after the last complete event it accepted. Discard a partial frame. Reset the delay after a valid event. Stop on `end`, interruption, a malformed complete frame or another HTTP error. Within one client stream, deliver retained events once in order across reconnects. Across restarts the caller keeps its own checkpoint and coordinates it with any side effects.
- **Wake-ups.** One PostgreSQL `LISTEN` connection per control plane serves streams and waits on one channel. Coalesce notifications for each task in a transaction. On commit `NOTIFY` delivers only the task id. Wake that task's readers from an in-memory subscription map. No global sequence, shared application counter or durable subscription row is needed. Check the database immediately after subscribing and after reconnecting. Poll at the [fallback interval](implementation.md#default-numbers) even without a notification, only after draining available events. Never depend on receiving a notification for correctness.
- **Waits.** Use the [lightweight task read](#task-inspection). Return immediately for `finished`, `cancelled`, `waiting` or `needs_decision`, even when a runner still holds an attempt. For `open` or `blocked`, check again until the timeout. `timeout` is a nonnegative integer in milliseconds, zero if absent. Invalid or excessive values give 422 `invalid_input` on `timeout`. Expiry returns the last observation successfully. The client makes successive bounded requests until its own deadline, indefinitely if omitted. For a short reference, use the stable task id from the first reply's `head.task` for every further request. Reject a reply for a different id. **Why.** Another project can take the old name after a rename.
- **Disconnects.** Interrupt reads, waits, timers and file transfers with the request and release their resources. Let a write already in its engine transaction commit or roll back. A lost reply still leaves the caller uncertain.

## Gate inspection and answers

From 0.1-alpha `GET /tasks/:id/gates/:name` returns the complete open gate: `gate`, `kind`, `entry`, `role`, `deadline`, optional `description`, the whole `subject`, its `size` when present, `salt` when present and the `digest`. A signal has a null subject. The typed client checks every salted [gate digest](tasks-and-process.md#what-an-approval-binds) against the task id and the returned opening using the engine's canonical form. A mismatch gives a typed integrity error. The CLI stops before offering approval. For a legacy opening without a salt use the supplied digest.

- When the [task snapshot](#task-inspection) reports a positive `file_count`, the salted approval subject holds `files` in the catalogue format, with exactly that many entries. Check the entry and digest against the snapshot before using this manifest. With zero bound files, refuse an approval download. **Why.** A result alone can contain a field named `files` without binding any attachment.
- `gate(id, name)` returns the full `task` id with the opening, so the client can verify the digest even when the caller used a short reference. The client checks the requested gate name and, for a full id, the task id too.
- `decideGate(id, name, input)` and `signalGate(id, name, input)` post to `decision` or `signal` under that gate. A decision carries `decision` (`approved` or `rejected`) and an optional `note`. A signal carries `payload`. Both carry the inspected `digest`. Never fetch a replacement digest and resubmit a stale answer. Require fresh inspection and a new decision.
- `board` is `cli` or `api` (default `api`). `shown` is `client` or `none` (default `none`). These describe what the client declares. The control plane determines the actor, writer and role. Verifying the digest, displaying a manifest, downloading bytes and making a decision are separate facts. None proves a person examined the files.
- Success returns 200 with the `cursor` of `gate.answered` and the resulting process `head`. Missing or stale digests give 409 `digest_missing` or `digest_mismatch` on `digest`. A removed subject gives 409 `subject_removed` on inspection or submission.

## Downloading a file version

From 0.1-alpha the `cursor` of `artifact.added` identifies one file version within its task. The catalogue and approval manifest give the path, size, producing stage, cursor and content digest. `GET /tasks/:id/files/:cursor` streams only that committed attachment. Reject query fields with 422 `invalid_input` before opening storage. Never resolve a download by digest, latest path, provider URL or workspace location.

Return 200 with `application/octet-stream`, exact `Content-Length` (including zero), `Content-Disposition: attachment`, `Cache-Control: private, no-store` and the [board's download headers](people-and-boards.md#boards). Derive a strong `ETag` from the immutable attachment identity and content digest. Release database locks before streaming. Respect backpressure and stop on disconnect.

Send `Content-Digest: sha-256=:<base64>:` and `ETag: "<task>:<cursor>:<lowercase hex digest>"`. Resolve a short reference once. Use the full task id for the tag, storage, removal checks and client metadata. The client checks the tag against the requested version. It uses the health client's limits for the wait for headers and for JSON errors, not for the binary body. `HEAD` gives 405 without starting a download.

Through 0.1 an interrupted download starts again from the beginning. From 0.2 the API supports a single HTTP byte range. The CLI resumes only after confirming the same version. Otherwise it starts afresh or asks for another destination. No public signed links, multipart ranges or resumable external uploads.

Once removal commits, refuse new reads and range requests for that version. The local control plane interrupts active downloads as soon as it learns of the removal. Track the attachment, not just its digest: a separate attachment of the same bytes remains available. Bytes already delivered cannot be recalled.

Check the cursor [periodically](implementation.md#default-numbers) even when a reader stalls, and again before sending the final chunk. Withhold that chunk until storage reaches EOF and the size and digest match. **Why.** A client can treat the last byte of `Content-Length` as success before the server closes the connection.

| Before the response starts | HTTP error |
| --- | --- |
| Malformed cursor | 400 `invalid_cursor` |
| Unknown task | 404 `not_found` |
| Unknown attachment, another task's version, link or document | 404 `file_not_found` |
| Removed file version | 410 `file_removed` |
| Storage temporarily unavailable | 503 `file_unavailable` |
| Integrity check failed | 500 `file_integrity_error` |

After headers, interrupt the stream on failure. The typed client exposes immutable metadata and a scoped byte stream. It checks the length and digest incrementally before reporting success. The CLI writes to a temporary destination, cleans up on failure and never silently overwrites an existing destination.

For an approval, read the manifest once. Stage each exact version at its validated relative path inside a temporary directory. After verifying every download, check that the same gate opening is still current before publishing the directory. If any version is unavailable or the gate changed, discard the staged set. Never publish a partial set.
