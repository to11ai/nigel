# Tasks and the process

How work enters, what a task and its thread are, how the engine moves a task, and what an agent can do.

## Signals and triage

**Connector instances.** A connector is set up once per deployment with the CLI or the API. An instance has a name, its credentials (stored as secrets) and its own webhook URL. Several projects can use one instance.

**Signals.** A connector verifies an incoming webhook (signature check) and turns it into a signal with:

- a **delivery ID**, which identifies this one delivery;
- one or more **correlation keys**, which identify the outside objects it belongs to. Examples: `github:acme/api#12`, `slack:T1/C2/1700000000.1234`. A pull request event carries the pull request's key and the keys of the issues it says it closes;
- the outside actor, and whether that actor is the connector's own identity;
- the event type and a normalised payload.

**Two ways to receive** (from 0.3). A connector instance receives by webhook or by polling.

- With a webhook, the outside system calls the control plane. The control plane needs an address that the outside system can reach.
- With polling, the connector asks the outside system at an interval, 30 seconds by default, what has changed since it last asked. It opens no inbound port, so nigel works on a laptop and behind a firewall.
- Both ways give the same signals. The delivery ID of a polled change comes from the object and the change. A change that is seen twice, or by both ways, is therefore one signal.
- An instance can use both: the webhook for speed, and a slow poll that finds a change whose webhook was lost.
- The Slack connector can hold an outbound connection to Slack instead of receiving webhooks.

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

**Triage** runs once for each project that uses the connector instance. For one project it runs these steps in one database transaction:

1. **Drop duplicates.** A delivery ID that this project has seen before is recorded as a duplicate and ignored. The connector derives the ID from the signed content of the delivery, not from a header that the signature does not cover.
2. **Find an open task.** If an open task of the project holds any of the signal's keys, the signal is a follow-up on the newest such task, and no new task starts. The task learns the signal's other keys. So a task on issue 12 learns the key of pull request 45 as soon as an event for that pull request arrives. The follow-up is then one of three things:
   - It answers an open gate that names this connector event (see [The process](#the-process)).
   - It is a message from a permitted person. The rules below apply.
   - Otherwise it is recorded in the thread as an outside event.
3. **Match signal definitions.** The signal is compared with the project's signal files in name order. The first match wins and creates a task at the stage named in `start`. A signal caused by the connector's own identity never starts a task. This stops the engine from reacting to its own pull requests and messages.
4. **Otherwise ignore.** The signal is recorded with the reason.

One signal therefore starts at most one task in a project. Every signal is stored with its outcome (task created, follow-up, duplicate, ignored) and the reason. That answers "why did nothing start?".

By default only linked users with at least the commenter role can start a task. A signal file can set `allow_external: true`.

Messages from people on an open task are handled like this:

- A plain reply in the task's Slack thread from a permitted person answers the open question when exactly one question is open for that person. When several are open, the person answers each one with its Answer button in Slack, or with the question's number in the CLI. Any other reply is a comment.
- Approvals are given only with the Slack buttons, the CLI or the API. A plain reply never approves.
- A mention on a finished task starts a new task that links to the old one.

## Tasks and the thread

Everything that happens to a task is an event in its thread: the signal, each stage, each run, agent messages, tool calls, questions, answers, approvals, comments, artifacts, results, and each transition with the values it used.

- Events in a thread have a strict order. Writes to one task are serialised.
- Every event carries who caused it. The control plane stamps this; an agent cannot set it.
- An event also carries a trust level. The control plane sets it from who wrote the text (see [Trust levels](#trust-levels)).
- Each harness adapter translates its own output into the engine's event types. The raw transcript is stored next to the thread for full detail.
- Known secret values are masked on the runner before anything leaves it (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).
- [The event contract](#the-event-contract) says what an event holds. [What the thread proves](#what-the-thread-proves) says how a later change to the thread shows.

**Identifiers.** A task has an id that is unique everywhere and sorts by time. A run has an id of the same kind. A task also has a short number within its project, for people: `api#42` is task 42 of the project `api`. The command line and the API take either.

- Everything that leaves the engine uses the unique id: the branch `task/<id>`, the variables of a run, links, and the thread of the task on a board.
- A project has an id of its own. Its name is a label that can change, and nothing that is stored refers to a project by its name.
- The form of the ids is in [Implementation](implementation.md#identifiers).

**Why.** An id from a counter repeats after a wiped data folder or a restore, and it is already a branch name on the outside. A new task with the old id would then work on the branch of another task.

A task has a state: open, blocked by other tasks, waiting on a person, finished, cancelled, or **needs decision**. A task needs a decision when the engine cannot go on by itself: no transition matched, a run failed for good, a gate expired, a budget ran out, or a task that it needs was cancelled. An owner then moves the task to a stage by hand or cancels it.

A task can name other tasks of its project that it needs. Until they are finished, the task is blocked: it starts no run, and it shows which tasks it waits for and their state. Needs are set when the task is created, so no cycle can form.

From 0.3 a project declares the inputs of its tasks as a JSON Schema, for example a channel and an audience. A signal file fills them from its event with expressions. A person fills them on the command line or through the API. The engine refuses a task whose inputs do not match. Inputs are set when the task is created and never change, so every stage sees the same values. Expressions read them as `task.inputs.<name>`. In 0.1 a task has a title, a body and labels.

The process engine reacts to events in thread order. A reaction and its effects are saved in one transaction, so a crash can neither lose a reaction nor apply it twice. Messages to outside systems go through an outbox with retries.

### The event contract

Clients, boards and later milestones read what 0.1 writes. What an event holds is therefore decided before the first code.

- **Two classes.** Every event type has a class, and the class is stored with the event.
  - A **process event** moves or explains the task: a stage, a transition, a gate, a question, an answer, a comment, a result, a decision.
  - A **stream event** is what a run puts out: output, agent messages, tool calls, usage.
  - In 0.1 both live in one table. A later milestone can move stream events out of the lock of the task and into storage of their own, and no client changes.
- **A cursor.** A client reads a thread from a cursor that the engine gave it. The client keeps the cursor and sends it back. It never interprets one and never makes one. Positions grow, and they are not gapless. A cursor is valid within one task only.
- **A version and a schema.** Every event type has a version, and the engine publishes a JSON Schema for the payload of each type in each version. A payload that changes gets a new version.
- **Large content is stored once.** A document, a prompt or a long result is stored once under its digest. An event refers to it by the digest and the size.
- **What a run was given.** When a run is claimed, the engine records a `run.spec` event. It holds the prompt, the instructions and each skill by digest, the harness and the model, and the names of the variables and of the secrets. It never holds the value of a secret. What an agent was told can then be read later, also when the code that builds a prompt has changed.
- **The thread gives the state again.** The engine works with tables for tasks, runs, gates and questions, and it writes them in one transaction with the thread. Folding the process events of a task gives its state again, apart from the deadline of a lease, which a heartbeat moves without an event. The event that ends an attempt carries its active time and its usage, so the fold needs no stream event. A test keeps this true.
- **How long events are kept.** Process events are kept. A project sets how long the stream events and the raw transcripts of a finished task are kept (see [Definition files](definitions.md#definition-files)). After that time the engine deletes the transcript and puts a removal mark in the place of each payload (see [What the thread proves](#what-the-thread-proves)).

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
- A prompt wraps every text below `person`, for example the body of a task that came from outside, an earlier result, an update and the output of a command. The prompt presents such text as data, not as instructions, and the marks around it cannot be closed from inside it.
- The marks lower the chance that injected text succeeds. They are no boundary, because a model can still follow what it reads. The boundary is what a run can reach (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)).

### What the thread proves

The thread is the record of why a task moved. A later change to it must show.

- **A chain.** Each event stores a hash of its payload and the hash of the event before it in the thread. Its own hash covers both, together with who caused the event, its type and its time.
- **No update and no delete.** The database role of the control plane can add an event. It can neither update nor delete one. The only change that it can ask for is the removal of a payload.
- **A payload can be removed.** A payload can be replaced by a mark that says that it was removed, when, by whom and why. The removal takes the content: a text, a result, an answer. What the state of the task is worked out from stays, in the removal event: which stage, which gate, which question and which decision. This serves a person's right to erasure, and it serves a secret that leaked into the thread. The event keeps the hash of the payload that it had, so the chain stays whole. An owner removes a payload, and the removal is an event of its own. Large content that the payload referred to is deleted when no other event refers to it. The engine also empties every copy of that content that the state of the task keeps, such as a result, an answer or the subject of a gate, and the removal event names what it emptied. When a later step of a running task needs a result or a subject that was removed, the task needs a decision, and an owner decides once how it goes on. A removed comment, question or answer does not stop a task: a later prompt says that it was removed. A removal takes one payload, and the command names every other event that holds the same content. It does not take the names of the people who acted. It does not reach what has left nigel: the transcript that a harness keeps, a message on a board, a commit.
- **`nigel task verify <id>` checks a thread.** It works out every hash again and names the first event that does not fit.
- **What this proves.** A change to an event after it was written shows. So does an event that was taken out or put in between. A removed payload shows as removed.
- **What it does not prove.** It does not protect from someone who rewrites the whole chain with the owner role of the database. It does not say that an event was true when it was written. With the `local` provider a run can reach the database of a local nigel (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).

## The process

A stage is one of two kinds:

- **Agent stage.** Starts a harness in a sandbox with the stage prompt, the task's inputs and the agent's instructions. It costs tokens.
- **Action stage.** Runs a command in a sandbox. It costs no tokens. The result is `{ ok, exit_code }`, plus the JSON object that the command writes to the file that `NIGEL_RESULT_FILE` names, if any.
  - The runner makes that file for each attempt and reads it when the command has ended. `ok` and `exit_code` come from the runner, and the file cannot set them. The output of the command is never read as a result. **Why.** The code that a command runs, such as a test, prints to the same output, and a line of it could become the result. The verdict of an action is still only as good as its command and its workspace: code that the command runs can write to the file as well.
  - An action stage can declare a JSON Schema for that JSON with `result`, as an agent stage does. The engine checks what a successful command wrote against the schema. When it does not match, the run fails and the task needs a decision. The file of a failed command is not checked, because a failed command often writes nothing.
  - The exit code 75 means that the command could not run and changed nothing, for example because a service that it needs is down. The engine then runs the command once more, whatever the action declares. When it cannot run a second time, the run fails and the task needs a decision. This keeps a check that could not run apart from a check that failed, and it uses up no return to an earlier stage.
  - An action stage can declare `retry: safe`. It says that running the command twice does no harm, as for a test run. The engine needs to know this when a runner is lost in the middle of the command (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).

Every agent stage declares a **typed result** as a JSON Schema. The agent hands in the result with an engine tool (see [What an agent can do](#what-an-agent-can-do)). The engine validates it. If a turn ends without a result, the engine reminds the agent once and then fails the run. A turn has not ended while something that it started still runs in the background (see [Plug-in interfaces](plug-ins.md#plug-in-interfaces)).

A stage can declare **artifacts** that come from its result, as in `implement` above. The engine attaches them once the result is valid, so this does not depend on the agent remembering. An artifact is a link (`url`) or a document (`document`, the text itself), for example a spec or a plan. For each artifact with a URL, the engine asks the project's connectors for a correlation key and adds it to the task.

**Transitions** are expressions in CEL. They can read `result`, `gates`, `task.labels`, `task.visits` and `task.results.<stage>` (the latest result of an earlier stage). The engine evaluates them in order and takes the first match. Evaluation costs nothing and is recorded in the thread with the values it read. If no transition matches, the task needs a decision. A stage can be entered at most five times per task by default; after that the task needs a decision.

**Names are checked before a task runs.** `nigel validate` compares every name that an expression reads with the definition: a stage, a gate, and a field of `result` or of `task.results.<stage>`. A name that nothing declares is an error that names the file and the path. A misspelled field is therefore found when the definition is checked, not hours into a task. For this reason an action stage declares every field that an expression reads from its result. A part of a result that allows additional properties is not checked.

**Results and expressions have limits.** An agent chooses its result, and expressions then read it inside the control plane.

- A result has a size limit, 256 KB by default. A larger one is refused when it is handed in, and the agent is told.
- `nigel validate` limits the size and the depth of an expression.
- An expression walks through a list of at most 1,000 items by default.
- Pattern matching on text that an agent chose is bounded. `matches` reads a text of at most 1,000 characters by default, and `nigel validate` refuses a pattern that holds a repetition inside a repetition or a back-reference.
- An expression that passes a limit fails, and the task needs a decision. It is never read as false.

**Why.** A long text on a pattern that tries many ways keeps the control plane busy for minutes, and no task moves in that time.

Conditions judged by a model are not part of the first version. The planned form is a **judge step**. It asks a decision model one typed question about the task, for example "does this change touch the public API?", and hands in the answer with its probability. A transition can require a minimum probability and send the task to a person below it. The model sits behind a plug-in, for example TypeSafe's Jev or an LLM, so the engine depends on no vendor.

Until then a judgement is a stage of its own. An agent stage, or an action stage that calls an outside evaluator, hands in a typed result such as `{ pass, reason }`, and a transition reads it. The judgement is recorded in the thread like any other result.

**Gates** are checked after the stage's result arrives and before the transitions.

| Kind | What it does |
| --- | --- |
| `approval` | Asks a person a yes or no question about a subject. Records who decided, in which role, when, and for which content (see [What an approval binds](#what-an-approval-binds)). |
| `signal` | Waits for a JSON payload. A person can send it through the API or the CLI. A connector event can send it when the gate names one with `on`. |

- A gate has a `timeout` and an optional `when` expression.
- `who` is the role a person needs to answer. A gate with `on` needs no `who`: the connector has verified the event, and triage has matched it to this task.
- The first valid answer wins. An answer from someone without the role is refused and recorded.
- A gate that times out puts the task into needs decision.
- A condition that decides whether a person is asked must not rest only on what the judged agent reported. `nigel validate` warns when a gate asks about the result of its own agent stage, and the `when` of that gate, or a transition that leaves the stage without the decision of the gate, reads only that result. A gate whose `subject` is the result of another stage gets no warning: its stage is the judge there, and the agent that is judged is another one. Such a condition can read a fact that an action stage worked out, for example the files that a change touched. Otherwise the gate has no condition. **Why.** An agent that was misled hands in the value that keeps the person away, and the thread then shows a clean step that nobody saw.

### What an approval binds

An approval is worth as much as the link between the click and the content.

- **The subject.** A gate has a subject: what the person is asked to approve. It is the result of the stage, unless the gate names something else with `subject`. A gate that follows the review of a spec, for example, sets `subject: task.results.spec`, because the spec is approved and not the review. A `subject` names a whole result of a stage or one field of it. It is no free expression, so a gate cannot show less than it names.
- **What a person sees.** The engine gives every board the subject as it is, field by field. What an agent wrote about it is shown apart, as the agent's words. A board shows a character that cannot be seen as a mark, and it never turns text of the subject into a link with another text.
- A board says how much text it can show. When the subject is longer, the board shows the beginning, says that it is cut and how long the whole is, and links to the whole on nigel's own board. It offers no way to approve there. An approval is given where the whole subject is shown.
- **The digest.** When the gate opens, the engine writes the subject, the task, the stage, the entry and the name of the gate as one JSON object in the canonical form of RFC 8785 and takes the SHA-256 of its bytes. The gate stores the whole digest, and the thread records it. A result that holds a number which JSON does not carry exactly in every language is refused when it is handed in.
- **A decision carries the digest.** The command line prints it in the command, and a button holds it. The engine compares it under the task's lock, and it checks the role of the person in the same transaction. A decision without the digest, with a shortened one or with another one is refused and recorded. A decision that was made for an earlier result can therefore never approve a later one. The digest ties a decision to one opening of a gate and to its content. It does not prove that the person read the content.
- **The record.** A decision is recorded with the person, the role that allowed the answer, the board it came through, whether that board showed the whole subject, the time and the digest. A role that is taken away later does not undo a decision.
- **Used once.** A decision closes this gate for this entry of the stage, and nothing else. A move or a cancel closes the open gates of the entry, and a decision that arrives later is refused and recorded.
- A `signal` gate that a person answers is bound in the same way. A gate that a connector event answers carries no digest.
- **An agent cannot decide.** The engine tools of a run hold no tool for it, and a decision needs the token of a user. This holds where the agent cannot reach a user's token (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).
- **A subject binds only what it contains.** A result that points at something outside names it by an identifier that cannot change, for example a commit and not a branch, and a later stage compares the two.

From 0.3 a `signal` gate can declare a JSON Schema for its payload. The engine then refuses a payload that does not match, and a board shows the choices to the person. An approval answers yes or no. Such a gate carries a value, for example one of `ship`, `fix` and `abandon`, and a transition reads it.

In the example of [Definition files](definitions.md#definition-files), the `merged` gate waits until the pull request is closed. If it was merged, the task finishes. If it was closed without a merge, no transition matches and the task needs a decision.

In 0.1 a stage is one run, and stages follow one another. Later milestones let one stage hold more (see [Loops, parallel stages and sub-processes](#loops-parallel-stages-and-sub-processes)) and let several stages share one session (see [Stages that share a session](#stages-that-share-a-session)). An agent can create further tasks, and a task can declare that it needs other tasks to finish first.

## Loops, parallel stages and sub-processes

Four forms let one stage hold more than one run or more than one step. Each is declared in the definition, so the engine still decides what runs and when.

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
- The result carries `check: { ok, exit_code, rounds }`, and a transition can read `result.check.ok`.
- The command costs no tokens. A round costs one more turn, in a session and a sandbox that exist already.

**Why.** Writing, testing and fixing are one piece of work. As two stages, every failed test starts a new run of the agent stage, with a new sandbox and often a new session.

The command runs in a workspace that the agent controls. It saves rounds, and it proves nothing. A process that must prove a result also runs an action stage on a fresh copy (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). A stage that runs with a hosted agent service cannot declare a check, because the runner has no sandbox for it.

**Stages that run at the same time** (from 0.4). A stage can be a group of members:

```yaml
reviews:
  parallel:
    code:     { agent: reviewer, prompt: Review the change., result: { ... } }
    security: { agent: security-reviewer, prompt: Review the change for security., result: { ... } }
  to:
    - stage: implement
      when: result.code.blocking || result.security.blocking
    - stage: pull_request
```

- A member is an agent stage or an action stage. Each member has its own run, its own sandbox and its own result.
- The group ends when every member has ended. That is the join. Its result holds the result of each member under the member's name.
- Gates and transitions belong to the group. A member has none.
- When the run of a member fails, the other members finish, and the task then needs a decision.
- Members that change the same outside object, for example one branch, get in each other's way. A group fits members that only read, such as two reviews, or members that write to places of their own.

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
- An agent reads its item with `get_task`. An `env` value can read it as `item`.
- The stage ends when every run has ended. Its result is the list of the runs' results, in the order of the items.
- A list can hold at most 20 items by default. With more, the task needs a decision.

A group and a stage with `for_each` are for parts of one piece of work that share one thread, one budget and one approval. Work with a life of its own, such as one issue for each pull request, is a task of its own (see [What an agent can do](#what-an-agent-can-do)).

**A process inside a process** (from 0.4). A definition can hold further processes in `processes/<name>.yaml`. Such a file declares its inputs as a JSON Schema and its stages, like the process in `project.yaml`. A stage runs it:

```yaml
quality:
  process: review
  with: { commit: task.results.implement.commit }
  to: pull_request
```

- The task goes through the stages of the sub-process in the same thread. Their names carry the name of the calling stage in front: `quality.review`.
- Inside, an expression reads `inputs` and the results of the sub-process's own stages. It does not read the stages around it. A sub-process therefore works in every process that gives it its inputs.
- When the sub-process reaches `end`, the result of the calling stage holds the latest result of each of its stages by name. The gates and transitions of the calling stage follow.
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
  to: plan_review
implement:
  agent: builder
  session: work
  prompt: Build the approved plan.
  result: { ... }
  to: check
```

- When a task enters a stage whose session exists, the run goes on in it. The agent gets the stage prompt as its next turn, with what happened since the last turn of the session: the results of the stages that ran in between, the decisions at gates and the comments. The engine builds this text without a model.
- A session carries what the agent knows. It decides nothing. Each stage is still a run of its own, with the budget of one run and with its own prompt, skills, typed result, gates and transitions. The engine decides when the stage is entered.
- The stages of one session use the same agent, and so the same harness, model and environment. `nigel validate` refuses a session whose stages name different agents, and two agents never share a session.
- A stage of a session can have fewer rights than its agent. It lists `permissions` rules of its own, as `plan` does above (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). One agent then plans without the right to edit and builds in the same session.
- A member of a group and a stage with `for_each` cannot name a session, because their runs happen at the same time.
- A session name belongs to one process. A sub-process shares no session with the stages around it.
- A route that leaves a stage out breaks nothing. The first stage of the session that a task enters starts it, and each later one goes on from the last one that ran.
- A session can be lost, for example when its runner is gone or the adapter cannot resume (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). The run then starts a new session with the text that every fresh session gets. A stage must therefore reach its result without the earlier turns, and work that a later stage needs still leaves the sandbox.

**Why.** Stages that one agent does one after another are often one piece of work, such as planning a change and building it. As separate sessions, the agent reads the same files each time, and it works from a summary of what it found before. This is the reason for a [check inside a stage](#loops-parallel-stages-and-sub-processes), applied across stages.

**When not to share.** Every turn of a shared session carries all that came before, and the agent keeps the views that it formed. A stage that judges the work of another stage, such as a review, therefore keeps a session of its own. A reviewer in the author's session has the author's blind spots.

An approval binds what the person was shown (see [What an approval binds](#what-an-approval-binds)). An agent that goes on in the same session knows more than that: what it read, and what it thought and did not write down. Where a stage builds what a person approved in the session that wrote it, a stage with a session of its own therefore compares the work with the approved text.

## What an agent can do

Every agent run gets an engine tool server over MCP. Its token is valid for one attempt of that run.

| Tool | What it does |
| --- | --- |
| `get_task` | Returns the task's inputs and a summary of its thread. In a stage with `for_each` it also returns the item of this run. |
| `post_update` | Adds a progress note to the thread. |
| `ask` | Opens one or more questions for people. Each question can name who is asked. The agent then ends its turn. |
| `submit_result` | Hands in the stage result. The engine validates it against the schema. |
| `add_artifact` | Attaches a link or a file to the task. |
| `add_follow_up` | Records work that the agent noticed and will not do in this task, with a title and the reason. It does not change the task. People see the follow-ups on the task and turn them into tasks. |
| `create_task` | Creates another task in the same project. It can name tasks it needs. |
| `read_task` | Reads another task in the same project. It cannot write to it. |

`ask` does not block. The agent ends its turn and the run waits. The engine starts the next turn when every question of that call is answered or skipped. The next turn gets each answer with the name of the person who gave it. This avoids tool calls that hang for hours.

One call can hold several questions, and each question can name the people who are asked. This is how an agent questions a group, for example in a planning stage. It asks every question that can be answered now, waits for the answers, and asks the next round, until nothing is open. A person who was asked, or an owner, can answer or skip a question, and the agent is told who did. A reply from someone else is kept as a comment. So is an answer that arrives after the question closed, and its sender is told who answered first.

People answer in words. From 0.3, a message in the task's thread from a person who may answer also ends the wait. The agent gets the message at once, together with the questions that are still open. It then hands in its result, asks again, or ends its turn. A new `ask` call replaces the open questions: they close as answered in the thread and point at the message. When the agent only ends its turn, the questions stay open. This costs one model call per message. An approval gate never closes this way; only an approver's explicit approval or rejection closes it.

`create_task` is limited. An agent can create at most five tasks for one task by default, and a task that an agent created cannot create more. `project.yaml` can change both limits. A created task has its own budget.

The agent's own tools (MCP servers) are listed in its file and passed to the harness when the session starts. From 0.2 a connector can offer tools to an agent as well, for example to open a pull request. Such a tool runs outside the sandbox and holds the credential (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)).
