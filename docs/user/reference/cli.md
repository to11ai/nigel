---
title: CLI reference
description: Look up nigel commands, arguments, options, exit codes and errors. Check a project offline, inspect work and recover from a lost reply.
---

Did a task finish, or does it need your approval? [Wait for an outcome](#nigel-task-wait), [inspect the task](#nigel-task-show) or [follow its history](#nigel-task-tail). A successful read doesn’t mean the work passed.

Writing a script? Check the [exit codes](#exit-codes) and [error codes](#error-codes) before deciding whether to try again.

## Reading a command

Use the installed `nigel` program with Node.js 24.12 or later. Replace `<values>` with your own. Brackets mean optional, `|` separates alternatives and `...` means you can repeat the option. Don’t type those marks. Quote text containing spaces.

### nigel

`nigel [command] [options]`

With no command, see the available commands for your [projects](../learn/processes.md#projects-and-processes). These options work on every command, even before its name:

- `--help, -h`: show syntax, defaults, examples and subcommands offline.
- `--version, -V`: print the engine version instead of running the command.
- `--json`: write a JSON document to standard output instead of text. [Task history](#nigel-task-tail) uses one document per event.
- `--no-color`: disable colour. Pipes, CI, a nonempty `NO_COLOR` and `TERM=dumb` also disable it.

Use separate options and values, not `--option=value` or combined short flags. Put command-specific options after the command. A repeated option, even under a different spelling, is a usage error unless marked repeatable. Everything after `--` is literal. For a title, comment, note or reason starting with a dash, put that option last, then `--` before its value.

Prompts need terminal input and output, outside CI and JSON mode. At a confirmation, Enter takes the capitalised choice. At prompts offering `/edit`, set `VISUAL` or `EDITOR` to a trusted executable, not a shell command. Saving and closing the editor supplies the text.

## Check a project offline

Keep the definition folder (default `.nigel` in the working directory) separate from the private data folder (`NIGEL_DATA`, default `~/.nigel`). In your home directory those defaults coincide. Set `NIGEL_DATA` to a separate absolute path in every terminal before continuing.

Try this in a writable directory where `demo` doesn’t exist. The first command creates a [starter](#nigel-init). The second [checks it](#nigel-validate) without a server, model or login. Both exit 0. Look for `ok: true` and one gate in the second reply.

```sh
nigel init demo --json
nigel validate demo --json
```

Now try creating it again. Expect exit 1 and `error.code` of `init_failed`. Your files stay intact.

```sh
nigel init demo --json
```

### nigel init

`nigel init [<dir>] [options]`

Write a starter [project](../learn/processes.md#projects-and-processes) with a fake agent, an approval and three test cases. Use a new or empty directory. The project takes its name from the enclosing folder. Check the list of files and next commands. On `init_failed`, check the path, contents and permissions before trying again. A nonempty directory stays intact.

### nigel doctor

`nigel doctor [options]`

Check Node.js, embedded Postgres, data folder ownership and permissions, `sh` on `PATH` and the Claude Code harness for [agent stages](../learn/processes.md#people-agents-and-actions). Exit 1 means at least one check failed, even if only the optional harness is missing. The fake starter doesn’t need it. Read `checks` and `not_checked` in JSON. This command doesn’t test credentials, consent or service readiness.

### nigel validate

`nigel validate [<dir>] [options]`

Check the [process](../learn/processes.md#projects-and-processes) without reading cases, starting a harness or contacting the server. Give the definition directory or use the default. Read problems by file and position. A valid definition includes project and stage counts. A tool restriction marked “not checked” isn’t proof of enforcement.

- `--strict`: fail on warnings and unchecked problems as well as errors.
- `--verbose, -v`: list stages, harness types and which actions can repeat.

### nigel test

`nigel test [<dir>] [options]`

Run the definition directory’s cases against a temporary local database with fake runs. Use a non-root account. Compare the expected and actual [stages and outcomes](../learn/processes.md#conditions-and-exceptions) in each failing case. Check `complete` as well as `passed` and `total`: an incomplete suite doesn’t establish that the cases passed.

## Run a local deployment

**Trust every project and input first.** The local runner executes commands and agents as your operating system user. They can read your files and credentials. Work they start can outlive a crash. The local account also acts as the task owner. Don’t share it to enforce separate roles.

### nigel up

`nigel up [options]`

Run the database, local server and runner in the foreground. Use a non-root account, install optional platform dependencies and unset `NIGEL_DATABASE_URL` and `NIGEL_DATABASE_OWNER_URL`. Check [local requirements](#nigel-doctor) first. Consent covers [actions and agents](../learn/processes.md#people-agents-and-actions) across all projects in this data folder.

- `--trusted-local`: grant that consent without asking. Otherwise answer `y` or `yes` at the prompt. Without remembered consent, unattended startup requires this flag.
- `--data <directory>`: override `NIGEL_DATA` for this start. Use a private folder you own, not a link or project directory.
- `--port <number>`: listen on a loopback port from 1 to 65535, default 4646.
- `--runs <number>`: share this many concurrent runs across projects. Use a positive integer, default 4.

Wait for `ready`. At `recovery_required`, execution is paused. [Inspect the affected tasks](#nigel-task-recovery), resolve termination holds and restart with the same data folder. JSON gives one startup line. Later diagnostics go to standard error. Press Ctrl+C once and wait for shutdown. A second signal forces exit and can leave work running.

### nigel apply

**This changes the active definition immediately**, without running cases or asking for confirmation. Check the target [project](../learn/processes.md#projects-and-processes) and [test the definition](#nigel-test) first. Existing tasks keep their starting definition.

Wait for the [local server](#nigel-up) to report `ready`. In another terminal, check the [client address and token source](#nigel-task) for that deployment.

`nigel apply [<dir>] [options]`

Validate the definition directory and send it without cases. By default, create or update the project by its definition name. Check the project, version, changed paths and problems. Even identical files create a new version. If the reply is lost, check the active name and version before applying again.

- `--project <project id or name>`: target an existing project. A different name in the definition renames it.

## Store local secrets

**Stored values are private files, not encrypted.** Names apply across the deployment. Replacing or removing a value can stop new input and attempts from masking the old one. Existing attempts can retain it. Revoke a leaked credential at its source.

### nigel secret

`nigel secret [command] [options]`

Show help for local credential storage. The commands below use the data folder without contacting the server. For [agents and actions](../learn/processes.md#people-agents-and-actions), a stored name takes precedence over the same name in the server’s startup environment. Names are case-sensitive and match `[A-Za-z_][A-Za-z0-9_]*`.

### nigel secret set

`nigel secret set <name> [options]`

Store or replace a value for future [runs](../learn/processes.md#people-agents-and-actions). Pipe or redirect nonempty UTF-8 text without zero bytes into standard input. Never put the value in an argument. Terminal input is refused. Whitespace, including a final newline, counts. Check `masked`: nigel won’t mask values shorter than eight characters.

### nigel secret list

`nigel secret list [options]`

List stored names and masking status for [project work](../learn/processes.md#people-agents-and-actions), never values or environment-only credentials. Absent storage gives an empty list. A read failure gives no partial list.

### nigel secret remove

`nigel secret remove <name> [options]`

Remove only the named file. Check the name in the reply. The next [agent or action](../learn/processes.md#people-agents-and-actions) may use the startup environment value instead. `not_stored` means there was no such stored file.

## Create and inspect tasks

### nigel task

`nigel task [command] [options]`

Show [task](../learn/processes.md#tasks-and-stages) commands. As with [apply](#nigel-apply), running them requires a local server. Use its data folder and address in the client terminal. `NIGEL_URL` defaults to `http://127.0.0.1:4646` and accepts only an HTTP origin on `127.0.0.1`. The client uses `NIGEL_TOKEN` if set, otherwise the private `token` file in the data folder. Don’t print or share the token.

For `<id>`, supply a stable task ID or `project#number`, such as `video#42`. Use stable IDs when a project could change names. A **cursor** identifies one point in a task’s thread. Copy it from that task, never construct it. A **head** pairs the latest process event’s cursor and hash with the task ID.

On commands that change a task, following the thread starts **after** confirmation and can’t be combined with JSON. A failed or interrupted watch doesn’t undo the change. Resume with [task tail](#nigel-task-tail), not by repeating the change.

### nigel task create

**Work can start immediately.** Check the applied project, input files and [stages](../learn/processes.md#tasks-and-stages) before submitting. Providing both project and title skips confirmation. Otherwise a terminal prompts for missing values and asks you to confirm.

`nigel task create [options]`

- `--project <project id or name>`: select the project. Required without prompts.
- `--title <text>`: give a nonblank title. Required without prompts.
- `--body <text>`: supply the optional description instead of a file.
- `--body-file <path>`: read a UTF-8 description. Use `-` for standard input only with both project and title.
- `--file <task-path=local-source>...`: attach a regular local file at a distinct relative task path, as in `input/clip.mp4=./clip.mp4`. Don’t use `.` or `..` path components or make one file another’s directory.
- `--label <text>...`: add a label.
- `--needs <task id or project#number>...`: wait for another task to finish.
- `--start <stage>`: begin at a named start instead of the default.
- `--creation-ref <uuid>`: provide a lowercase UUID v4 with a stable project ID. Otherwise nigel generates one.
- `--follow, -f`: watch the new or existing task after confirmation.

The reply distinguishes a new task from a replay. After `outcome_unknown`, recover with `error.creationRef`, the original project ID and identical input, including file paths, bytes and order. Establish the original dependency IDs first. Don’t generate a new reference: you could create a second task.

### nigel task list

`nigel task list [options]`

Read up to 20 matching [tasks](../learn/processes.md#tasks-and-stages), newest first. Text gives the reference, state, stage and title. JSON includes stable IDs. Combine filters to require both.

- `--project <name>`: filter by current project name, not ID.
- `--state <state>`: choose `open`, `blocked`, `waiting`, `needs_decision`, `finished` or `cancelled`.

### nigel task show

`nigel task show <id> [options]`

See the current [stage](../learn/processes.md#tasks-and-stages), why work stopped and who can act next. Check dependencies, open questions, gates, results, files, usage and the stable ID. JSON includes `next` actions. [Review approval subjects separately](#nigel-task-approval-show).

- `--verbose, -v`: include the original body, all questions and files, detailed usage, steering delivery, cursors and head. A removed body appears as `null` in JSON.

### nigel task wait

`nigel task wait <id> [options]`

Wait for one [outcome](../learn/processes.md#conditions-and-exceptions), not a feed. Read the state, reason and next action. Check the [special exit codes](#exit-codes). A timeout or interruption leaves the task alone.

- `--timeout <duration>`: stop waiting after a positive whole number followed by `ms`, `s`, `m`, `h` or `d`, such as `30s`. Otherwise wait indefinitely. On timeout, JSON keeps the observed state and sets `timedOut` to `true`.

To check how your script handles a missing ID, omit it deliberately. This fails before connecting. Expect `error.code` of `usage` and exit 1, **not** 2. For this command, 2 means the task was cancelled.

```sh
nigel task wait --json
```

### nigel task tail

`nigel task tail <id> [options]`

Read a summary and recent [events](../learn/processes.md#history-and-accountability). JSON omits the summary and prints one complete event per line, nothing for an empty read. A permanent failure goes to standard error even in JSON mode. Choose at most one starting point:

- `--lines <count>, -n`: read the last matching events, default 20. Zero skips history.
- `--after <cursor>`: resume strictly after a saved cursor.
- `--from-start`: read all retained history.
- `--follow, -f`: continue live through questions and gates until the ended task’s feed drains. Works with JSON. Ctrl+C stops watching, not the task.
- `--verbose, -v`: include internal events and command output in text.
- `--raw`: write stored text directly. Redirect to a file, never a terminal. Don’t combine with JSON.

### nigel task verify

`nigel task verify <id> [options]`

Check the retained [thread](../learn/processes.md#history-and-accountability) for consistency, not the truth of claims. Read the event count and any output lost to retention. A mismatch exits 1 with the first affected cursor and field (`fits: false` in JSON).

- `--head <cursor:hash>`: also check a saved head. Use the cursor, a colon and 64 hexadecimal digits. An earlier mismatch can prevent this comparison.

## Results and files

### nigel task result show

`nigel task result show <id> <stage> [options]`

Read the named stage’s complete current [result](../learn/processes.md#results-and-artifacts), its source and cursor. Reading a failed check’s verdict succeeds. A missing or removed result exits 1. nigel doesn’t substitute an earlier value.

### nigel task files

`nigel task files <id> [options]`

List current [files](../learn/processes.md#results-and-artifacts) with paths, producing stages and sizes. JSON gives the complete file list and stable ID.

- `--verbose, -v`: add attachment cursors, trust and SHA-256 digests.

### nigel task download

**Check the destination first.** Replacing a file can lose local changes. Verification checks size and digest, not whether a [file](../learn/processes.md#results-and-artifacts) is safe to open.

`nigel task download <id> (<path> | --cursor <cursor> | --all -o <directory> | --approval <gate> [--digest <digest>] -o <directory>) [options]`

Choose a current task path or one of the other selectors below. For a set, specify a new directory even with force. A successful save reports the destination and verification.

- `--cursor <cursor>`: select one exact attachment instead of the current path.
- `--all`: save all current files.
- `--approval <gate>`: save the exact versions bound to the named open approval.
- `--digest <digest>`: with an approval only, require the inspected opening’s digest.
- `--output <file or directory>, -o`: choose the destination. A single file defaults to its basename in the working directory. For one file only, `-` streams bytes to redirected standard output without JSON. Check the exit status before using them: a failure can arrive after the bytes.
- `--force`: replace a regular file without asking. Otherwise confirm at a terminal. nigel refuses destination links.

If paths conflict, download separately. On a failed replacement check `error.backup` for the original’s location before touching either file.

## Review and answer gates

### nigel task approval

`nigel task approval [command] [options]`

Show help for inspecting an open [approval](../learn/processes.md#decisions-and-approvals). A digest identifies one opening. Use all 64 lowercase hexadecimal digits, not a file digest.

### nigel task approval show

`nigel task approval show <id> <gate> [options]`

Review the named gate’s complete [subject](../learn/processes.md#decisions-and-approvals), source, file versions and opening digest without deciding. If it binds files, use the suggested [download](#nigel-task-download) to inspect them. A changed opening needs a fresh review. A removed subject can’t be approved or rejected.

### nigel task approve

**Approval can release work.** Check the [subject](#nigel-task-approval-show) before sending the [decision](../learn/processes.md#decisions-and-approvals). Without a digest the terminal displays the subject and Enter confirms approval.

`nigel task approve <id> <gate> [options]`

- `--digest <digest>`: approve that opening of the named gate immediately, skipping review and confirmation. Required without a prompt.
- `--note <text>`: record a nonblank note with the approval.
- `--follow, -f`: watch after the decision receipt.

### nigel task reject

**Rejection can repeat work** or leave the task [needing a decision](../learn/processes.md#conditions-and-exceptions). Without a digest, review the subject, optionally give a reason and press Enter at confirmation to reject.

`nigel task reject <id> <gate> [options]`

- `--digest <digest>`: reject the inspected opening immediately without prompts. Required outside interactive use.
- `--note <text>`: record a nonblank reason instead of typing one at the prompt.
- `--follow, -f`: watch after the rejection receipt.

### nigel task signal

**Verify the outside event yourself.** A signal gate waits for evidence, not a yes or no [decision](../learn/processes.md#decisions-and-approvals). Sending the payload can advance the task immediately.

`nigel task signal <id> <gate> --digest <digest> (--payload <json> | --payload-file <path>) [options]`

- `--digest <digest>`: require the named gate’s current opening from [task show](#nigel-task-show).
- `--payload <json>`: send one complete JSON value matching the gate instead of reading a file.
- `--payload-file <path>`: read UTF-8 JSON from a file or `-` for standard input.

Keep the answer cursor and resulting head. A refusal can itself be recorded. Check `error.committed` and inspect the opening again before resubmitting.

## Communicate with an agent

Use nonblank text. A file supplies literal UTF-8, including line breaks. For each file option below, `-` reads standard input to the end.

### nigel task answer

**Closing the last open question can resume the [agent](../learn/processes.md#people-agents-and-actions) or queue a new attempt.** A late answer can become a comment even though the command exits 1. Check `error.committed` before sending it again.

With just the task ID at a terminal, walk through the questions open at the start. Enter submits each answer immediately. `/skip` [leaves the choice to the agent](#nigel-task-skip). Use `/later` to leave the question open instead.

`nigel task answer <id> [<number> (<text> | --body-file <path>)] [options]`

For one question, supply its positive number and a literal answer. Even `/skip` is answer text here.

- `--body-file <path>`: read the numbered answer instead of passing text.

At the interactive prompt, `/edit` opens the editor. Double the leading slash to send a command word literally. Interruption keeps earlier submissions. Check the final counts and any new questions.

### nigel task skip

**Skipping closes the question and leaves the choice to the [agent](../learn/processes.md#people-agents-and-actions).** If it’s the last open question, work can resume or nigel can queue a new attempt. To leave it open, use `/later` at the [answer prompt](#nigel-task-answer).

`nigel task skip <id> <number> [options]`

Use the positive question number from [task inspection](#nigel-task-show). Check the receipt. A late skip doesn’t add a comment.

### nigel task comment

`nigel task comment <id> [<text> | --body-file <path>] [options]`

Post immediately, without closing questions or gates. Omit text at a terminal to type or use `/edit`. Check the cursor and destination. A queued comment isn’t proof the agent received it. Check the [thread](../learn/processes.md#history-and-accountability) for `steering.delivered`.

- `--body-file <path>`: read the comment instead of passing text.

### nigel task redirect

**A redirect interrupts the live agent and skips its open questions.** It also discards any pending [result](../learn/processes.md#results-and-artifacts) the [agent](../learn/processes.md#people-agents-and-actions) has already submitted. Check the target run and questions first. Enter at confirmation sends the instruction.

`nigel task redirect <id> [<text> | --body-file <path>] [options]`

Supply the instruction as text or type it at the prompt. The receipt confirms the request, not delivery. If there’s no live agent, only a separate confirmation can save a comment.

- `--body-file <path>`: read the instruction instead of passing text.
- `--run <run id>`: require `run.id` from task inspection rather than targeting the current run.
- `--yes, -y`: confirm only the redirect. Required without prompts or with standard input as the instruction source.
- `--follow, -f`: watch after the request receipt.

## Recover or change work

Inspect the [task](#nigel-task-show) and [thread](#nigel-task-tail) first. These changes require the owner. Use nonblank comments, notes and reasons. Keep secrets out of task history.

### nigel task retry

**An action can happen twice.** For `run_failed:outcome_unknown`, check the outside system before confirming. Enter declines. Other retryable failures need no prompt.

`nigel task retry <id> [options]`

Retry a failed run or background operation while the task [needs a decision](../learn/processes.md#conditions-and-exceptions). Check `outcome`: `queued` names a run, `not_queued` doesn’t, and `rearmed` schedules the failed background operation again without repeating the stage.

- `--failure <cursor>`: require the `failure` from task inspection. Otherwise inspect the current failure.
- `--comment <text>`: record why you’re retrying.
- `--yes, -y`: accept the possible duplicate effect without prompting. Required for that risk outside a terminal.
- `--follow, -f`: watch after the retry receipt.

### nigel task recovery

**Accepting risk releases a hold. It doesn’t prove that work stopped.** Inspect the host before accepting. Detached commands may still act.

`nigel task recovery <id> [options]`

With no change options, inspect local attempts, termination holds, cleanup and [recorded evidence](../learn/processes.md#history-and-accountability). Only accept risk for an eligible inspection. An occupied process group can’t be accepted. Check the receipt and inspect again if the reply is lost.

- `--accept-risk <cursor>`: release one hold for the given inspection cursor. Requires a note.
- `--note <text>`: explain the risk acceptance. Use only with the inspection cursor.

### nigel task raise

`nigel task raise <id> --duration <duration> [options]`

Allow more work after `budget_time` stops a [task](../learn/processes.md#conditions-and-exceptions). Check the old and new limits and remaining active time. Waiting for a person doesn’t count.

- `--duration <duration>`: set the **total**, not the increase. Use the [duration format](#nigel-task-wait) and exceed the time already used.
- `--comment <text>`: explain the increase.
- `--follow, -f`: watch after confirmation of the new limit.

### nigel task move

**Moving ends live runs and can close a gate.** Check which work may already have happened before choosing the target [stage](../learn/processes.md#tasks-and-stages).

`nigel task move <id> <stage> [options]`

Put the task at the named stage. Check the move cursor and resulting head.

- `--comment <text>`: explain the move. Required if it closes an open gate.
- `--keep-possible-secrets`: keep suspected text only after ruling out a real secret. Known secrets stay masked.

### nigel task result

**A manual result can advance the process.** To read instead, use [task result show](#nigel-task-result-show). With no arguments this command shows help.

`nigel task result <id> <stage> --result <json> --comment <text> [options]`

Supply a [result](../learn/processes.md#results-and-artifacts) for a failed stage. Check the new run and receipt.

- `--result <json>`: give the complete value matching the stage’s schema.
- `--comment <text>`: explain why you supplied it by hand.
- `--keep-possible-secrets`: allow a false positive as for [task move](#nigel-task-move).

### nigel task cancel

**Cancellation is permanent.** The [task](../learn/processes.md#tasks-and-stages) can’t resume. It won’t undo outside effects. Check the stable ID. Enter declines at the prompt.

`nigel task cancel <id> [options]`

Check the cancellation receipt. If uncertain, [wait for the state](#nigel-task-wait) using the stable ID before trying again.

- `--comment <text>`: record why you’re cancelling.
- `--yes, -y`: confirm without asking. Required when prompts aren’t available.

### nigel task remove-payload

**Removal is permanent.** Other events and outside copies may still hold the content. Removing a result or subject can prevent further work.

`nigel task remove-payload <id> <cursor> --reason <text> [options]`

Use the cursor of the exact [event](../learn/processes.md#history-and-accountability). A removal mark replaces the content. Check the report for affected copies, transcripts, prompts, readers and identical content that remains.

- `--reason <text>`: explain the removal without repeating sensitive content.
- `--keep-possible-secrets`: retain a false positive in the reason under the [same rule](#nigel-task-move).

## Exit codes

| Code | Most commands | [task wait](#nigel-task-wait) |
| --- | --- | --- |
| `0` | Success | Task finished |
| `1` | Failure, including a declined request | Command fault or usage error |
| `2` | Usage error | Task cancelled |
| `3` | — | Task needs a decision |
| `4` | — | Task waits for a person |
| `5` | — | Timeout while open or blocked |
| `130` | Interrupted by Ctrl+C (SIGINT) | Wait interrupted by SIGINT |
| `143` | Interrupted by SIGTERM | Wait interrupted by SIGTERM |

[Startup](#nigel-up) is different. The first signal requests a clean stop, which exits 0 even if startup reports `interrupted`. A second signal forces 130 or 143. Check the startup status before assuming the server became ready.

## Error codes

**Don’t automatically repeat a write.** A lost reply doesn’t prove that the change failed. Inspect the [thread](#nigel-task-tail) and any outside effects first. A confirmed receipt still counts if a later watch fails.

In JSON, start with `error.code` and `error.message`. [Task history](#nigel-task-tail) sends errors to standard error. Local definition checks, including the local part of [apply](#nigel-apply), can return a report with top-level `code: "failed"`, `problems` and an optional error string instead. The [machine checks](#nigel-doctor) and [thread verdict](#nigel-task-verify) have their own reports. A task’s reason for stopping is separate from a command error.

| Code | What to check |
| --- | --- |
| `usage` | Check the syntax and example in the reply. Look for missing values, repeated options or incompatible choices. |
| `declined` | You declined or closed the prompt. The requested change wasn’t sent. |
| `interrupted` | An interruption stopped the command. Check earlier receipts, especially after answering several questions. |
| `failed` | Read the message or report. Check input, file access, the editor, free space or server state as indicated. |
| `editor` | The rejection note couldn’t be edited. Check `VISUAL` and `EDITOR` or supply the note directly. |
| `init_failed` | Choose a new or empty writable directory. Check for files left by an interrupted setup. |
| `startup_failed` | Check consent, dependencies, the port and data folder ownership. Don’t replace existing private data. |
| `deployment_failed` | The running deployment or its cleanup failed. Check ownership and restart with the same data folder. |
| `read_failed` | Check the signal payload or secret input for readable UTF-8. For a secret list, check folder permissions. |
| `write_failed` | A secret change may already have happened. Check storage and permissions before replacing or removing anything else. |
| `not_stored` | Check the exact stored name. Removing a file doesn’t remove an environment value. |
| `invalid_config` | Check the [local address and token source](#nigel-task). An empty token or one containing whitespace isn’t valid. |
| `unauthorized` | The server refused authentication. Use the token for this deployment. |
| `unavailable` | Check that the server is running, reachable and accepting work. A busy server may recover later. |
| `incompatible_reply` | Check the server address and version. Don’t act on inconsistent evidence. |
| `internal` | The server reported an internal fault. Check the server before continuing. |
| `capacity_exceeded` | Too many applications or downloads are in progress. Wait for one to finish. |
| `refused` | The server refused the request. Check the input, your role and the current task or server state. |
| `not_found` | Check the project, task ID or retained event. A name may have changed. |
| `invalid_definition` | Correct the reported definition problems and validate before applying again. |
| `invalid_input` | Check the named field, stage, file or value against the command and project. |
| `body_too_large` | Reduce the request size. Don’t omit evidence required by the project. |
| `invalid_cursor` | Copy a cursor for the right event from this task, not another task. |
| `invalid_state` | The task doesn’t allow this change now. Inspect it again. |
| `task_ended` | The task finished or was cancelled. Don’t resend the answer or message. |
| `masking_unavailable` | nigel couldn’t check input for secrets. Check data folder access and server configuration. |
| `secret_in_input` | Remove the credential from the input. Use [secret storage](#nigel-secret-set) instead. |
| `possible_secret` | Inspect the suspected text. Only override a false positive on commands that explicitly allow it. |
| `outcome_unknown` | The write may have committed. Check its effects. For [creation](#nigel-task-create), keep the original reference. |
| `creation_conflict` | This reference already identifies different input. Check the original request. |
| `creation_input_removed` | nigel can’t compare removed input. Inspect the existing task rather than creating another. |
| `result_not_found` | The stage has no current result. Check the stage and its progress. |
| `result_removed` | The result was removed. An older value isn’t a substitute. |
| `file_not_found` | Check the path, attachment cursor or whether the approval binds files. |
| `file_removed` | That file version was removed. Don’t substitute another version for a review. |
| `file_unavailable` | Storage is unavailable. Try the same version when storage recovers. |
| `file_integrity_error` | Size or digest verification failed. Discard the bytes. |
| `not_open` | Inspect the gate or question again. Check whether a late answer became a comment. |
| `digest_missing` | Supply the full digest of the inspected gate opening. |
| `digest_mismatch` | The opening changed. Review the new one before answering. |
| `subject_removed` | There’s no longer a subject to review. Don’t send a decision. |
| `no_live_run` | No live agent can take a redirect. Consider a [comment](#nigel-task-comment). |
| `stale_run` | The targeted run changed. Inspect the new run before interrupting it. |
| `stale_retry` | The failure changed or was resolved. Check the current failure before retrying. |
| `stale_inspection` | Review the latest [recovery evidence](#nigel-task-recovery) before accepting risk. |
| `unknown_event` | The thread doesn’t hold that event. Check retained history. |
| `already_removed` | The payload was already removed. Check the removal record. |
