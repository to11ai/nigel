# Tasks and the process

How work enters, what a task and its thread are, how the engine moves a task, and what an agent can do.

## Signals and triage

**Connector instances.** A connector is set up once per deployment with the CLI or the API. An instance has a name, its credentials (stored as secrets) and its own webhook URL. Several projects can use one instance.

**Signals.** A connector verifies an incoming webhook (signature check) and turns it into a signal with:

- a **delivery ID**, which identifies this one delivery;
- one **object key**, which names the outside object that the signal is about, and any number of **mentioned keys**, which name objects that it only refers to. Examples of a key: `github:acme/api#12`, `slack:T1/C2/1700000000.1234`. The object key of a pull request event is the key of the pull request. The issues that its text says it closes are mentioned keys;
- the outside actor, and whether that actor is the connector's own identity;
- the event type and a normalised payload.

**A task owns keys.** A key decides which task gets a signal and which gate an event answers. A key that routes must therefore not come from text that anyone can write.

- A task owns the object key of the signal that created it. It owns the key of every object that a connector made for it: a pull request that a tool of the connector opened, or content that the engine published. It owns the key of a URL in an artifact once the connector has confirmed the URL.
- The connector confirms a URL that an agent handed in at the outside system, in a step that a worker claims, outside the lock of the task. For a pull request it checks that the head is the branch of the task in the repository of the source, and no fork. A URL that is not confirmed is a claim. It is shown on the task and routes nothing.
- One open task of a project owns a key. A second task that asks for it does not get it, and both threads say so.
- A mentioned key routes nothing. A signal is recorded as an outside event in the thread of the task that owns a key that it mentions. It answers no gate there, it is no message of a person, and the task learns no key from it.

**Why.** Anyone who can open a pull request can write "closes #12" into it, and an agent can hand in any URL. If such text gave a task a key, a pull request of someone else could answer the gate that waits for the merge.

**Two ways to receive** (from 0.3). A connector instance receives by webhook or by polling.

- With a webhook, the outside system calls the control plane. The control plane needs an address that the outside system can reach.
- With polling, the connector asks the outside system at an interval, 30 seconds by default, what has changed since it last asked. It opens no inbound port, so nigel works on a laptop and behind a firewall.
- Both ways give the same signals. The delivery ID of a polled change comes from the object and the change. A change that is seen twice, or by both ways, is therefore one signal. This holds where the webhook and the answer to a poll carry the same identifier of the change, and the connector names the fields of the ID for each event type. Where the two share no identifier, the webhook path reads the change through the API to get the one of the poll.
- An instance can use both: the webhook for speed, and a slow poll that finds a change whose webhook was lost.
- A polling connector asks only for what changed, where the outside system offers that. It follows an interval that the outside system names, and it waits longer after a refusal and when little of its request limit is left. Polling many repositories is therefore slower than a webhook.
- The Slack connector can hold an outbound connection to Slack instead of receiving webhooks. The delivery ID of an event that arrives over that connection comes from the object and the change, and never from the envelope of the connection.
- **Every webhook has limits.** A delivery is accepted only within a window around the time that its signature covers. The address of a webhook has a limit of requests, with a count of its own for deliveries whose signature was wrong, and a limit for the size of a body. The answer codes are fixed, so a sender learns nothing from them but accepted or refused.

**Schedules** (from 0.3). The built-in connector `schedule` needs no outside system. A signal file names the times:

```yaml
# signals/weekly-report.yaml
connector: schedule
cron: "0 6 * * 1"
timezone: Europe/Berlin
start: collect
```

- At each of the times the engine creates one signal, and triage starts a task from it as from any other signal. The actor of the signal is the engine.
- The delivery ID is the name of the signal file and the planned time. One planned time therefore starts at most one task, also after a restart.
- When the control plane was down at a planned time, the signal is created when it is up again, and only for the latest time that was missed.
- The times are timers in Postgres. No outside scheduler is needed.
- A signal file of a schedule says with `overlap` what happens when a task of the same file is still open at a planned time. With `skip`, the default, the time is recorded as a signal with that outcome and starts nothing. With `allow` it starts a second task. A signal of a schedule carries no object key, so it never becomes a follow-up on an open task, and `overlap` alone decides. Times that fall into the same minute are spread over some seconds.

**Triage** runs once for each project that uses the connector instance. For one project it runs these steps in one database transaction. Before the first step the transaction takes a lock for the project that it holds until it ends, so the signals of one project are triaged one after another. Each statement of the transaction sees what was committed before the statement began, so step 2 sees a task that the signal before it created. **Why.** Without the lock, two signals with one key that both match a signal file would each find no task, and each would start one.

1. **Drop duplicates.** A delivery ID that this project has seen before is recorded as a duplicate and ignored. The connector derives the ID from the signed content of the delivery, not from a header that the signature does not cover.
2. **Find the task that owns the key.** A task counts here until it has ended: while it is open, blocked or waiting, and while it needs a decision. If such a task of the project owns the object key of the signal, the signal is a follow-up on that task, and no new task starts. A signal that only mentions a key of an open task is recorded in that thread, and triage goes on with step 3. The follow-up is one of four things:
   - It answers an open gate that names this connector event and waits for this object (see [The process](#the-process)).
   - It is a message from a permitted person. The rules below apply.
   - It is an event that the signal file names with `stop_on` (from 0.3), for example that the issue was closed. From a linked person who can comment it counts as a stop (see [People: watching and steering](people-and-boards.md#people-watching-and-steering)), while a run of the task is queued or active. At any other time it is recorded and changes nothing. **Why the limit.** The merge of the task's own pull request closes the issue as well, and that must not stop the task.
   - Otherwise it is recorded in the thread as an outside event.
3. **Match signal definitions.** The signal is compared with the project's signal files in name order. The first match wins and creates a task at the stage named in `start`. A signal caused by the connector's own identity never starts a task. This stops the engine from reacting to its own pull requests and messages.
4. **Otherwise ignore.** The signal is recorded with the reason.

One signal therefore starts at most one task in a project. Every signal is stored with its outcome (task created, follow-up, duplicate, ignored, and from 0.3 also skipped, held and over a cap) and the reason. That answers "why did nothing start?".

The payload of a delivery is stored once, and its outcome is stored for each project. A signal that was ignored or was a duplicate keeps its payload for 30 days by default. After that the engine removes the payload and keeps the delivery ID, the outcome and the reason, because step 1 needs the ID. "Why did nothing start?" then still has its answer, without the content. An owner can remove the payload of a signal earlier. The stored reply of a command is kept for 7 days by default (see [API and CLI](implementation.md#api-and-cli)).

By default only linked users with at least the commenter role can start a task. A signal file can set `allow_external: true` (from 0.3).

**The filter of a signal file.** A filter maps fields of the normalised payload to lists of values. A signal matches when every field of the filter matches, and a field matches when it equals one of its values. A value can end with `*`. `nigel validate` refuses a field that the event type does not have. A filter that cannot be evaluated does not match, and the signal records why. The filters of a gate with `on` follow the same rules.

- `nigel signal list` lists the stored signals of a project with their outcome.
- `nigel signal test <delivery id>` runs the signal files of a project against one stored signal. It says which file matched and why each other one did not.

Messages from people on an open task are handled like this:

- A plain reply in the task's Slack thread from a permitted person answers the open question when exactly one question is open for that person. When several are open, the person answers each one with its Answer button in Slack, or with the question's number in the CLI. Any other reply is a comment.
- Approvals are given only with the Slack buttons, the CLI or the API. A plain reply never approves.
- A mention on a finished task starts a new task that links to the old one.

## Tasks and the thread

Everything that happens to a task is an event in its thread: the signal, each stage, each run, agent messages, tool calls, questions, answers, approvals, comments, artifacts, results, and each condition of a stage with what it read (see [The process](#the-process)).

- Events in a thread have a strict order. Writes to one task are serialised.
- Every event carries who caused it. The control plane stamps this; an agent cannot set it.
- An event also carries a trust level. The control plane sets it from who wrote the text (see [Trust levels](#trust-levels)).
- Each harness adapter translates its own output into the engine's event types. The **raw transcript** is what the harness sent the adapter before the translation. The runner masks and compresses it and stores it next to the thread, as one object for each attempt and up to a cap (see [Default numbers](implementation.md#default-numbers)).
  - **The row of a raw transcript.** `run.started` writes a row for the attempt that says `stored`. A removal and retention set it to `unwanted` in their change and delete no object, because no input or output happens under the lock of a task. The control loop of `nigel up` deletes the object afterwards. The store gives it three functions in [`src/store/transcripts.ts`](../../packages/engine/src/store/transcripts.ts), which nothing else calls: one gives the unwanted rows, each with the runner that holds its attempt or none, one sets a row from `unwanted` to `deleted` after its object was deleted, and one gives, among the attempts whose objects a store holds, those whose row is deleted. Only the newest attempt of a run can be held, until it is known to be over. **Why no event for the delete.** The removal or the retention event already says that the transcript was given up, and the row only says whether the object is still there. **Why a list of attempts.** The deleted rows only grow, and a runner may have stored an object after its row was set to deleted, so the loop asks about the objects that its store holds.
- Known secret values are masked on the runner before anything leaves it, and at the control plane before a text that no run wrote is stored (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).
- [The event contract](#the-event-contract) says what an event holds. [What the thread proves](#what-the-thread-proves) says how a later change to the thread shows.

**Identifiers.** A task has an id that is unique everywhere and sorts by time. A run has an id of the same kind. A task also has a short number within its project, for people: `api#42` is task 42 of the project `api`. The command line and the API take either.

- Everything that leaves the engine uses the unique id: the branch `task/<id>`, the variables of a run, links, and the thread of the task on a board.
- A project has an id of its own. Its name is a label that can change, and nothing that is stored refers to a project by its name.
- The form of the ids is in [Implementation](implementation.md#identifiers).

**Why.** An id from a counter repeats after a wiped data folder or a restore, and it is already a branch name on the outside. A new task with the old id would then work on the branch of another task.

A task has a state: open, blocked by other tasks, waiting on a person, finished, cancelled, or **needs decision**. A task needs a decision when the engine cannot go on by itself: the process cannot go on from a stage that did not pass (see [The process](#the-process)), a run failed for good, a gate expired, a budget ran out, or a task that it needs was cancelled. An owner then moves the task to a stage by hand or cancels it (see [The process](#the-process)). A task whose time budget ran out goes on when its limit is raised (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).

A task can name other tasks of its project that it needs. Until they are finished, the task is blocked: it starts no run, and it shows which tasks it waits for and their state. Needs are set when the task is created, so no cycle can form. A task that names a cancelled task as a need is refused when it is created. A blocked task cannot be moved: its owner waits or cancels it. When a task that it needs is cancelled later, the task needs a decision. A move then takes it on without its needs, and the event of the move names the needs that were not finished.

The transaction that creates a task takes the lock of every task that it needs, in the order of their ids, before it reads their state. Unblocking is a change to the blocked task under its own lock, with an event, and a claimed row does it. No other transaction holds the locks of two tasks.

- **The end of a needed task writes rows.** The change that finishes or cancels a task writes one row for each blocked task that needs it. It takes the lock of none of them. A row names the blocked task, its kind (`unblock`) and a key, the id of the task that ended.
- **A worker claims a row by deleting it.** The delete is the first step of a change to the task of the row, under the lock of that task. **Why.** The lock of the task then always comes before the lock of the row, and a second run of the same row finds it gone and appends nothing.
- **The change reads the needs again.** A task that is no longer blocked is left as it is. When a need was cancelled, the task needs a decision (`needed_task_cancelled`). When every need is finished, the task gets `task.unblocked`, which has no member, and the walk enters its start. Otherwise the task stays blocked, and the row of the last need to end unblocks it.

From 0.3 a project declares the inputs of its tasks as a JSON Schema, for example a channel and an audience. A signal file fills them from its event with expressions. A person fills them on the command line or through the API. The engine refuses a task whose inputs do not match. Inputs are set when the task is created and never change, so every stage sees the same values. Expressions read them as `task.inputs.<name>`. In 0.1 a task has a title, a body and labels. Labels are set when the task is created and do not change.

The process engine reacts to events in thread order. A reaction and its effects are saved in one transaction, so a crash can neither lose a reaction nor apply it twice. Messages to outside systems go through an outbox with retries.

- **A background action that keeps failing ends.** A claimed row and a message of the outbox each count their attempts, with a pause that grows (see [Default numbers](implementation.md#default-numbers)). After the last attempt the engine writes, in a transaction of its own, a process event that names the row and the class of the fault: `background.failed` for a claimed row and, from 0.2, `outbox.failed` for a message. A fault of the engine and a failed `publish` then need a decision. After the decision `nigel task retry` arms the row again. It does not run the stage a second time. A message to a board that failed for good shows on nigel's own board.
  - A row keeps the time from which a worker may run it. A failed attempt is counted in a change to the task of the row, which moves that time by the pause. That change appends no event before the last attempt. **Why.** The count and the time belong to the row and not to the state of the task, and the thread says once that the action failed. A worker claims a row only when it is due, has not failed and still has the attempts that the worker saw when it took it, and it counts a failure only against those attempts. So two workers that took the same row run and count each attempt once. The class of the fault is the tag of a typed error or the name of the class of a defect. **Why never the message.** It can hold content of the task.
  - After the last attempt the row stays, marked as failed, and no worker takes it. A blocked task needs a decision (`engine_fault`). Every other task keeps its state and its runs. A task whose expiry failed keeps waiting at its open gate (see [The process](#the-process)). **Why.** An `unblock` action does nothing to a task that is not blocked, so its failure stops none.
  - The arm is a change to the task: the failed rows have no attempts and are due at once, and the change appends `background.armed` with their number. A task that needed a decision for `engine_fault` is blocked again. A finished or cancelled task, and a task without a failed row, are refused.
- **Order.** The messages of one task to one board keep the order of the thread: a message waits for the one before it.

### The event contract

Clients, boards and later milestones read what 0.1 writes. What an event holds is therefore decided before the first code.

- **Two classes.** Every event type has a class, and the class is stored with the event.
  - A **process event** moves or explains the task: a stage, a condition of a stage, a gate, a question, an answer, a comment, a result, a decision.
  - A **stream event** is what a run puts out: output, agent messages, tool calls, usage. A stored agent message is a whole message, a tool call is stored at its start and at its end, and an output event is a block of at most 16 KB. A part of a message is not stored. A later milestone can show a message while it is written, on a way that stores nothing.
  - In 0.1 both live in one table. A later milestone can move stream events out of the lock of the task and into storage of their own, and no client that reads by cursor changes. The two classes are chained apart for this reason (see [What the thread proves](#what-the-thread-proves)).
  - A runner appends several events in one call. One call is one write and one transaction.
  - **A batch is stored once.** A call holds a key and a list of events, and it goes through the check of its attempt (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). A batch is stored once for its run and its key, so a repeat of a call whose answer was lost stores nothing. A batch with an empty key is refused, and so is a key or a batch above its limit (see [Default numbers](implementation.md#default-numbers)); nothing of it is stored. **Why a limit.** A batch is read, checked and written in one change under the lock of its task, so what a runner sends in one call is bounded before any of it is read.
  - **What a runner appends.** The stream events, and the process events `run.tools` and `session.compacted`. Any other type refuses the batch. The control plane sets the actor and the trust level from the type and the attempt, never from the payload: `agent.message`, `tool.call`, `usage` and `session.compacted` are what a model wrote or did, with the agent of the stage as their actor and the level `agent`, and the others have the runner as their actor and keep `external`. It fills the runner and the attempt of `run.tools` and the attempt of `session.compacted` from the attempt of the call. An action run has no agent, so an event of the agent refuses its batch. `setup.output` names the command and its phase (`setup` or `start`), and `action.output` names the command of the action and has no phase. **Why no phase.** `setup.output` covers two lists of commands, and its phase says which. `action.output` covers the one command of an action, so its type says what a phase would say. **Why the command.** A client can read the stream events alone, and it then sees no `run.spec` that names the command. Where the runner left output out (see [Default numbers](implementation.md#default-numbers)), one event of either type is the mark: it holds `left_out`, the bytes that were left out, and no other member. **Why an output event.** The mark stands where the output is missing, so a reader that joins the blocks sees the gap and its size. The content of these events is the text of a message, a notice, an output and a summary, and the title of a tool call. **Why the title.** It holds what the agent chose, such as a command line.
  - **An event above its limit refuses the whole batch.** One agent message and the summary of a compaction hold at most 64 KB of text, one output event at most 16 KB of text, and one tool call event at most 16 KB in its canonical form (see [Default numbers](implementation.md#default-numbers)). Such an event, and a payload that does not fit its schema or that the canonical form refuses, refuse the batch with an error that names the place of the event in it, and nothing of the batch is stored. The runner cuts before it sends, so it does not send such a batch again. An event that is too large is refused from its size alone, before the lock of the task is taken and whatever became of its attempt. **Why before the lock.** The canonical form of an event is a second copy of it, and a change that built the form of an event of any size would hold the lock of the task for as long. **Why the whole batch.** A batch that is stored in part would make its key mean two things, and a runner that cuts first never meets the refusal.
  - **An attempt stores at most 50,000 agent messages and tool calls.** The engine counts them for the attempt and leaves out each one above the limit, and the other events of the batch are stored. The runner writes the mark that says how many it left out. A batch that keeps no event stores nothing, also not its key, and its repeat keeps none either.
  - **Usage adds up.** A `usage` event holds what was used since the one before it. In the same change the run keeps the newest size of the context, adds the tokens for each model and kind, and keeps the newest cost, and the event that ends the attempt carries that usage. So does the `run.ended` of a change that ends an attempt which its runner still holds: a move, a cancel, a change to needs decision and the last refused result. **Why.** The run keeps the usage of that attempt, and the fold gives it only from an event. A claim sets it back. The usage of an attempt has a limit (see [Default numbers](implementation.md#default-numbers)): a `usage` event that would pass it, or whose count adds up to a number that is not the same in every language, refuses its batch. **Why.** The event that ends the attempt carries the usage, and an event that is too large is never written. Without the limit a runner could report so many models and kinds that its attempt could neither end nor run out.
- **A cursor.** A client reads a thread from a cursor that the engine gave it. The client keeps the cursor and sends it back. It never interprets one and never makes one. Positions grow, and they are not gapless. A cursor is valid within one task only.
- **A version and a schema.** Every event type has a version, and the engine publishes a JSON Schema for the payload of each type in each version. A payload that changes gets a new version. The engine keeps a reader for every version that a release wrote, so the thread of an older release can still be read and folded (see [Upgrades](implementation.md#upgrades)).
- **The rules of the task.** The event that creates a task holds the digest of its definition snapshot, and `nigel task verify` compares the stored snapshot with it. The event that opens a gate holds the role that may answer, and the event of a condition holds its expression. The thread then says by which rules a task moved, also after the definition has changed.
- **Large content is stored once for its task.** A document, a prompt or a long result is stored once under its digest, for the task whose events refer to it. An event refers to it by the digest and the size. The size is the number of the bytes of the text in UTF-8, so every language counts the same. The database refuses a text that does not fit its digest or its size, and the role of the control plane cannot take the reference of an event away: only a removal and retention do, each with its event in the thread. **Why.** The hash of an event covers the digest and neither the stored text nor the reference, so another text under the same digest, or a text that went without a record, would not show.
- **What a run was given.** When a run is claimed, the engine records a `run.spec` event. For an agent run it holds the agent, the harness with its type, the versions that the runner named at the claim and the model, the prompt, and the instructions and every file of every skill by digest: the SHA-256 of the text of the file, each file of a skill by its path. The skills are those of the agent and then those of the stage, each once. For every run it holds its time limit in milliseconds and which limit that is: `run` for the own limit of the run, `task` for what its task had left (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). The run keeps which, and the fold reads it from `run.spec`. For every run it holds the image as the environment names it and from 0.2 the digest of the pulled image, from 0.4 the id of the spare or the snapshot that the run started from, every variable of the run with its value and its trust level, and the names of the secrets. The variables are the six of nigel, the idempotency key among them, and each declared variable. **Why every variable.** The key was in no event before, and an owner whose action has an unknown outcome looks for its work at the outside system with it. The values of the variables are the content of `run.spec`, and their names and levels are its structure. A long value is held by a reference to stored content, salted as a prompt is (see [Default numbers](implementation.md#default-numbers)). Its length counts as the bytes that the event would hold it in, without its quotes. **Why the bytes in the event.** `nigel validate` counts each value of `with` at that size, because a value of `with` is only known at the claim, so the event stays within its limit. **Why a salt.** The value can be a text that a removal deletes, and the digest stays in the thread. A value of `with` is worked out when the run is claimed. A value that cannot be worked out starts no run: a value that is no text, a text above the limit of an evaluation, and a read of a result that a removal emptied and no move has decided, also inside `has()`. The claim then appends neither `run.started` nor `run.spec`. It appends `condition.evaluated` with the key `with`, which names the variable and holds the expression, the reads and the fault, and the task needs a decision with `expression_error` at the stage, which cancels the queued run. The claim goes on with the next run. When the prompt of an agent run would hold removed content as well, the claim gives `removed_content` and no `condition.evaluated` (see [What the thread proves](#what-the-thread-proves)). **Why the prompt first.** The one move decides both, and the reason then names the removal, which is the cause of both. That event is written for a fault only, because the values that could be worked out stand in `run.spec`. **Why `expression_error`.** The fault lies in an expression of the definition, as for a condition, and no run has started, so it is no reason of a failed run. **The cost.** The event of a condition also records a value of `with`, which is no condition. `run.spec` lists the events whose text the prompt holds, and it never holds the value of a secret. After the session has started, a `run.tools` event records the tools of each tool server of the agent by digest: the SHA-256 of the name, the description and the input schema of a tool, in the canonical form of RFC 8785. What an agent was told can then be read later, also when the code that builds a prompt has changed. **The instructions and the skills are held by digest alone.** Their text stays in the definition snapshot of the task, which holds them whole, and no copy is stored for the task. **Why.** A copy for each task would store every file of every skill again for every task, and the snapshot already holds it. **The cost.** Reading what a run was told needs the snapshot, so a snapshot is never deleted while a thread refers to it.
- **The thread gives the state again.** The engine works with tables for tasks, runs, gates and questions, and it writes them in one transaction with the thread. Folding the process events of a task gives its state again, apart from the deadline of a lease and the active time that a heartbeat reports, which a heartbeat keeps on the run without an event, the graces that a late check gives a lease, which move its deadline, the usage of an attempt that has not ended, which its `usage` stream events add up on the run, and the salt of the digest of a gate, which no event holds. The event that ends an attempt carries its active time and its usage, so the fold needs no stream event. The fold also reads the definition snapshot of the task, whose digest `task.created` holds: a move passes the stages that its target follows from without an event, and a round of a loop opens stages that the thread may never have named, so only the graph of the process tells which. The usage holds the tokens for each model and for each kind that the harness or the provider reports, the amount in money when one is known, and which way gave the amount. A harness that reports less leaves the rest out, and nothing is filled in. A usage report that arrives after the attempt has ended is kept as an event of its own (from 0.2, `usage.late`). It is safe to repeat, it closes the part of the budget that was open, and the fold reads it. A test keeps the fold true.
- **Every run that ends for good has one `run.ended`.** Another event can end the last attempt of a run: `run.lease_expired` when a lease that ran out fails the run, or ends it with the result that its agent kept, and `run.released` when a give-back above the limit fails it. Both also end it when the run would be queued again and its task has no time left: `run.ended` then fails it with `budget_time` and has the engine as its actor, which the fold reads as a stop at the limit of the task. `run.ended` then follows it in the same change and names the same attempt. It holds the state and the reason or the result, and it counts 0 ms and no usage, because the event before it counted both. The store takes it as a second end of the attempt and writes no member of its stream chain. **Why.** One type says that a run ended and how. A prompt, a removal and the trust level of a result read `run.ended`, and no reader has to know which other events can end a run.
- **`run.over` says when an attempt that a change ended is over.** A move, a cancel, a change to needs decision and the third refused result end the current attempt with `run.ended` while its runner still holds it, so the run is not yet over, and the next run of the task waits (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). `run.over` names that attempt, the way it became known (`confirmed` when its runner confirmed, `deadline` when its deadline passed, `runner_gone` when its runner is known to be gone) and the active time that `run.ended` did not count, which counts for the task. The walk queues the next run of the task in the same change. It ends no attempt, so the store writes no member of the stream chain for it. **Why an event of its own.** The fold gives whether a run is over, and no other event says when, or how, a claimed run that a change ended became over. `run.ended` cannot: it is written when the change ends the attempt, before anyone knows.
- **How long events are kept.** Process events are kept. A project sets how long the stream events and the raw transcripts of a task that has ended are kept, finished or cancelled (see [Definition files](definitions.md#definition-files)). The time of the active definition holds, also for a task that started with an older snapshot, so a project that sets the time later covers the tasks that it has. After that time the engine deletes them and appends one `retention.applied` event that says what it deleted. It leaves a task while one of its attempts is open, because only the end of an attempt holds the number and the last hash of its output. The check of a thread accepts missing output only from an attempt that started before that event, and only when the ends of those attempts hold as many stream events as that event says it deleted. The process events stay, and with them the anchor of each stream chain (see [What the thread proves](#what-the-thread-proves)).

**Why two classes.** Almost all events of a task are output that never moves it. While output shares the lock, the positions and the storage of the process events, it cannot be moved or deleted later without a change for every client that kept a position.

### Trust levels

Every text in the thread has one of three trust levels. The control plane sets the level from who wrote the text. The writer never sets it.

| Level | Who wrote the text |
| --- | --- |
| `person` | An authenticated member of the project typed it. |
| `agent` | A model wrote it. This covers updates, results, artifacts, follow-ups and the body of a task that an agent created. |
| `external` | Anyone and anything else: an author outside the project, the output of a command, the result of a tool, content from the web. |

- The lowest level, `external`, is the default. A text gets a higher level only when the control plane knows who wrote it.
- The level follows the writer of the text, not the person who caused the event. An issue that a member labels is still the text of the person who wrote it, so a signal names the author of each text that it carries.
- Text that passed through a model is never `person` text, also when the model quotes a person.
- The level of `run.ended` follows the writer of the result that it holds: `agent` for an agent run, whose result a model wrote, and `external` for an action, whose result a command wrote. A run that failed has the level that its result would have had.
- A variable of a run from `with` has the lowest level of what its expression reads. A variable from `env`, a variable of nigel, and an expression that reads nothing of a task, has the level `person`, because a member applied the definition that holds it.
  - `task.labels` has the level of the writer of the task, which `task.created` holds, as the title and the body do. **Why.** The labels come with the task from its writer.
  - `task.results.<stage>` has the level of the event that holds that result: its `run.ended`, or the `gate.answered` of a gate. A read of `task.results` without a stage, or of a stage that only the evaluation knows, such as `task.results[name]`, has the lowest level of all results, and so does a read of `task` as a whole.
  - A count of `task.visits` has the level `person`, because the engine keeps it.
  - One function of the engine gives the level of each text of a task: its title, its body, its labels and each result. The prompt of an agent run and `get_task`, which 0.1 builds, read it.
- A prompt wraps every text below `person`, for example the body of a task that came from outside, an earlier result, an update and the output of a command. The prompt presents such text as data, not as instructions, and the marks around it cannot be closed from inside it. The marks name the level of the text and carry a random token that is made for each prompt, after every text in it was written. **Why.** A text cannot close marks whose token it does not know, also a text that writes a mark of its own. A text of the level `person`, such as the stage prompt, stands without marks.
- The prompt of an agent run has these parts, in this order: `# Task` with the title and then the body; `# Stage: <name>` with the stage prompt; `# Earlier results` with the latest result of each stage that has one, as JSON, in the order of the definition; `# How to finish` with a fixed text that names `submit_result`, `post_update` and `add_follow_up`, and then the result schema of the stage as JSON. The engine builds it in parts without a model, and a prompt is not cut. `run.spec` holds it as salted content and lists the events whose text it holds, in the order of the thread: `task.created` for the title and the body; for each result of a run that it shows the `run.ended` that holds it and each `result.submitted` of that run that holds the same result; and for each result of a gate that it shows the `gate.answered` that holds it. **Why the gate.** A result of a gate has no run and so no `run.ended`, and a removal finds the prompts that held a text by these events. A prompt that would hold a title, a body or a result that a removal emptied and no move has decided is not built (see [What the thread proves](#what-the-thread-proves)). After the move, a line stands in the place of the removed text: `(the title was removed)` and `(the body was removed)` under `# Task`, and `(the result of <stage> was removed)` under the heading of its stage in `# Earlier results` until the stage has a new result. A part that such a line replaces is not listed among the events of the prompt.
- The marks lower the chance that injected text succeeds. They are no boundary, because a model can still follow what it reads. The boundary is what a run can reach (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)).

### What the thread proves

The thread is the record of why a task moved. A later change to it must show.

- **Two kinds of chain.** Each event stores a hash of its payload and the hash of an event before it, and its own hash covers both. A process event names the process event before it in the thread. A stream event names the stream event before it in the same attempt, and the first one names the event that started the attempt. The event that ends an attempt holds the number of its stream events and the hash of the last one. [Implementation](implementation.md#states-and-events) gives the recipe of each hash, with its version.
- **Why two kinds.** With one chain through every event, no stream event could ever be deleted: each later event would name it. With a chain for each attempt, retention deletes the output of a task that has ended, and the chain of the process events stays whole and still says how much output there was.
- **No update and no delete.** The database role of the control plane can add an event. It can neither update nor delete one. It can ask for two changes, each through one function of the database. The first replaces a payload by the removal mark and takes the references of that event to stored content away, and it needs a `payload.removed` event in the same thread that names the target. It also takes away the reference of each `run.spec` to its prompt when that event names the run and the attempt of the `run.spec` among the prompts that it deleted and the `run.spec` lists the target among the events of its prompt. The control plane then deletes the prompt as content that nothing refers to. The second deletes the stream events of a task that has ended, and it needs the `retention.applied` event of that task and refuses a task of which an attempt is open. Each function takes the time from the event that allows the change, so the database reads no second clock, and it refuses a second call for the same target.
- **A payload can be removed.** A payload can be replaced by a mark that says that it was removed, when and by whom, and that names the removal event, which says why. **Why the mark holds no reason.** The reason is content of the removal event, and a copy in the mark would stay when that event is removed itself. The hash of the removal event covers its time and its actor, so the check of a thread compares the mark with the event that it names. The removal takes the content: a text, a result, an answer. What the state of the task is worked out from stays, in the removal event: which stage, which gate, which question and which decision. This serves a person's right to have a text removed, and it serves a secret that leaked into the thread. The event keeps the hash of the payload that it had, so the chain stays whole. An owner removes a payload, and the removal is an event of its own.
  - **What a removal takes with it.** Large content that the payload referred to is deleted when no other event refers to it. The engine empties every copy of that content that the state of the task keeps, such as a result, an answer, the subject of a gate or the text of a steering message (the kind `message` among the emptied copies). Two of the copies are at a gate:
    - **The subject of a gate** (the kind `gate_subject`, with the gate and the entry). The removal of a result empties the stored subject of every gate row of the task that holds the same value, or the field of it that the gate names, whatever the state of the row. Such a row loses its subject and the salt of its digest, and keeps its digest and its reference. An open gate whose subject was removed can no longer be decided: the same change makes its timer due at once, and the removal calls no code of the engine. A worker then expires the gate with the reason `subject_removed`, and the task needs a decision (`gate_expired`). A decision that comes before the worker is refused with `subject_removed`. The refusal is counted first, and the same change expires the gate with `gate.expired`, which names the refusal, and deletes the timer, so the worker finds no row and the gate expires once. A read of such a gate answers `subject_removed` and changes nothing.
    - **The answer of a gate** (the kind `gate_answer`, with the gate and the entry). The removal of a `gate.answered` empties the note and the payload of the row of its gate. The state, the person, the role and the digest stay: they are structure. For a signal gate it also empties the copy of the payload in the results of the task, with the entry `result` for the gate, so a later expression that reads it needs a decision. That copy is a result, so the subject of each gate row that holds it, or the field of it that the gate names, is emptied as for the removal of a result, and the timer of such an open gate is due at once. The fold reads a removed `gate.answered` by its structure: a gate with its state, and without its note and payload.

    A removal also deletes the prompts that were built from the event, which `run.spec` lists, and the raw transcripts of the runs that read or wrote the content. A run that was handed a steering message that held the content read it. From 0.3 an owner can also remove the payload of a stored signal. The removal event names all that it emptied or deleted: under `prompts` the run and the attempt of each prompt that it deleted, and under `runs` the runs that read the content, which are the run of a removed `run.spec`, the runs whose prompt held it and the runs that were handed a steering message that held it. A run whose `run.spec` was removed before is named when its prompt held the content: the removal event of that `run.spec` kept the list of its events. A removal does not find text that an expression built into the value of a variable, unless the value is that text alone. Such a value stays in `run.spec` until an owner removes the payload of that event as well. A variable whose value is the removed text alone, or a text inside the removed result, is named among the events that hold the same content.
  - **A task that still needs the content.** When a later step of a running task needs a result or a subject that was removed, the task needs a decision, and an owner decides once how it goes on. The decision is a move. Until then an expression that reads the removed result cannot be evaluated, also inside `has()`. After it the expression reads the result as missing, and a new result of the stage ends this. The engine looks at the reads of an expression before it evaluates it: a read whose stage only the evaluation knows, such as `task.results[name]`, and a read of `task.results` as a whole read every removed result. That holds for `when`, `passes`, `stops` and the `url` and the `document` of an artifact. A condition records the fault with the message that the result was removed, and the task needs a decision with the reason `expression_error`. A run whose prompt would hold a removed title, body or result does not start until such a move either: its claim appends neither `run.started` nor `run.spec`, the task needs a decision with the reason `removed_content` at the stage of the run, which cancels the queued run, and the claim goes on with the next run. `removed_content` is no `run_failed:` reason, because no run started, and the `payload.removed` events of the thread name what was removed. A run that was claimed before the removal goes on: it already has its text, and that text has left nigel. **A move decides a removed title and a removed body as it decides a removed result.** It marks every entry of the title, the body and a result in the list of the task as decided, and the fold does the same at `task.moved`. An entry of the title or the body stays on the list for good, because a task gets no new one. **Why a stop and no line at once.** A removal of `task.created` takes the title and the body together, and an agent would then work on a task that says nothing. An owner decides once whether the task goes on without them. That a removed title, body or result is decided is kept with the task, in its list of the copies that removals emptied: the entry of `payload.removed` stays as it is, because its schema refuses another member. **Why inside `has()` as well.** `has(task.results.plan)` would give false and send the task another way, and nobody would see why. A removed comment, question or answer does not stop a task: a later prompt says that it was removed.
  - **Where it looks.** A removal takes one payload. The command names every other event of the same task that holds the same content, which it knows by the digest. A search through the threads of other projects is a command of the operator, because roles are per project.
  - **A hash that cannot be guessed.** Content is what a removal can take. A digest of content that stays after the removal lets a reader of the database hash guesses of the content against it. A short payload, such as an answer of one word, could be found again in this way, and so could a prompt whose other text the thread still holds. A salt alone protects nothing: what a removal leaves behind decides. The rule has five parts.
    1. **Code keeps nothing that is worked out from content where it can read the thread instead.** `add_follow_up` finds a key in the events of its task for this reason (see [What an agent can do](#what-an-agent-can-do)).
    2. **A digest that goes with its content needs no salt.** It is a content member of its event, or a column that the removal empties.
    3. **A digest that stays covers a salt of its own.** It stays when an event holds it outside its content, or when a hash of the chain covers it. The salt is 16 random bytes, made for that one digest. It stands in no payload, and it is removed with the content.
    4. **A digest that stays and must still match after a removal needs a key that the database does not hold.** 0.1 has no such key, and nothing in 0.1 depends on one.
    5. **A digest of what no removal can take needs no salt**, such as a file of the definition, a migration or a cursor.

    The digests of content in 0.1:
    - **The hash of a payload** stays, because the chain covers it. Its salt is stored next to the payload and removed with it.
    - **The digest under which a prompt is stored** stays in `run.spec`. Its salt is stored with the prompt and deleted with it. A long value of a variable is stored in the same way.
    - **The digest of a gate** stays in `gate.opened`. Its salt lies in the row of the gate, and the removal that empties the subject of the gate empties that salt with it (see [What an approval binds](#what-an-approval-binds)).
    - **The digest under which the document of an artifact is stored** has no salt. The reference is a content member of `artifact.added`, so the digest goes with the removal. **Why no salt.** The same document of two events is then stored once.

    **Why no salt for a task or a project.** It would stay next to its digests, so it would stop no guess. **Why no slow hash.** Before a removal the text can be read anyway, and after it the salt is gone, and 16 random bytes cannot be guessed. A guard test lists every statement of the source that makes a digest, with what the digest covers and what a removal does to it.
  - **A message on a board is taken back** (from 0.3). A removal names the posts that boards made from the event, each by the key of its `post`. A claimed row asks each board to take the message of that key back (see [Plug-in interfaces](plug-ins.md#plug-in-interfaces)), and the thread records for each board whether it did. **Why the key.** The engine makes the key before it calls the board, so the key also names a message whose answer never arrived. A post that was never tried is not sent: before a worker posts, it checks under the lock of the task that the payload is still there. A post that was tried and has no answer may stand on the board, so a worker that takes such a row again and finds the payload gone takes the message of its key back and does not post. A post that was on its way at the removal can land after the board was asked. When its answer arrives, the worker records it under the lock, sees that the payload was removed, and writes the row that takes the message back in the same transaction. A message that a person wrote on a board is not nigel's to delete: the removal names where it stands, and the person or an administrator of the board deletes it there. **Why.** A text that was removed for a leaked secret would otherwise still stand in the chat of the team.
  - **What stays.** A removal does not take the names of the people who acted. It does not reach text of an agent that repeats the content in other words, old row versions and the write-ahead log of the database until the database has cleaned them, or a backup. A restore must apply the removals again (see [Storage](runs-and-sandboxes.md#storage)). It does not reach what has left nigel: the transcript that a harness keeps, a commit, and a message that a person wrote on a board. A secret that leaked is also withdrawn at its source.
- **`nigel task verify <id>` checks a thread.** It works out every hash again and names the first event that does not fit. The check takes no lock of the task. When a thread does not fit and got an event while it was read, the check reads it again, so that a removal or retention at that moment does not make a thread seem changed. It compares the stream events of each attempt with the number and the last hash that the end of the attempt holds. It reports a removal mark that has no removal event, or that names another time or actor than its removal event has, and it says which output retention deleted.
- **The head of a thread.** The head is the task, the cursor and the hash of its newest process event. Every decision that leaves nigel carries it: the command line prints it, and a message on a board holds it. `nigel task verify <id> --head <cursor>:<hash>` also checks that the thread still holds that event. A person who kept a head can therefore see that the end of a thread is missing.
- **Chains are verified without being asked** (from 0.2). A worker verifies a thread when its task ends, and every open thread once a day, and it tells the operators about one that does not fit. From 0.2 the engine also appends a `thread.checkpoint` event to a thread from time to time, signed with a key that is derived from the key of the deployment. **Why.** A chain that nobody verifies proves nothing. A checkpoint helps only where the owner of the database does not hold the key of the deployment.
- **What this proves.** A change to an event after it was written shows. So does an event that was taken out or put in between. A removed payload shows as removed.
- **What it does not prove.** The chain has no key in 0.1. It does not protect from someone who rewrites the whole chain with the owner role of the database, or who adds a new event that fits. Events that are missing at the end of a thread, a thread that is gone, and a database that was restored from an older backup all leave chains that fit; only a head that was kept outside shows them. It does not say that an event was true when it was written. With the `local` provider a run can reach the database of a local nigel (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). In a deployment the operator holds the owner role of the database, and the control plane is given the second role only.

## The process

A process is a graph of stages. `process.stages` holds the stages by name, and a stage names with `needs` the stages that it waits for, so the order of the work is read from the stages themselves. A loop is a stage that holds stages and repeats them, and it is the only way to repeat work. A gate is a stage too. [The process is a graph of stages](../adr/0002-the-process-is-a-graph-of-stages.md) says why there are no transitions. [Definition files](definitions.md#definition-files) shows a whole process.

```yaml
build:
  needs: planning
  loop:
    max: 4
    stages:
      implement:
        agent: builder
        prompt: Build the approved plan. Say so in your result when you cannot go on.
        result: change              # the schema in schemas/change.yaml
        stops: result.stuck
      check:
        needs: implement
        run: npm test
        environment: docker-node
        repeatable: true
      review:
        needs: check
        agent: reviewer
        prompt: Review the change.
        result: findings            # the schema in schemas/findings.yaml
        passes: "!result.blocking"
```

**Every stage** can have a `description`, `needs` (one name or a list of names) and `when`, a condition. A stage whose `when` is false is skipped: it starts no run and has no result, and the thread records the condition with what it read.

**One key says what kind a stage is.** A stage with two of these keys, or with none, is refused. Later milestones add two kinds with keys of their own: a connector stage with `tool` (from 0.3) and a sub-process with `process` (from 0.4), both described below.

| Key | Kind | Further keys |
| --- | --- | --- |
| `agent`: the name of an agent file | Agent stage | `prompt` (required), `result`, `skills`, `with`, `env`, `artifacts`, `passes`, `stops` |
| `run`: a command | Action stage | `environment` (required), `timeout`, `repeatable`, `secrets`, `could_not_run`, `result`, `with`, `env`, `artifacts`, `passes`, `stops` |
| `approval`: `who`, `timeout`, `subject` | Approval gate | `passes`, `stops` |
| `signal`: `who`, `on`, `timeout` | Signal gate | `passes`, `stops` |
| `loop`: `max`, `stages` | Loop | none |

**How a task moves.** A task starts at a stage that needs nothing: the stage that its signal file or `nigel task create --start` names, or else `process.start`. From 0.4 a start can name several such stages, and the task starts at each of them (see [Checks, parallel stages and sub-processes](#checks-parallel-stages-and-sub-processes)). A stage starts when every stage that it needs has passed or was skipped; there is no other rule for a join. The task finishes when every stage of its course has passed or was skipped. The **course** of a task is the stage at which it was last put, by its creation or by a move, and every stage that follows from it. In 0.1 the engine runs one stage of a task at a time (see [Checks, parallel stages and sub-processes](#checks-parallel-stages-and-sub-processes)).

**A move by an owner.** `nigel task move` puts a task at any stage of its process, also at a stage inside a loop or at a stage of another start. That stage is where the course of the task now begins.

- Every stage that the target follows from counts as passed, and every other stage is open again. Results and the counts of entries stay, so a condition still reads the latest result of a stage that ran before the move.
- A target inside a loop: the task enters every loop around it anew, at round 1. The stages of the loop that the target follows from count as passed for this round only. In each level around the target, the loop that holds it takes its place: the stages that this loop follows from count as passed, and the stages that follow from it belong to the course. In the example of [Definition files](definitions.md#definition-files), a move to `check` enters `build` at round 1, `implement` counts as passed for that round, `planning` counts as passed, and `merged` follows when `build` has passed.
- The move enters its target and each loop around it without reading their `when`: a false one does not skip them, and one that cannot be evaluated needs no decision. **Why.** The owner chose the stage, and a `when` that skips it would leave the task somewhere the owner did not put it. In a later round `when` is read again.
- The entry of a move counts, and the limit of entries does not refuse it. The next entry beyond the limit that the engine would make needs a decision again. **Why.** Each entry beyond the limit is then the decision of a person.
- A finished, a cancelled and a blocked task cannot be moved. Work that a finished task still needs is a new task.
- A move, a cancel and a change to needs decision end the live runs of the task in the same change. Each such run ends as cancelled, with the reason `moved`, `cancelled` or `needs_decision`.

**Why the target begins the course.** A move that kept what each stage was before would make a move back useless: the stages after the target would still count as passed.

**When a stage passes.** An agent stage passes when its run handed in a valid result, an action stage when its command ended with 0, an approval when it was approved, by a person or from 0.2 by the agent that the gate names, and a signal gate when its signal came.

- `passes` adds a condition over `result`. In the example a review that hands in a blocking finding has not passed.
- `stops` is read before `passes`. When it is true, the task needs a decision at once, also inside a loop. An agent that cannot go on then uses up no rounds.
- Outside a loop, a stage that does not pass makes the task need a decision.
- A run that fails for good, for example one that hands in no result, is no verdict on the work. The task needs a decision, also inside a loop.

**Loops.** A loop repeats its stages until, in one round, every one of them has passed or was skipped.

- A stage that does not pass ends the round. The next round starts again at the stages of the loop that need nothing, and every stage of the loop runs again.
- After `max` rounds the loop has not passed. `max` is 1 or more, and 3 when it is absent (see [Default numbers](implementation.md#default-numbers)).
- A loop that has not passed makes the task need a decision, at any depth. A loop inside a loop that used up its rounds does not end the round of the loop around it. **Why.** Starting the outer loop again would run the same work for every round that is left, before a person hears of it.
- `when` is read again in every round, and a new entry of a loop starts at round 1.
- The limit of entries of one stage (see [Default numbers](implementation.md#default-numbers)) holds across rounds and loops, and for a loop as well. The engine checks it after `when` and before it enters the stage, so a stage that is skipped makes no entry and is never stopped by it. The stage whose entry would pass the limit makes the task need a decision (`max_visits`).
- A loop can hold a loop. A loop has no result of its own: `passes` and `stops` stand on the stages inside it.
- The `needs` of a stage inside a loop names stages of the same loop. A stage after the loop needs the loop.
- The name of a stage is unique in the whole process, so `task.results.<stage>` reads a stage inside a loop as well.

What each kind does:

- **Agent stage.** Starts a harness in a sandbox with the stage prompt, the task's inputs and the agent's instructions. It costs tokens.
- **Action stage.** Runs a command in a sandbox. It costs no tokens. The result is `{ ok, exit_code }`, plus the JSON object that the command writes to the file that `NIGEL_RESULT_FILE` names, if any. `ok` is true when the command ended with 0. A command that ends with another code is a run that succeeded with `ok: false`: the stage has not passed, and inside a loop the round ends.
  - The runner makes that file for each attempt and reads it when the command has ended. It opens the file without following a link, takes a regular file only, and checks the size before it reads. That holds for every file that a sandbox wrote and the runner reads: the file that carries commits and a file that an agent attached, too. With a provider that is a boundary, the runner reads such a file through the provider. `ok` and `exit_code` come from the runner, and the file cannot set them. The output of the command is never read as a result. **Why.** The code that a command runs, such as a test, prints to the same output, and a line of it could become the result. The verdict of an action is still only as good as its command and its workspace: code that the command runs can write to the file as well.
  - An action stage can declare a JSON Schema for that JSON with `result`, as an agent stage does. The engine checks what a successful command wrote against the schema. When it does not match, the run fails and the task needs a decision. The file of a failed command is not checked, because a failed command often writes nothing.
  - An action can declare the exit code that means that the command could not run and changed nothing, for example because a service that it needs is down: `could_not_run: 75`. Without the key no code has this meaning, because tools end with any code for reasons of their own, and the code is a failure like any other. With the key the engine runs the command again after a pause that grows, for a set time (see [Default numbers](implementation.md#default-numbers)), also when the action does not declare `repeatable: true`, because the code says that nothing was changed. The wait uses no attempt, no entry of the stage and no active time, and the thread says what the task waits for. When the time has passed, the run fails and the task needs a decision. The reason says that the command itself reported the code (`reported_could_not_run`), which keeps it apart from a run that the runner could not start (`could_not_run`). This keeps a check that could not run apart from a check that failed, and it uses up no round of a loop. **Why a pause.** A service that is down for a minute would otherwise send every task that starts a run in that minute to a person.
  - An action stage can declare `repeatable: true`. It says that running the command twice does no harm, as for a test run. The engine needs to know this when a runner is lost in the middle of the command (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). **Why not `retry`.** From 0.3 a stage also has `retries`, which says another thing in nearly the same word.
  - From 0.3 a stage can say how often and after which pause a run is tried again for a named reason, for example `retries: { setup_failed: { times: 2, pause: 5m } }`. It cannot name `outcome_unknown`. A failed run has no result, so its stage does not pass.
- **Connector stage** (from 0.3). Calls one tool of a connector, with arguments that are expressions, for example `tool: { connector: github, name: open_pull_request }` and `with: { commit: task.results.implement.commit }`. It needs no sandbox and no model. The engine carries the call out through the outbox, with the idempotency key of the entry. The result has the type that the tool declares and carries the outcome of the call: done, refused, a precondition failed, or unknown. A tool says whether a repeat is safe, and an unknown outcome of a tool that is not safe to repeat needs a decision, as for an action. **Why.** Opening a pull request or posting a text is one call. As an agent stage it costs a session, and as an action stage it needs a sandbox and a credential inside it.

An agent stage hands in a **typed result**. `result` declares its JSON Schema, in place or by the name of a file under `schemas/` (see [Definition files](definitions.md#definition-files)); without `result` the result is an object without fields. The agent hands in the result with an engine tool (see [What an agent can do](#what-an-agent-can-do)). The prompt of the stage holds the schema, and a refusal names the first part that does not fit. The engine validates it with the one function that checks a value against a declared schema. If a turn ends without a result, the engine reminds the agent once and then fails the run. A result that was refused can be handed in again, a set number of times in one run (see [Default numbers](implementation.md#default-numbers)), and after that the run fails. A turn has not ended while something that it started still runs in the background (see [Plug-in interfaces](plug-ins.md#plug-in-interfaces)).

The tool is the only way in which an agent run hands in a result. The end that a runner reports for an agent run carries none, and the engine refuses an end that does. A run that succeeded ends with the result that the tool kept. **Why.** The check of a result, the refusal that names what does not fit and the count of refused results lie at the tool, and a result that came with the end would pass all three by.

A stage can declare **artifacts** that come from its result, as `implement` does in the example of [Definition files](definitions.md#definition-files). The engine attaches them once the result is valid, so this does not depend on the agent remembering. An artifact is a link (`url`) or a document (`document`, the text itself), for example a spec or a plan, and never both. A link is an `http` or `https` address without white space, quotes, angle brackets or control characters, so that no board gets a link that runs a script when a person follows it or that leaves the attribute that holds it. A link can have a `title`, and a document has one. A document can be as long as one result (see [Default numbers](implementation.md#default-numbers)). An artifact that cannot be evaluated, or whose link is no such address, makes the task need a decision. An artifact of an agent stage has the trust level `agent`, because a model wrote the result that it comes from, and an artifact of an action stage has `external`. For each artifact with a URL, the engine asks the project's connectors for a correlation key. The task owns that key once the connector has confirmed the URL (see [Signals and triage](#signals-and-triage)).

An artifact is also how the result of a stage reaches people. Every board of the project posts an artifact when it is attached (see [Boards](people-and-boards.md#boards)), so a stage declares as a document the text of its result that people should read:

```yaml
triage:
  agent: triager
  prompt: Classify the issue.
  result:
    type: object
    required: [kind, rationale]
    properties:
      kind: { type: string, enum: [bug, feature, question] }
      rationale: { type: string }
  artifacts:
    - document: result.rationale
      title: Classification
```

A stage can declare a **status** that the engine reports to an outside system once the result is valid (from 0.3), for example the verdict of a check on the commit that it tested. The connector sets it through the outbox, with a credential that no attempt holds. A repository can then require that status from the connector's identity before a merge. **Why.** The merge happens at the code host. Without the status the verdict of the process stays in nigel, and the code host lets a pull request through that the process sent back.

A stage can declare what it **reads** (from 0.3): `reads: [plan, implement]` names the earlier stages whose results the stage gets. `get_task` and the text for a fresh session then hold these results, the inputs of the task and the text of people, and nothing else of the thread: no update of another agent and no outside event.

- `nigel validate` asks for `reads` on a stage whose result decides whether a person is asked.
- When the text is still too long, the engine cuts the lowest trust level first. It never cuts the text of a person or a subject that was approved, and it says what it cut.
- **Why.** A stage that judges should not get the words of the agent that it judges, or outside text that the task collected on its way. This narrows one way in. The work under review can still carry the same line (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).

**Expressions** are written in CEL ([Definition files](definitions.md#definition-files) lists the keys that hold one). They can read `result` (the result of the stage itself, in `passes`, `stops` and an artifact), `task.labels`, `task.visits` and `task.results.<stage>` (the latest result of a stage, a gate included). From 0.3 they also read `task.inputs`, and from 0.4 `item` in a stage with `for_each` and `inputs` inside a sub-process. Evaluation costs nothing and is recorded in the thread: the expression, its value and what it read. A stage can be entered at most five times per task by default; after that the task needs a decision.

**What the record of a condition holds.** True or false and `null` are recorded as they are, and so is a text or a number that is a value of the `enum` that its schema declares at its place, found through `properties`. An item of a list is recorded by its kind, because `prefixItems` can give its index another schema. A count of `task.visits` is recorded as it is as well. Every other value of a result is recorded by its kind and not by its value: a number by its kind alone, and a text, a list and a map by their kind and their size. A reader such as `nigel task tail` looks the value up in the thread while the result is there. **Why.** A result is content that an owner can remove (see [What the thread proves](#what-the-thread-proves)). A copy of its text in another event would stay after the removal. A number of a result is content as a text is: a price or a score that was removed must not stay in another event. The values of an `enum` stand in the definition, and the engine keeps the counts of `task.visits`, so both are content of nobody. **What stays.** True or false and a value of an `enum` that a condition read stay in its event when the result is removed. An owner who must take such a value out of the thread removes the payload of that event as well, and the thread then no longer says what the condition read.

**What each key reads.** Each key has a fixed set of variables.

| Key | Variables | Why |
| --- | --- | --- |
| `when` | `task` | it is read before the stage runs |
| `passes`, `stops` | `result`, `task` | they judge the result of their own stage |
| a value of `with` | `task` | it is read before the run starts |
| `url`, `document` of an artifact | `result`, `task` | an artifact comes from the result |

- `task` holds `labels` (a list of texts), `visits` and `results`. `visits` has a whole number for every stage of the process, a gate and a loop included, at every depth; for a loop it counts the entries of the loop and not its rounds. `results` has an entry for every stage but a loop.
- `task.inputs` comes with 0.3, and 0.1 refuses it with `later_milestone`. `task.id` and `task.title` do not exist: a run gets the id of its task as a variable of the run. There is no variable `gates`.
- The result of each kind of stage, as an expression reads it:

  | Kind | Result |
  | --- | --- |
  | Agent stage | what its `result` schema declares; no field without `result` |
  | Action stage | `ok` (true or false) and `exit_code` (a whole number), and what its `result` schema declares |
  | Approval | `approved` and `rejected`, each true or false |
  | Signal gate | `payload`, of which nothing is known in 0.1 |
  | Loop | none: a read of `task.results.<loop>` is an error with the code `loop_result`, and the hint names the stages inside it |

**Names are checked before a task runs.** `nigel validate` compares every name that an expression reads with the definition: a variable of its key, a stage, and a field of `result` or of `task.results.<stage>`, also of an item of a list that a macro such as `exists` walks. A name that nothing declares is an error with the code `unknown_name`; its message holds the name, and the hint names the nearest one that exists. A misspelled field is therefore found when the definition is checked, not hours into a task. For this reason an action stage declares every field that an expression reads from its result.

- A name that the CEL library knows itself is no variable: a type such as `string`, `int`, `bool`, `list`, `map` or `type`, and `optional`, `cel` and `google`. `type(result.note) == string` gets `unknown_name` for `string`. **Why.** An expression reads the variables of its key and of its macros and nothing else, and a comparison of types would be a new part of the language.
- The names inside `has()` are checked in the same way. **Why.** The checker of the CEL library does not look inside `has()`, so `has(task.results.pln)` would be false for ever.
- A `subject` is checked as a read: it names a stage and a field that the result of that stage declares, or it is an error with the code `unknown_subject`. A `subject` that names a loop gets `loop_result`.
- A `type` that is a list of one type and `"null"`, in either order, is read as that type, which can also be `null`. The names and the types below it are checked. A part under `anyOf` or `oneOf`, also one with a branch `{ type: "null" }`, and a `type` that lists two types besides `"null"` stay parts of which nothing is known. `type: "null"` alone is a value below which nothing has a name, and an `enum` that lists `null` changes nothing. **Why this form only.** It is how authors write a field that may hold no value.
- A part of a result of which nothing is known accepts every name below it: a number, a schema without one `type`, a part under `oneOf`, `anyOf`, `allOf` or `$ref`, an object without `properties`, and an object that allows additional properties. Each such part of a result but a number, below which nothing has a name, is a problem with the level `unchecked` and the code `schema_part_unchecked`, which names the keyword that stands in the way. A list without `items` is such a part as well.
- When the result of a stage is not known, because its `result` was not read or does not compile, or because the kind of the stage is not known, the names that read it are not checked. The stage gets one problem with the level `unchecked` and the code `result_unchecked`, which names the error. An expression that does not parse gets `expression` and no second problem.

**The shape of a process is checked as well.** A **level** is the top of the process or the inside of one loop, and a loop counts as one stage of its level. A stage **follows from** another stage of its level when it needs it, directly or through other stages. A start is `process.start` or the `start` of a signal file. In 0.1 it names one stage, and a list of stages is refused with `later_milestone`. `nigel validate` refuses:

- a `needs` or a start that names no stage (`unknown_stage`), and a `needs` that names a stage of another level (`need_outside_loop`). A stage outside a loop needs the loop and not a stage inside it, and what a whole loop waits for stands in the `needs` of the loop;
- a cycle of `needs` (`needs_cycle`), and a name of a stage that comes twice in the process, at any depth (`stage_twice`);
- a process or a loop that holds no stage (`no_stages`);
- a start that names a stage inside a loop, or a stage that needs something (`start_needs`);
- a stage that follows from two or more stages of the top that need nothing (`needs_other_start`). A task has one start, so in 0.1 it runs only one of them, and the stage would never start. From 0.4 a start can name several stages, and such a stage is refused only when a start from which it follows does not name all of them. The first stage in which such stages meet gets one problem at its `needs`, and the message names each of them that meets another one there for the first time;
- in 0.1, two stages that nothing orders (`parallel_stages`). On the top of the process, `needs` puts in order every pair of the stages that follow from one start. Inside a loop it puts in order every pair of the loop, so a loop has exactly one stage that needs nothing. A branch in 0.1 is therefore a chain of stages with `when`, and two chains with a start each are valid;
- an approval without `subject` that does not need exactly one stage, or that needs a loop, which has no result to show (`approval_needs`).

It warns about a stage of the top that needs nothing and that no start names, because a task reaches it only with `--start` or by a move (`start_by_hand`). There is no stage `end`, and `end` is a name like any other. When a `needs` of a level was not read, names no stage or a stage of another level, or forms a cycle, the order of that level is not checked: one problem with the level `unchecked` and the code `shape_unchecked` at the `stages` of the level names the error, and no problem that only follows from it is reported.

**Reads follow the graph.** A stage **needs** another stage for a read when it follows from that stage, when it stands inside a loop that follows from that stage, or when it follows from a loop that holds that stage, at any depth. A stage **can be skipped** when it has a `when`, or when a loop around it has one and that loop does not hold the reading stage as well. The guard of a read of `task.results.<stage>` is `has(task.results.<stage>)` anywhere in the same expression; `has()` of a field of the result is no guard.

- An expression that reads the result of a stage which its own stage does not need gets a warning with the code `result_not_needed`, unless it holds the guard. A stage of a loop can therefore read the result that a later stage of the loop handed in a round before, with a guard.
- An expression that reads, without the guard, the result of a stage that can be skipped is an error with the code `skippable_result`. A read from inside the loop whose `when` can skip the stage is none, because the loop then did not skip it.
- A subject is a read of its approval. A `subject` that names a stage which the approval does not need is an error with the code `subject_not_needed`. A subject cannot hold `has()`, so when its stage can be skipped, the approval gets `skippable_result` unless its own `when` holds the guard. The same holds for an approval without `subject` and the one stage that it needs.
- Where the order of a level is not checked (`shape_unchecked`), what a stage needs is not known there, and neither `result_not_needed` nor `subject_not_needed` is reported for it.

**A field that is read is required.** An expression that reads a field which its result does not list under `required` is an error with the code `field_not_required`. An agent can leave such a field out of a valid result, and the expression would then fail in the middle of the work.

- The check follows a read down the objects and the items of lists that the schema declares, so `result.details.kind` needs `kind` under the `required` of `details`. One problem for each expression and result names every such field.
- The guard is `has()` of the same field anywhere in the same expression, as in `has(result.note) && result.note != ""`. `has()` asks about its last field only, so `has(result.details.kind)` still reads `details`.
- A guard names one item of a list. `has(result.steps[0].file)` guards a read of the item at the same written index, and `has()` inside a macro guards the reads inside that macro, as in `result.steps.exists(s, has(s.file) && s.file == "a.ts")`. It guards no other item, and `has()` at an index that is not written as a whole number guards nothing.
- A `subject` that names such a field gets the error at the subject, unless the own `when` of the approval holds the guard.
- A field that the engine sets, such as `ok` of an action or `approved` of an approval, is always there. Where nothing is known about a value, such as the `payload` of a signal gate, nothing is objected.
- The hint says to list the field under `required`. It also says that a field which may have no value is listed as well and allows `null` in its type, with an example in the type of the field, such as `[boolean, "null"]`. A field of which no type is known, such as a part under `oneOf`, gets the sentence without the example.
- **Why an error.** A warning can be passed over, and the task then still stops. An author who lists the field loses nothing: an agent that leaves it out is told so and hands the result in again.

**A field that can be `null` is compared with `null` before it is used.** A field that may have no value is required and allows `null` in its type, so below a result "there is none" is always `null`. An expression that uses such a value in a way that fails on `null`, without the guard, is an error with the code `field_can_be_null`.

- Without the guard, such a value may be compared with `==` or `!=`, and it may stand on the left of `in`, which compares it with each item. Every other use needs the guard: a field, an index, a macro, every other operator and function, and the whole value of a key, such as `passes: result.blocking` or a value of `with`. **Why a list of what is allowed.** It is one rule, and it lets `null` through no use that a list of what fails forgot. At run time `null` fails `!`, `<`, `+`, `size()`, `string()`, a macro, the condition of `? :`, and `&&` or `||` where it decides.
- The guard is a comparison of the same value with `null`, with `!=` or `==`, in either order, anywhere in the same expression, as in `result.pull_request == null || result.pull_request.url != ""`. **Why anywhere.** `&&` and `||` of the CEL library pass over a side that fails when the other side decides, so the guard protects a read on either side of it.
- `has()` is no guard against `null`. `has(result.pull_request.url)` reads `pull_request` and needs the guard itself, and when the same expression holds `has()` of the field, the message adds that `has()` is true for `null`. `has()` of the field alone, as in `has(result.pull_request)`, asks about the field and fails on no `null`, so it is no error. **Why.** Each kind of absence has one guard: `has()` for a field that can be left out, a comparison with `null` for a field that can be `null`. That the library answers `false` for `has()` below a `null` is a detail of the library, and nigel does not promise it.
- One problem for each expression and result names every such field. The hint is made from the expression: `Compare it with null first, such as result.pull_request != null && result.pull_request.url != "".` For a key whose value is text, the example gives a text: `result.note != null ? result.note : ""`. Where the expression has more than 120 characters, or the value is written with a variable of a macro, the example is the guard alone, such as `s != null && ...`.
- A list that can be `null` needs the guard before a macro, an index or `size()`. An item that can be `null` follows the places of a guard with `has()`: `s != null` inside a macro guards the reads of that macro, and `result.steps[0] != null` guards the item at that written index. A value at or below an index that is not written as a whole number has no guard, and the hint says to walk the list with a macro. One problem names a field such as `steps[]` once for every item of the list, and its hint then holds a sentence for each kind of read that still needs a guard: the guards that stand in front of the expression, the guards that stand where a variable of a macro is read, and the way around an index that no comparison guards.
- A value of which little else is known can still be `null` and needs the guard: a field of the type `[number, "null"]`, and one of `[object, "null"]` whose fields are not checked. The rule holds for every result that the checks know, the results of gates included.
- A `subject` that names such a field gets the error at the subject, unless the own `when` of the approval holds `task.results.<stage>.<field> != null`. Without it there may be nothing to approve. A `when` that holds `== null` is no guard here, because it asks when there is nothing to approve.

`nigel validate` also refuses a schema that does not compile.

- It checks each expression against the types that the schemas declare, for a result, for the payload of a gate and for the inputs of a task. It refuses a comparison of two types that can never be equal, and an operator or a function that does not fit its types, such as `&&` or `matches` on a whole number (`type_mismatch`, whose message holds the types). Where the checker knows the type of the whole expression, it fits the key: `when`, `passes` and `stops` are true or false, and `url` and `document` of an artifact and a value of `with` are text. Where nothing is known about a value (a number, a part under `oneOf`, the `payload` of a signal gate, the fields of a result that the same expression walks with a macro or reads by an index), nothing is objected, and an expression with a name that got `unknown_name` gets no `type_mismatch` that only follows from it. A name of the CEL library, such as `string`, is such a name: the checker reads it as a value of which nothing is known and never as its own type. Nothing is known either of what `of()`, `none()` or `value()` gives on a value of which nothing is known, as in `gates.of(1) == 1`. **Why.** The checker of the library would read every such value as its namespace `optional` or as an optional value, neither of which an expression has, and object to an optional type. At run time such a comparison fails, like any expression that cannot be evaluated: `==`, `!=` and `in` between a whole number and a text fail and are never false, also between two items of lists or two values of maps that they compare, and between a value and the items of a list in `in`. A whole number compares by value with a number that has a fraction, and `null` compares with every type. A whole number that an evaluation gives is a plain number.
- `== null` and `!= null` fit every value that can be `null`. A comparison with `null` of a value that can never be `null` is `type_mismatch` for every type, an object included, because it always gives the same answer. The message says that the field can never be `null`, and the hint says to allow `null` in its type or to drop the comparison; for a value that the engine sets, such as `approved`, it says only to drop it. One problem names every such value of an expression. A number is such a value as well, though nothing else is known of it. So is a key of a map that a macro walks, as in `task.visits.exists(k, k != null)`: a key is always text, and its hint says only to drop the comparison. Where nothing is known about a value, such as the `payload` of a signal gate or a part under `oneOf`, nothing is objected. A comparison with `null` of a value that is no read, such as `size(result.tags) == null`, keeps the message of the checker. **Why.** The checker of the library refuses `string != null` with `no such overload: string != null`, which does not say what is wrong, and it takes an object without a word.
- Every problem has a code that stays the same, a position with line and column, and a hint where it can give one (see [Definition files](definitions.md#definition-files)).

**Results and expressions have limits.** An agent chooses its result, and expressions then read it inside the control plane.

- A result has a size limit, 256 KB by default. A larger one is refused when it is handed in, and the agent is told.
- `nigel validate` limits the size and the depth of an expression. An expression that does not parse, or that passes one of these limits, is an error with the code `expression` at its key, with the message of the parser. So is an expression that holds a `matches` which is refused (see below). The engine refuses such an expression as well when it evaluates one that validation never read.
- An expression walks through a list of at most 1,000 items by default. Before an evaluation the engine walks the values that the expression names: `result`, each `task.results.<stage>` that it reads, and `task.labels`. A longer list there fails the expression, and the message names the list. A long list in a result that the expression does not read does no harm. **Why.** The CEL library limits only a list that is written in an expression, and not one that a macro such as `exists` walks through.
- Pattern matching on text that an agent chose is bounded. An expression writes it as `matches(text, pattern)`, which is true when the pattern is found somewhere in the text, and the pattern is a literal: a pattern that is built, also with `+`, is refused. `matches` reads a text of at most 1,000 characters by default. A longer text, and a value that is no text, fail the expression and are never read as false. `nigel validate` refuses a pattern that holds a repetition inside a repetition or a back-reference. A repetition inside a repetition is a group that holds `*`, `+` or `{n,}` and is itself followed by `*`, `+` or `{n,}`; a `?` and a count with an upper end are no repetition here.
- Every pattern runs on an engine whose time grows only with the length of the text. That holds for `matches` and for each pattern of a declared schema: of a result, of the inputs of a task and of the payload of a gate. A pattern is written in the syntax of RE2, which has no back-reference, no look-ahead and no look-behind, and `nigel validate` refuses a pattern that the engine does not take. It also refuses the form `text.matches(pattern)`, which would run on another engine (see [Libraries](implementation.md#libraries)). **Why.** A pattern that passes the check above can still take seconds or hours on an engine that tries every way.
- The limits hold for every declared schema. Next to `pattern`, `nigel validate` asks for a `maxLength` of at most 1,000. Next to `patternProperties` it asks for `propertyNames` with a `maxLength`, and next to `uniqueItems` for `maxItems`, also in a part inside `items`, `oneOf`, `anyOf` or `allOf`. A limit that is missing is an error with the code `schema_limit`, and its message names the limit. The engine stops a check at the first error, so a length is checked before a pattern runs.
- A text that an evaluation gives, such as a value of `with`, has at most 32 KB by default, counted as the bytes of its UTF-8 form. A longer one fails with the code `limit` and is never cut. The `document` of an artifact is the one exception: it can be as long as one result, because its text comes out of a result that was accepted at that size.
- An evaluation has a deadline. Node.js is the only runtime, so the deadline always holds. It is a second line and no replacement: every other limit holds on its own.
- An expression that passes a limit fails, and the task needs a decision. It is never read as false.

**Why.** A long text on a pattern that tries many ways keeps the one control-plane process busy for minutes. In that time no task moves and no heartbeat is answered.

Conditions judged by a model are not part of the first version. The planned form is a **judge step**. It asks a decision model one typed question about the task, for example "does this change touch the public API?", and hands in the answer with its probability. A condition can require a minimum probability and send the task to a person below it. A judge plug-in declares where its number comes from: the output of a decision model, the probability of a token, repeated calls, or the statement of the model itself. The event of the judgement records it. A plug-in that has no number answers with a typed value that can be `unsure`, and `nigel validate` refuses a minimum for it. A judge step reads what its stage declares with `reads` and nothing else, and it can call no tool. It runs after the conditions that need no model, it is recorded as one event, and a failed call or a probability below the minimum needs a decision. The model sits behind a plug-in, for example TypeSafe's Jev or an LLM, so the engine depends on no vendor.

Until then a judgement is a stage of its own. An agent stage, or an action stage that calls an outside evaluator, hands in a typed result such as `{ pass, reason }`, and its `passes` reads it. The judgement is recorded in the thread like any other result.

**Gates** are stages. A gate needs the stages after which a person decides or an event is awaited, so a person can decide after several stages. A gate has a `description`, `needs` and `when` like every stage, and the keys of its kind stand in the map under `approval` or `signal`.

```yaml
spec_approval:
  needs: [spec, spec_review]
  description: The approver reads the spec and the findings of the review.
  approval: { who: approver, timeout: 3d, subject: task.results.spec }
```

| Kind | What it does |
| --- | --- |
| `approval` | Asks a person, or from 0.2 an agent that the gate names, a yes or no question about a subject. Records who decided, in which role, when, and for which content (see [What an approval binds](#what-an-approval-binds)). |
| `signal` | Waits for a JSON payload. A person can send it through the API or the CLI. A connector event about one named object can send it when the gate names the event with `on`. |

- **A gate opens when the walk enters it.** In the same change the task waits on a person, and `gate.opened` records the role that may answer, the deadline and the digest. A gate starts no run, so it opens also while an earlier run of the task is not yet known to be over.
- A gate has a `timeout`, 7 d when it declares none (see [Default numbers](implementation.md#default-numbers)). Its deadline is the time of the change that opened it plus the timeout. The change writes the timer of the gate: a background row of the kind `expire`, keyed `<gate>:<entry>`, due at the deadline.
- **The expiry is a background action.** A worker claims the timer once it is due, and not before. Under the lock of the task it deletes the row and checks that the task still waits at the gate of that entry and that its row is open. It then sets the row `expired`, appends `gate.expired` with the reason `timeout`, sets the task open and takes it on with the walk, which makes it need a decision (`gate_expired`). A gate that is no longer open makes the row do nothing, so it can run twice without harm. **Why a row and not a sweep over the gates.** Every background action is a row that a worker claims, and the row gets the attempts, the pause and the arm at no cost. Only the timer reads the deadline, so an answer that arrives after it and before the worker is taken.
- **An expiry that fails for good** appends `background.failed`, as every action does. The task keeps waiting, and the gate stays open and can be answered. A person answers it, arms the row again or moves the task. **Why.** Only a blocked task needs a decision for `engine_fault`. A task that needs a decision waits for a person as well, so that state would win nothing, and it would leave an open gate at a task that no longer waits.
- **The result of a gate** is what expressions read in the place of the gate. An approval holds `approved` and `rejected`, and a signal gate holds `payload`. `passes` and `stops` of the gate read it as `result`, and a later stage reads it as `task.results.<gate>`, for example `task.results.plan_approval.approved`.
- `who` is the role a person needs to answer. A signal gate that names no `who` records the role `owner`. **Why.** An owner can answer by hand a gate that a connector would answer, and without a role the thread would not say who was allowed. From 0.2 it can also name a group of the project, a list of users that an owner keeps. Only the members of the group answer such a gate, and the gate records the members that the group had when it opened. The record of a decision names the group next to the role. `nigel validate` refuses a group that the project does not have.
- **More than one person** (from 0.2). A gate can ask for several approvals with `count`, and it can shut out the person who created the task with `not_creator: true`. Approvals of different users count, and one rejection closes the gate as rejected. Each approval is a `gate.answered` event that says how many are still missing, and the gate stays open until the last one. **Why.** An approver who also wrote the request is one pair of eyes.
- **An agent at a gate** (from 0.2). `who` can name an agent in the place of a role:

  ```yaml
  plan_approval:
    needs: plan_review
    approval: { who: { agent: reviewer }, subject: task.results.plan }
  ```

  - When the gate opens, the engine starts a run of that agent and gives it the subject. The run hands in an approval or a rejection.
  - The decision is bound to the digest as the decision of a person is, and its record names the agent and the run in the place of the person and the role (see [What an approval binds](#what-an-approval-binds)).
  - `nigel validate` refuses a gate that names the agent of the stage that wrote the subject. **Why.** A second look by the writer is no second look. An author who wants a second view writes a second agent file.
  - 0.1 refuses a map with `agent` under `who` with `later_milestone`.
- **An agent decides in two ways.** The verdict of an agent stage, which `passes` reads, is an approval as well, and it exists in every milestone: a review stage hands in `blocking`, and `passes: "!result.blocking"` lets the task go on or not. It needs no gate. It is not bound to a digest of the content, and a board shows it as a result. An author uses the verdict where the check is a step of the work, and a gate that names an agent where the record must say who approved exactly what.
- **A move past an open gate shows.** An owner can move a task by hand. A move that closes an open gate needs a comment that says why, and its event names the gates that it closed. Each such gate gets a `gate.closed` event and ends as closed, which is neither approved nor expired, and a board shows the move with the person and the reason.
  - Before a move changes anything, it looks for an open gate at the entry at which the task stands. When there is one and the comment is missing or holds only white space, the move is refused as a fault of the input `comment`, and nothing is written. A task that waits at no gate moves without a comment.
  - A cancel closes the open gate as well and needs no comment. The change deletes the timer of the gate, and `gate.closed` holds the reason `moved` or `cancelled`. It comes after the live runs end and before `task.moved` or `task.cancelled`, whose member `gates` names it. `gate.closed` names the owner as its actor and has the default trust level, as it holds no text.
  - **A closed gate has no verdict and no result.** `task.results.<gate>` keeps what an earlier entry left, as a stage whose run failed keeps its earlier result. A move from an open gate to the same gate closes the entry and opens the next one, whose digest differs for the same subject.
- **`on`** names the connector event that answers a signal gate: `{ connector, event }`.
- **A gate with `object` waits for one object** (from 0.3). It names, with `object`, the artifact that it waits for, for example the pull request of an earlier stage. When the gate opens, the engine binds it to the key that the task owns for that object, and only an event about that object answers it. When the task does not own the key, the gate does not open and the task needs a decision.
  - The payload of the answer carries the key and what the connector knows about the state of the object, for a pull request its head commit. `passes` can then compare it with the commit that an earlier stage checked.
  - Such a gate needs no `who`, because the connector has verified the event. With `who`, the outside actor of the event must be a linked user who holds that role. Another event is recorded and does not answer. The decision records the outside actor. An owner can answer such a gate by hand, with the digest of the gate, and the decision then names the owner.
  - `on` can list several events, each with a filter on its payload, for example a pull request that was closed and a review that asks for changes. The first one answers, and the result of the gate names it as `event`.
  - **An event that came first still counts.** When the gate opens, the engine reads, in the same transaction, the newest outside event about the object that the thread holds. Only an event since this gate last closed counts, so the event that answered an earlier entry does not answer the next one. When it is one of the named events, it answers the gate, and the gate names it. A newer event that undoes it, such as a reopening after a close, leaves the gate open. The connector says for each of its event types which later event undoes it.
- The first valid answer wins. A gate with `count` closes at the approval that completes the count, or at the first rejection. An answer from someone without the role is refused and recorded.
- **Refusals are counted.** The thread holds one refusal event for each person and gate, and the event that closes the gate says how often each person was refused. Until the gate closes, the count is a row next to the gate: a further refusal of the same person adds to it and appends no event, whatever its reason is. From 0.3 every click is also a stored signal with its outcome, so no count lies outside a record. **Why.** Process events are kept for ever, and a person who clicks a button a thousand times would otherwise add a thousand of them.
  - A row belongs to the task, the gate, the entry and the person. The entry is the count of entries of the gate in the task, 0 for a gate that the task has not entered yet.
  - **The rows end with the gate.** The change that closes a gate deletes the rows of its entry, and its event, `gate.answered`, `gate.expired` or `gate.closed`, carries their counts: one item for each person, with the actor and the count, in the order of the ids of the actors. The member is left out when nobody was refused. A refusal that comes after the gate closed, a repeat of an answer that was taken included, starts a new row and one more refusal event, so the thread shows it. In 0.1 no event carries its further count.
  - **The digest that a refused caller sent is content.** `gate.refused` holds the gate, the reason and that digest, cut at 64 characters. The caller wrote it, so a removal can take it. The rows hold names and counts, which are structure, and a removal empties nothing in them.
- **An expired gate has no verdict and no result.** The thread holds `gate.expired` and then `task.needs_decision` (`gate_expired`), with no `stage.not_passed` between them, at any depth, and no round of a loop ends. `task.results.<gate>` keeps what an earlier entry left. **Why.** Nobody judged the work, so there is no verdict to give. Another round would run the agent again and ask the same person, who did not answer the first time.
- **Who decides.** Two warnings name an approval at which a person decides less than the definition seems to say. The **subject stage** of an approval is the stage that its `subject` names, or else the one stage that it needs when that stage stands beside it, in the same loop or at the top of the process.
  - A condition that decides whether a person is asked must not rest only on what the judged agent reported. When the subject stage is an agent stage, and the `when` of the approval reads a field of the result of that stage, or the whole result, and reads nothing else, `nigel validate` warns with the code `own_report` at the `when`. Such a condition can read a fact that an action stage worked out, for example the files that a change touched, or `task.labels` or `task.visits`. Otherwise the gate has no condition. **Why.** An agent that was misled hands in the value that keeps the person away, and the thread then shows a clean step that nobody saw.
  - `has(task.results.<stage>)` reads no field: it asks whether the stage ran, and not what the agent reported. A `when` that holds only this guard gets no warning.
  - An approval that needs a review and whose `subject` is the result of the stage under review gets no warning: the review is the judge there, and the agent that is judged is another one. An approval whose subject stage is an action stage gets none either, because its facts come from a command. The `when` of a loop is not covered: a process may leave out a whole loop on the word of an earlier stage.
  - An expression that reads the decision of an approval, as `task.results.<gate>.approved` or `.rejected`, or as `result.approved` or `result.rejected` in `passes` or `stops` of the gate itself, and that also reads a field of the subject stage that the subject does not hold, or the whole result of that stage when the subject is one field, gets the warning `unseen_field` at its key. The person approved the subject and never saw that field. The message names the subject and the field, and the author widens the subject or decides on a fact that an action stage worked out. A subject that is a whole result holds every field.

### What an approval binds

An approval is worth as much as the link between the click and the content.

- **The subject.** A gate has a subject: what the person is asked to approve. Without `subject` it is the result of the one stage that the gate needs. That stage cannot be a loop, because a loop has no result of its own. A gate that follows the review of a spec, for example, sets `subject: task.results.spec`, because the spec is approved and not the review. A `subject` names a whole result of a stage or one field of it. It is no free expression, so a gate cannot show less than it names. The gate keeps the subject whole, as it was when the gate opened. `gate.opened` holds only where it comes from, the stage and the field, and its size, the bytes of its canonical form in UTF-8. **Why.** A spec can be as long as a result, and the thread already holds it in the event of the run that handed it in.
- **A subject that is not there.** An approval never asks a person about nothing. When the result or the field that the subject names is missing or `null` at the moment the gate would open, or the subject stage is on the list of removed results that no move has decided, the gate does not open. It gets no row, no `gate.opened` and no timer, and the task needs a decision (`expression_error`) at the gate. `task.needs_decision` then holds `subject`: the subject stage, the field when the subject names one, and `absent`, one of `missing`, `null` or `removed`. A field of a result that is `null` or no object is `missing`. This can happen after a move, which enters a gate without reading its `when` and passes the stages before it without a run. A subject is a read of its approval, so a removed result follows the rule for a read of a removed result (see [What the thread proves](#what-the-thread-proves)): after the move that decides it, the result reads as missing, and the owner moves the task to the subject stage to make a new one. **Why no `condition.evaluated`.** A subject is no condition, and a message would be content in an event that is otherwise structure.
- **What a person sees.** The engine gives every board the subject as it is, field by field. What an agent wrote about it is shown apart, as the agent's words. A board shows a character that cannot be seen as a mark, and it never turns text of the subject into a link with another text.
- A board says how much text it can show. When the subject is longer, the board shows the beginning, says that it is cut and how long the whole is, and links to the whole on nigel's own board. It offers no way to approve there. An approval is given where the whole subject is shown. Until the console of 0.6, a subject that is longer than a board shows is therefore approved with the command line or the API.
- **The digest.** When the gate opens, the engine writes one JSON object with exactly the members `task`, `gate` (the name of the gate), `entry` (the number of the entry of the gate), `subject` and `salt` in the canonical form of RFC 8785, and takes the SHA-256 of its bytes, as 64 lower-case hex characters. A signal gate has no subject in 0.1, and its digest holds `subject` as `null`, so it still binds the task, the gate and the entry. **The salt.** `salt` is 16 random bytes as 32 lower-case hex characters, new for each opening of a gate. The row of the gate keeps it, no event holds it, and the read of the open gate gives it with the subject, so a client works the digest out again from what it reads. **Why a salt.** The thread keeps the digest for as long as the task lives, and every reader of the thread knows the task, the gate and the entry. Without a salt, a reader could find a subject that a removal took away by hashing guesses, so the removal empties the salt with the subject (see [What the thread proves](#what-the-thread-proves)). A gate that opened before gates had a salt has none and keeps its digest: the engine compares the stored digest and never works the digest of an open gate out again, and a client answers such a gate with the digest that the read gives. **Why the entry.** The same subject at a later entry gets another digest, so an answer is tied to one opening of a gate and never to a later one. The gate stores the whole digest, and the thread records it. The test vectors of the digest ship with the event schemas (see [How an event is hashed](implementation.md#states-and-events)). A result that holds a number which JSON does not carry exactly in every language is refused when it is handed in.
- **A decision carries the digest.** The command line prints it in the command, and a button holds it. `nigel task approve <id> <gate>` without a digest prints the whole subject, asks, and sends the digest of what it printed. `--digest` is for scripts. The engine compares it under the task's lock, and it checks the role of the person in the same transaction. A decision without the digest, with a shortened one or with another one is refused and recorded. A decision that was made for an earlier result can therefore never approve a later one. The digest ties a decision to one opening of a gate and to its content. It does not prove that the person read the content.
- **The record.** A decision is recorded with the person, the role that allowed the answer, the board it came through, how the subject was shown (by a board, as the client declared, or not at all), the credential behind the decision (the id of the token, or the account on the board), the time and the digest. A role that is taken away later does not undo a decision.
- **The record in 0.1.** The row of the gate and `gate.answered` hold the record. The event of an answer is `gate.answered` for a decision and for the payload of a signal gate. The board is `cli` or `api`. Every answer comes through the API, so the subject was shown as `client` when the client declared that it showed the whole subject, and as `none` when it declared nothing; `board` comes with the boards. The API of 0.1 has one token without an id, so the record names no credential. The note of a decision is content with the trust level of the writer that the caller gives, and it has at most 64 KB (see [Default numbers](implementation.md#default-numbers)).
- **Who answers in 0.1.** The actor of an answer must be a user, and any other kind is refused as an input. The one local user holds every role, so no role is checked, and the record names the role that the gate asks for.
- **What is refused, and how.** A name that is no gate of the process, and a gate of the other kind, are faults of the input: a tagged error names the input, and nothing is written. **Why no refusal.** A refusal is recorded, and a script that varies the name would add one for each name. Only what depends on the state of the task is a refusal, a value of the reply: a gate without an open row at the entry at which the task stands is `not_open`, a gate whose subject a removal emptied `subject_removed` (see [What the thread proves](#what-the-thread-proves)), a missing or empty digest `digest_missing`, and any other digest, a shortened one included, `digest_mismatch`. A decision that is taken returns the head of the thread after the events of the walk, and a refusal returns none.
- **The deadline refuses nothing.** Only the state of the row decides, so a decision that arrives after the deadline, while the gate is still open, is taken. **Why.** The timeout exists so that no task waits for ever, and it is no control. A late answer still binds the exact content.
- **A repeated answer.** A person whose reply was lost sends the answer again. The gate is closed by then, so the repeat gets `not_open`, as any second answer does. **Why no special case.** The stored reply of a command comes with 0.3 and covers this.
- **Used once.** A decision closes this gate for this entry of the stage, and nothing else. At a gate with `count` the approval that completes the count closes it. A move or a cancel closes the open gates of the entry, and a decision that arrives later is refused and recorded.
- A `signal` gate that a person answers is bound in the same way. A gate that a connector event answers carries no digest. It is bound to one object, and its payload names the state of that object.
- **The payload of a signal gate in 0.1.** A person sends it with the digest of the open gate, and the engine checks it in the order of a decision: `not_open`, `digest_missing` and `digest_mismatch`. A signal gate has no subject, so it never answers `subject_removed`. A payload that is taken sets the row to `received` with the payload, `gate.answered` holds it as content, and the result of the gate is `payload`. A signal gate passes by its kind whatever its payload is, `false` and `null` included; its `passes` reads the payload.
- **What a payload may be.** It is a JSON value of at most the size of one result, counted as the bytes of its canonical form in UTF-8 (see [Default numbers](implementation.md#default-numbers)), and it follows the rules of a result: a value that the canonical form refuses, and a number that is not the same in every language (see [How an event is hashed](implementation.md#states-and-events)), are refused. `gate.answered` holds the payload one level down, so it nests one level less than the limit of the canonical form. A larger payload, such a value and such a number are faults of the input, as are a name that is no gate, the name of an approval and an actor that is no user: a tagged error names the input (`payload`, `gate` or `actor`), and nothing is written. **Why the size of a result.** The payload is the result of the gate, and expressions read it as they read any result. In 0.1 every caller is a person, so a payload always needs the digest. A gate that a connector event answers carries none, and that path comes with the connectors of 0.3 as a function of its own.
- **An agent decides only where the definition names it.** The engine tools of a run hold no tool that decides a gate, and the decision of a person needs the token of a user. This holds where the agent cannot reach a user's token (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). From 0.2 a gate can name an agent. Only the run that the engine starts for that gate decides it, by what it hands in, and for that gate and that digest alone. No other run can decide it, and that run can decide no other gate.
- **A subject binds only what it contains.** A result that points at something outside names it by an identifier that cannot change, for example a commit and not a branch, and a later stage compares the two.

From 0.3 a `signal` gate can declare a JSON Schema for its payload. The engine then refuses a payload that does not match, and a board shows the choices to the person. An approval answers yes or no. Such a gate carries a value, for example one of `ship`, `fix` and `abandon`, and its `passes`, its `stops` and the `when` of a later stage read it.

In the example of [Definition files](definitions.md#definition-files), `merged` waits until a person reports with `nigel task signal` that the pull request was closed, and it passes when the pull request was merged. From 0.3 the GitHub connector answers the gate, and the gate can be bound to the pull request of the task and to the commit that was tested. `merged` then stands inside the loop `build`, so a review that asks for changes starts another round:

```yaml
build:
  needs: planning
  loop:
    stages:
      implement: { ... }                  # hands in { pr_url, commit }
      check:
        needs: implement
        run: npm test
        environment: docker-node-check    # from 0.2: acme/api as a source, no way to write to the code host; checks out "$COMMIT"
        with: { COMMIT: task.results.implement.commit }
        status: { connector: github, commit: task.results.implement.commit }
      merged:
        needs: check
        signal:
          object: task.results.implement.pr_url
          on:
            - { connector: github, event: pull_request.closed }
            - { connector: github, event: review.submitted, filter: { state: [changes_requested] } }
            - { connector: github, event: check.completed, filter: { conclusion: [failure] } }
          timeout: 14d
        stops: >-
          result.event == "pull_request.closed"
          && !(result.payload.merged && result.payload.head == task.results.implement.commit)
        passes: result.event == "pull_request.closed"
```

When the pull request was merged at the commit that `check` tested, the task finishes. A review that asks for changes, or a check of the code host that failed, does not pass, and the next round starts at `implement`. A pull request that was closed without a merge, or merged at another commit, stops the task, and it needs a decision.

In 0.1 a stage is one run, and the engine runs one stage of a task at a time. Later milestones let one stage hold more and let stages run at the same time (see [Checks, parallel stages and sub-processes](#checks-parallel-stages-and-sub-processes)) and let several stages share one session (see [Stages that share a session](#stages-that-share-a-session)). An agent can create further tasks, and a task can declare that it needs other tasks to finish first.

## Checks, parallel stages and sub-processes

Four forms let one stage hold more than one run or more than one step, or let several stages of a task run at the same time. Each follows from the definition, so the engine still decides what runs and when. A loop, which repeats stages, is part of [The process](#the-process).

**A check inside a stage** (from 0.2). An agent stage can declare a `check`: a command that the runner runs in the agent's sandbox each time the agent hands in a valid result.

```yaml
implement:
  agent: builder
  prompt: Implement the approved plan on the current branch. Push it.
  check:
    run: npm test
    rounds: 3
```

- When the command succeeds, the run ends.
- When it fails, the agent gets the end of the output as its next turn, in the same session, and hands in a result again. This happens at most `rounds` times, three by default.
- The result carries `check: { ok, exit_code, rounds }`, and `passes` can read `result.check.ok`.
- The command costs no tokens. A round costs one more turn, in a session and a sandbox that exist already.

**Why.** Writing, testing and fixing are one piece of work. As two stages, every failed test starts a new run of the agent stage, with a new sandbox and often a new session.

The command runs in a workspace that the agent controls. It saves rounds, and it proves nothing. A process that must prove a result also runs an action stage on a fresh copy (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). A stage that runs with a hosted agent service cannot declare a check, because the runner has no sandbox for it.

**Stages that run at the same time** (from 0.4). Stages that nothing orders run at the same time: two stages that need the same stage, when neither needs the other. That follows from the graph, and no key declares it.

```yaml
code_review:
  needs: implement
  agent: reviewer
  prompt: Review the change.
  result: findings
  passes: "!result.blocking"
security_review:
  needs: implement
  when: task.results.triage.security
  agent: security-reviewer
  prompt: Review the change for security.
  result: findings
  passes: "!result.blocking"
pull_request:
  needs: [code_review, security_review]
  run: scripts/open-pull-request.sh
  environment: docker-node
```

- Each stage has its own run, its own sandbox and its own result.
- A stage that needs several stages starts when every one of them has passed or was skipped. That is the join.
- When one of them does not pass, the others finish first. The task then needs a decision, or inside a loop the round ends. The entry of each stage keeps its valid result.
- A stage whose `when` is false is skipped and has no result. `nigel validate` refuses an expression or a subject that reads the result of a stage that can be skipped without checking that it exists.
- Stages that change the same outside object, for example one branch, get in each other's way. Stages at the same time fit work that only reads, such as two reviews, or work that writes to places of its own.
- In 0.1 the engine runs one stage of a task at a time, and `nigel validate` refuses a graph in which two stages could run at the same time.

**A start that names several stages** (from 0.4). `process.start` and the `start` of a signal file take the name of one stage or a list of names, and `nigel task create` takes `--start` more than once. The task starts at every stage of the list, and these stages run at the same time.

```yaml
process:
  start: [lint, test, build]
  stages:
    lint: { run: npm run lint, environment: docker-node }
    test: { run: npm test, environment: docker-node }
    build: { run: npm run build, environment: docker-node }
    merge:
      needs: [lint, test, build]
      run: scripts/merge.sh
      environment: docker-node
```

- Each stage of the list is a stage of the top that needs nothing, as every start is.
- A task still has one start. It names one stage or several.
- A start with one name stays valid, so no definition has to change.

**Why.** Without the list, three stages that open a process need a first stage that does no work, and that stage is still a run: it waits for a runner and starts a sandbox. An author who knows a tool in which every stage without a need runs first expects the process above to work.

**One run for each item** (from 0.4). A stage with `for_each` runs once for each item of a list:

```yaml
sections:
  for_each: task.results.outline.sections
  max_parallel: 4
  agent: writer
  prompt: Write the section that you are given.
  result: { ... }
```

- The engine evaluates the list when the task enters the stage. It starts one run for each item, at most `max_parallel` at the same time.
- An agent reads its item with `get_task`. A value of `with` can read it as `item`.
- The stage ends when every run has ended. Its result is the list of the runs' results, in the order of the items.
- A list can hold at most 20 items by default. With more, the task needs a decision.
- The entry records the list. When the run of one item fails, the runs that work finish, items that have not started do not start, and the task then needs a decision. The entry keeps every valid result. `nigel task retry` runs only the items without one, on the recorded list, and `nigel task result` can name one item. As with stages that run at the same time, the task needs a decision only when the runs that work have ended.

Stages that run at the same time and a stage with `for_each` are for parts of one piece of work that share one thread, one budget and one approval. Work with a life of its own, such as one issue for each pull request, is a task of its own (see [What an agent can do](#what-an-agent-can-do)).

**A process inside a process** (from 0.4). A definition can hold further processes in `processes/<name>.yaml`. Such a file declares its inputs as a JSON Schema and its stages, like the process in `project.yaml`. A stage runs it:

```yaml
quality:
  process: review
  needs: implement
  with: { commit: task.results.implement.commit }
```

- The task goes through the stages of the sub-process in the same thread. Their names carry the name of the calling stage in front: `quality.review`.
- Inside, an expression reads `inputs` and the results of the sub-process's own stages. It does not read the stages around it. A sub-process therefore works in every process that gives it its inputs.
- When every stage of the sub-process has passed or was skipped, the calling stage has passed. Its result holds the latest result of each of those stages by name, and `passes` and `stops` of the calling stage read it.
- A sub-process can run another one, three levels deep at most. `nigel validate` refuses a process that runs itself.

A sub-process stays in the task that runs it: one thread, one budget, one identity. It is also the unit that a [pack](definitions.md#packs) shares between projects.

## Stages that share a session

From 0.4. By default every agent stage has a session of its own, and it goes on in that session when it is entered again. The session gets the results of earlier stages and the thread. It gets nothing of what those stages read and tried along the way. An agent stage can name a `session`. Stages that name the same one share it, one session for each task.

```yaml
plan:
  agent: builder
  session: work
  permissions:                  # of this stage: the agent may edit, this stage may not
    - { kind: edit, match: "*", decision: deny }
  prompt: Write a plan for the task. Do not edit code.
  result: { ... }
implement:
  needs: plan_review
  agent: builder
  session: work
  prompt: Build the approved plan.
  result: { ... }
```

- When a task enters a stage whose session exists, the run goes on in it. The agent gets the stage prompt as its next turn, with what happened since the last turn of the session: the results of the stages that ran in between, the decisions at gates and the comments. The engine builds this text without a model.
- A session carries what the agent knows. It decides nothing. Each stage is still a run of its own, with the budget of one run and with its own prompt, skills, typed result, `passes` and `stops`. The engine decides when the stage is entered.
- The stages of one session use the same agent, and so the same harness, model and environment. `nigel validate` refuses a session whose stages name different agents, and two agents never share a session.
- A stage of a session can have fewer rights than its agent. It lists `permissions` rules of its own, as `plan` does above (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). One agent then plans without the right to edit and builds in the same session.
- Stages that can run at the same time cannot share a session, and a stage with `for_each` cannot name one, because their runs happen at the same time.
- A session name belongs to one process. A sub-process shares no session with the stages around it.
- A stage that is skipped breaks nothing. The first stage of the session that a task enters starts it, and each later one goes on from the last one that ran.
- A session can be lost, for example when its runner is gone or the adapter cannot resume (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). The run then starts a new session with the text that every fresh session gets. A stage must therefore reach its result without the earlier turns, and work that a later stage needs still leaves the sandbox.

**Why.** Stages that one agent does one after another are often one piece of work, such as planning a change and building it. As separate sessions, the agent reads the same files each time, and it works from a summary of what it found before. This is the reason for a [check inside a stage](#checks-parallel-stages-and-sub-processes), applied across stages.

**When not to share.** Every turn of a shared session carries all that came before, and the agent keeps the views that it formed. A stage that judges the work of another stage, such as a review, therefore keeps a session of its own. A reviewer in the author's session has the author's blind spots.

**A stage that starts fresh.** A stage can declare `fresh: true`. Each entry then starts with a new session and with a sandbox that no earlier entry used: a spare, a snapshot or a fresh one, and never the kept sandbox. The engine does not know which stage judges, so the definition says it. `nigel validate` warns about a stage that goes on in its session and judges: a gate that needs it asks about the result of another stage, or it stands in a loop and has `passes`, so its result can start another round. **Why.** A review that is entered again after a fix would otherwise go on in the session that read the first version, in the sandbox that the first version ran in. The cost is that each further review pays for the start and reads the change again.

An approval binds what the person was shown (see [What an approval binds](#what-an-approval-binds)). An agent that goes on in the same session knows more than that: what it read, and what it thought and did not write down. Where a stage builds what a person approved in the session that wrote it, a stage with a session of its own therefore compares the work with the approved text.

## What an agent can do

Every agent run gets an engine tool server over MCP. Its token is valid for one attempt of that run.

| Tool | What it does |
| --- | --- |
| `get_task` | Returns the task's inputs and a summary of its thread, each text with its trust level. In a stage with `for_each` it also returns the item of this run. It can return one earlier result in full, when the text for the session held only a part of it. |
| `post_update` | Adds a progress note to the thread. |
| `ask` | Opens one or more questions for people. Each question can name who is asked. The agent then ends its turn. A board shows a question as the words of the agent. |
| `submit_result` | Hands in the stage result. The engine validates it against the schema. |
| `add_artifact` | Attaches a link or a file to the task. A run can attach a limited number (see [Default numbers](implementation.md#default-numbers)). |
| `add_follow_up` | Records work that the agent noticed and will not do in this task, with a title and the reason. It does not change the task. People see the follow-ups on the task and turn them into tasks. |
| `create_task` (from 0.2) | Creates another task in the same project, with a title, a body and the tasks that it needs. A stage has this tool only when it lists it. |
| `read_task` (from 0.2) | Reads another task of the same project that this task is related to. It cannot write to it. A stage has this tool only when it lists it. |

`ask` does not block. The agent ends its turn and the run waits. The engine starts the next turn when every question of that call is answered or skipped. The next turn gets each answer with the name of the person who gave it. This avoids tool calls that hang for hours.

The tool server of the runner holds a call while the control plane cannot be reached, and it repeats the call with one id, so a call is carried out once. A call that appended an event keeps its reply under its run and its id in the same change, and a repeat gets that reply and writes nothing, also when that call ended its attempt. A refused result keeps the cursor of its `result.rejected` in place of its errors, and its repeat reads them from there, so a removal of that event takes them from the reply too. A call that appended nothing keeps nothing, and its repeat is carried out anew. A call without an id is refused. An unknown tool, arguments that do not fit the tool, and any tool call of an action run are refused with a reply that names the fault, and nothing is appended. An event that a tool appends has the agent of the stage as its actor, by the name of its agent file, and the level `agent`.

**`get_task`** answers the title, the body, the labels, the stage, the latest result of each stage, and the results, the title and the body that a removal emptied, so an agent can tell a result that was removed from one that was never made. It answers each text with its trust level (see [Trust levels](#trust-levels)): the title, the body and the labels with the level of the writer of the task, and a result with the level of the event that holds it, through the same function that a prompt reads. The engine adds no marks, and the tool server wraps each text below `person`, as a prompt does. A call records no read for a removal. **Why.** In 0.1 it answers nothing that the prompt of its run did not hold.

**`post_update`** appends `update.posted` with its text. **`add_artifact`** appends `artifact.added` with a link of the form that a stage declares and an optional title; the artifacts that a stage declares carry no run and do not count for the limit of a run. **`add_follow_up`** appends `follow_up.added` with a title, a reason, the stage of the run and the key. A repeat of the key in the task, from any attempt, gets the first reply and appends nothing, even at the limit. The key, the title and the reason are content. The engine finds a key in the `follow_up.added` events of the task and keeps it nowhere else, so a removal leaves the key in no table. A key whose event was removed is free again, and a call with it records a new follow-up. A removed follow-up still counts for the follow-ups of its task. **Why no table of keys.** A key can be short, and a reader of the database could hash guesses of a removed key against a digest that stayed, as with a payload (see [What the thread proves](#what-the-thread-proves)). An update above its size, an update, an artifact or a follow-up above the number of a run or a task, a key above its size and a payload above the size of one event are refused with a reply that names the limit, and nothing is appended (see [Default numbers](implementation.md#default-numbers)). The tools replace half of a character pair in each text, as the API does.

**`submit_result`** checks a result in this order and reports the first that fails: its canonical form takes it and is at most the size of one result, it holds only numbers that every language reads alike, and it fits the result schema of the stage, or an object without fields, written as `{ type: object, additionalProperties: false }`, when the stage declares none. A valid result is kept on the run, `result.submitted` holds it as it is, and the reply tells the agent to end its turn. A later valid result of the same run takes its place, up to a set number of valid results of one run, counted over all its attempts (see [Default numbers](implementation.md#default-numbers)). A result after that is refused before it is checked, with a reply that names the limit, and nothing is appended or kept; the newest valid result stays. **Why.** Each valid result is a process event that is never deleted, and an agent in a loop would add one with each call. A refused result appends `result.rejected` with the errors. The engine counts the `result.rejected` events of a run over all its attempts, and the last one that the default allows fails the run in the same change with `result_invalid`. That `run.ended` has the engine as its actor and the level `agent`, the level of the result that the run would have had, and it holds no usage, as after a move, the runner still holds the attempt, the run is not yet over, and every later write of the attempt is refused. A result is refused, with a reason for the agent, while a redirect of its attempt has not been delivered. A redirect that is still open when its attempt ends goes into the text of the next session.

One call can hold several questions, up to a limit (see [Default numbers](implementation.md#default-numbers)), and each question can name the people who are asked. A question can name only people who can comment on the task. **Why.** A name that an agent could choose freely would let it send a message to anyone whom a board can reach. This is how an agent questions a group, for example in a planning stage. It asks every question that can be answered now, waits for the answers, and asks the next round, until nothing is open. A person who was asked, or an owner, can answer or skip a question, and the agent is told who did. A reply from someone else is kept as a comment. So is an answer that arrives after the question closed, and its sender is told who answered first.

People answer in words. From 0.3, a message in the task's thread from a person who may answer also ends the wait. The agent gets the message at once, together with the questions that are still open. It then hands in its result, asks again, or ends its turn. A new `ask` call replaces the open questions: they close as answered in the thread and point at the message. When the agent only ends its turn, the questions stay open. This costs one model call per message. An approval gate never closes this way; only an approver's explicit approval or rejection closes it.

**A question for a secret** (from 0.3). A question can ask for a secret, and it names the secret. The answer is typed into a private form on a board that has one, or at the command line. The value goes to the secret store and never into the thread. The agent learns the name and that the secret was stored. A run gets the value only where the definition names that secret. Only an owner answers such a question. **Why.** An agent that was misled can ask a named person for a credential. As a plain answer the value would reach the agent, the prompt of the next turn and the kept record.

**Choices and a timeout** (from 0.3). A question can carry fixed choices and name the one that the agent recommends. A board shows them as buttons, and the engine checks that the answer is one of them. A choice is an answer and never an approval. A question can also ask a person to do something, and its answer is then done or not done. A question has a timeout. The people who were asked are reminded before it ends. After it the question ends as expired, and the task needs a decision.

`create_task` and `read_task` come with 0.2, and both are limited. A misled agent could otherwise fill a project with tasks, or read every task of it.

- A stage has the two tools only when it lists them: `engine_tools: [create_task, read_task]`.
- An agent can create at most five tasks for one task by default, and a task that an agent created cannot create more. `project.yaml` can change both limits. A created task has its own budget. From 0.3 the limits of a project also count created tasks.
- A created task gets no label. It starts at `process.start`, or at a stage that `project.yaml` lists for created tasks. From 0.3 the tool sets only the inputs that `project.yaml` lists for it. **Why.** Conditions read the labels, the inputs and the start stage of a task. An agent that could set them freely would choose the route of the new task.
- A created task records the task and the run that created it. An expression reads it as `task.origin`, and a board shows it.
- `create_task` and `add_follow_up` take a key that is unique within the creating task. A repeat with the same key returns the first reply and creates nothing. The key does not come from the content, because a model words a task anew each time. `get_task` and the text for a fresh session list what the entry already created through engine tools, so a later attempt does not create it again.
- By default `read_task` returns only a task that this task needs, created or was created by. A definition can name a wider right. The reply holds the title, the state, the stage and the latest results, each text wrapped by its trust level (see [Trust levels](#trust-levels)). Each read is a process event in the thread of the reader (`task.read`).

The agent's own tools (MCP servers) are listed in its file and passed to the harness when the session starts. From 0.2 a connector can offer tools to an agent as well, for example to open a pull request. Such a tool runs outside the sandbox and holds the credential (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)).
