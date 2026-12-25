# nigel

The words that nigel's documents, code, commands and issues use for its concepts. [Architecture](docs/internals/architecture.md) explains how the parts fit together.

## Language

### Projects and definitions

**Deployment**:
One instance of nigel with its own control plane and data. Several projects can share a deployment.

**Team**:
A group of people who work on one or more projects. A person can belong to several teams, and teams can share a project. A person's role in the project determines what they can do there.

**Project**:
One product built on nigel. It has one active definition, an id that never changes and a name that can change.
_Avoid_: factory, except in the README

**Factory**:
The plain word for a project: work comes in, moves through stages and leaves as a finished result. The README uses it. The design documents say project.

**Definition**:
A folder of YAML and Markdown files that describes a project.

**Definition snapshot**:
A definition as it was applied, stored whole together with the skills that it names. A task keeps the snapshot that it started with for as long as it lives.

**Case**:
One example of how a task should move through a process, given the results or failures of its runs and the answers to its gates.

**Problem**:
One error, warning or unchecked part that the check of a definition reports. It has a code that keeps its meaning for good, and it names the file and the place it is about.
_Avoid_: finding, issue, diagnostic

**Environment**:
Where a run executes: sandbox provider, image, setup and start commands.

**Skill**:
A folder of instructions that an agent loads for one kind of work.

**Pack**:
A folder of processes, agents and skills that several projects share.

### The process

**Stage**:
One step of the process. It is an agent step, an action step, a gate or a loop, and from 0.3 it can be one call of a connector tool.

**Agent**:
A configured agent: harness, model, instructions, tools, secrets, budget.

**Action**:
A step that runs a command and needs no model.

**Gate**:
A stage that waits for a person or for an outside event. From 0.2 an approval can name an agent, and the gate then waits for the decision of that agent.

**Signal gate**:
A gate that waits for a payload. A person sends it, and from 0.3 a connector event can.
_Avoid_: signal, which is something that happened outside

**Entry**:
One time that a task enters a stage. Expressions read the count as `task.visits.<stage>`. The count is 1 after the first entry.

**Loop**:
A stage that holds stages and repeats them until every one of them passes.
_Avoid_: back, return, retry

**Round**:
One pass through the stages of a loop.
_Avoid_: iteration

**Start**:
A stage at which a task can begin. It stands at the top level of the process and needs nothing.

**Result**:
The typed value that a stage ends with. Expressions read it. A loop has none.

**Subject**:
What a person, or from 0.2 an agent, is asked to approve at a gate. An approval can bind an exact file version as well as a result or a field of it.

**Question**:
What an agent asks people in words while it works on a stage. Its run waits until every question that it asked is answered or skipped.
_Avoid_: question, for what a gate asks

**Answer**:
What closes an open gate: an approval, a rejection or a payload. A question has an answer as well, in words.

**Decision**:
The answer at an approval: approved or rejected. "Needs decision" is a state of a task, and what an owner then does is a move or a cancel.
_Avoid_: decision, for a move or a cancel

**Refusal**:
An answer that the engine did not take. It has a reason, and the gate stays as it was.

**Guard**:
The part of an expression that asks whether a value is there before the expression reads it. `has()` asks whether a stage gave a result. An optional step (`.?` or `[?]`) guards a read against a missing key or a `null` on the way. A comparison with `null` guards the value itself. A `filter` whose condition demands `s != null` or `has(s.f)` of its items guards the items that it keeps.
_Avoid_: check, condition

**Condition**:
The `when`, `passes` or `stops` of a stage: an expression that decides whether the stage runs, whether it has passed, or whether the task stops for a person.

**Verdict**:
Whether a stage passed or did not pass. A run that succeeded gets one, and a run that failed gets none.
_Avoid_: outcome

### Tasks and the thread

**Signal**:
Something that happened outside: an issue was labelled, a message was posted.
_Avoid_: signal, for the payload that answers a signal gate

**Triage**:
The intake step that decides what a signal means.

**Task**:
One unit of work. It keeps its identity from intake to the end, and its id is unique everywhere.

**Creation reference**:
An opaque identifier the caller gives one creation in a project. It stays with the task for its lifetime so that repeating the request cannot create a second task.

**Course**:
The stage at which a task was last put, by its creation or by a move, and every stage that follows from it. A loop that holds that stage belongs to the course as well, with every stage that follows from the loop. A task is finished when every stage of its course has passed or was skipped.
_Avoid_: path

**Path**:
The stages a task entered, in order, including loops and gates. Each entry counts, so a stage can appear more than once and a skipped stage does not appear.
_Avoid_: course

**Background action**:
Something that the engine does after the change that asked for it, such as unblocking a task that waited. It can happen twice without harm.

**Thread**:
The ordered history of one task. It is made of events.

**Event**:
One thing that happened to a task. It is recorded in the thread with who caused it, as a process event or a stream event (see [The event contract](docs/design/tasks-and-process.md#the-event-contract)).

**Payload**:
What an event holds besides who caused it and when, in the form that its type gives. It is made of content and structure.

**Content**:
The part of a payload that a person, an agent or an outside system wrote: a text, a result, an answer.

**Structure**:
The part of a payload that the engine made: a stage, a number, a state, a digest. The state of a task is told again from it.

**Removal**:
Taking the content of one event out of the thread for good. A mark stays in its place that says when and by whom and names the removal event, which says why, and the structure stays.
_Avoid_: erase, erasure, redact, delete

**Cursor**:
A string that names a place in the thread of one task. A client gets it from the engine, keeps it and sends it back, and never interprets or makes one.
_Avoid_: position, offset, sequence number

**Head**:
The task, the cursor and the hash of the newest process event of a thread. A person keeps it to see later that nothing is missing at the end.

**Retention**:
Deleting the stream events and the raw transcripts of a task that has ended, after the time that its project sets.
_Avoid_: cleanup, expiry, purge

**Artifact**:
A result attached to a task: a link, a file, a document.

**File version**:
The file a stage attached on one occasion. A replacement at the same path is another version, even if the bytes are the same.

**File catalogue**:
The list of files an attempt knows about, including those it can identify but cannot open in its workspace.

**File handoff**:
The set of file versions the runner puts in the workspace for an attempt.

**Memory**:
A short text that an agent records under a key for the later stages of its task. A new memory under the same key takes the place of the one before it.

### Runs

**Run**:
One execution of a stage for a task.

**Attempt**:
One claim of a run by a runner. A run that loses its runner gets a new attempt.

**Lease**:
The time for which an attempt holds its run. The runner renews it with a heartbeat.

**Active time**:
The time of an attempt in which it works. The time in which it waits for a person does not count.
_Avoid_: run time, duration

**Spec**:
What a run is given when it is claimed: its prompt or its command, its environment, its variables and the names of its secrets.

**Ended**:
Said of an attempt: the engine refuses what it writes for the run. Its runner can still [confirm that it is over](docs/internals/run-lifecycle.md#interruption-and-confirmation). From 0.2 a [late report](docs/design/runs-and-sandboxes.md#runs-runners-and-workspaces) of its end or of its usage is kept and changes no state.
_Avoid_: closed, stopped

**Over**:
Said of an attempt: its runner no longer holds the run. An attempt that a move or a cancel ended is not over yet. Even when it is over, work it started may still execute or need cleanup.
_Avoid_: done, finished

**Succeeded**:
Said of a run: it handed in a result that the engine took, whatever the result says. Whether its stage passed is the verdict.
_Avoid_: passed, for a run

**Failed**:
Said of a run: it ended without a result. Its stage gets no verdict, and the task needs a decision.
_Avoid_: failed, for a command that exited with another code than 0, or for a stage that did not pass

**Lost attempt**:
An attempt that the engine ended because its lease ran out or its runner was gone.

**Give-back**:
A runner hands a run back before the run has ended: when the runner stops, and when it cannot carry out a redirect in the session of the run. The run is queued again, and no lost attempt is counted.
_Avoid_: release, except in the name of the event

**Session**:
One conversation of a harness with its model, with everything that the agent read and did in it.

**Raw transcript**:
What a harness sent its adapter, before the translation into events, kept as one object for each attempt.
_Avoid_: log

**Output**:
What the commands of an attempt wrote to their output and their error output.
_Avoid_: log, for output; output, for the result of a stage

**Result file**:
The file into which the command of an action writes its result as a JSON object.

**Turn**:
One stretch of work of an agent in its session: from a message to the agent until the agent stops and hands control back.
_Avoid_: round, which belongs to a loop

**Steering message**:
A text that the engine writes for a live attempt, with answers, a comment or a redirect. Its runner hands it to the session.

**Comment**:
A text that a person writes on a task. It closes no question and no gate.
_Avoid_: note, message

**Redirect**:
A new instruction of an owner for the agent of a run. It interrupts the turn, and the agent goes on in the same session with the instruction.
_Avoid_: steer, interrupt, for the instruction

**Reminder**:
The message that a runner sends once when a turn ended without a result and without a question.

**Warm period**:
The time for which a runner keeps the session and the sandbox of a run that waits for answers. An answer inside it starts the next turn in the same session.

**Paused**:
Said of a run: its attempt ended while it waited for answers, and no runner holds it. It is queued again when its last open question closes.
_Avoid_: paused, for a task, which waits; suspended

**Placement**:
Where the harness of a run executes: inside the sandbox of the work, or split from it.

**Continuation**:
A run that carries on from an earlier run of the same stage, or of a stage that shares its session.
_Avoid_: continuation, for the next attempt of a paused run

**Runner**:
A process that claims runs and executes them.

**Runner API**:
The calls with which a runner reaches the control plane.
_Avoid_: runner protocol, which from 0.2 is the form of these calls between two processes

**Place**:
One of the runs that a runner holds at the same time.
_Avoid_: slot

**Harness**:
The agent runtime, for example Claude Code or Codex.

**Engine tool**:
An operation that nigel offers an agent for one attempt of a run.

**Engine tool server**:
The part of the runner that makes the engine tools of an attempt available to its harness.

**User tool**:
An operation that nigel offers an assistant acting for a person, within the rights that person grants it. The assistant is a client of nigel and holds no attempt.
_Avoid_: operator tool, because an operator runs a deployment

**Sandbox**:
The isolated place where a run's commands execute.

**Relay**:
The process that forwards the model requests of a harness and holds the model credential.

**Proxy**:
The process on a runner that all outbound traffic of a sandbox passes. It refuses hosts that are not allowed, and it adds credentials outside the sandbox.

### Plug-ins

**Plug-in**:
A part of nigel that can be exchanged and that a definition names by its name: a harness adapter, a sandbox provider, a connector or a board. Every plug-in lives in the repository of nigel.
_Avoid_: extension, integration

**Adapter**:
The plug-in that drives one kind of harness.
_Avoid_: driver

**Sandbox provider**:
The plug-in that creates the sandboxes of one kind, for example a folder on the runner or a container.
_Avoid_: provider alone, where the model provider could be meant

**Model provider**:
The company whose service answers the model requests of a harness.

**Capability**:
What a plug-in declares that it can do. It is true only when it works.

**Fake**:
An adapter or a sandbox provider that does what a script says, with no model and no real process.

**ACP wrapper**:
The program that makes one harness speak the Agent Client Protocol.
_Avoid_: wrapper alone

**Process guard**:
The small process under which the `local` provider starts each process of a run. It ends them when the runner is gone.
_Avoid_: guard alone, which is a part of an expression

### External operations

**Approved tool catalogue**:
The versions of one server's tools that a project accepts. An agent can select a subset. A call still needs permission.

**Invocation**:
One accepted tool call. Several exchanges with the destination can belong to the same invocation.

**External effect**:
A change outside nigel, such as the creation of an issue.

**External subject**:
The resource an operation can affect, within a destination and account. Merging and closing one pull request are different effects on the same subject.

**Effect key**:
The identity of an intended external change across attempts. Equal arguments alone do not mean the same change.

**Dispatch**:
One authorised submission of an operation. A repeat is a new dispatch of the same intended effect.

**Reconciliation**:
Checking the destination for evidence of what happened to an earlier operation.

**Compensation**:
A separate action that counteracts an earlier effect. Closing an issue compensates for opening it without undoing its history.

**Asynchronous external operation**:
Work an outside system accepts and that nigel can observe after the original call ends. A timeout alone establishes no such operation.

**Operation handle**:
A reference a caller can use to follow one asynchronous external operation. The reference grants no access by itself.

**Wait occurrence**:
One durable wait for a fixed set of operations. Resuming it keeps its identity and deadline. Waiting again starts a new occurrence.

**Yield**:
An agent's request to set its assignment aside until a condition is met or the wait expires. A yield alone does not mean execution stopped.

**Operation requirement**:
What a project requires an operation to establish before work can progress. It can outlive the agent that started the operation.

**Capacity grant**:
An allocation for one opportunity to submit work. It gives no permission to submit or spend.

**Execution expenditure**:
What it costs to carry out an assignment, including paid recovery. A fee for placing an advertisement is execution expenditure.

**Business expenditure**:
Money an assignment commits on behalf of its owner, such as the amount an advertising campaign may spend.

### People and outside systems

**Connector**:
A plug-in for an outside system. It can receive signals and act as a board. It is set up once per deployment as a named instance.

**Board**:
A place where people see tasks, read along, answer, approve and steer. nigel has its own; Slack and others are plug-ins.

**Operator**:
The person who runs a deployment. The role stands above the projects (see [People: watching and steering](docs/design/people-and-boards.md#people-watching-and-steering)).

### Reviews when nigel builds nigel

**Finding**:
A reviewer's claim about a defect in the work under review. It keeps its identity across rounds, even when one correction answers several findings.

**Discovery**:
A defect the reviewer can show but that lies outside the task. A defect the change introduces, worsens or makes reachable, or that the task requires the change to fix, is a finding.
