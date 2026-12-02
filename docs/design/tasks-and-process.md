# Tasks and the process

How work enters, what a task and its thread are, how the engine moves a task, and what an agent can do.

## Signals and triage

**Connector instances.** A connector is set up once per deployment with the CLI or the API. An instance has a name, its credentials (stored as secrets) and its own webhook URL. Several projects can use one instance.

**Signals.** A connector verifies an incoming webhook (signature check) and turns it into a signal with:

- a **delivery ID**, which identifies this one delivery;
- one or more **correlation keys**, which identify the outside objects it belongs to. Examples: `github:acme/api#12`, `slack:T1/C2/1700000000.1234`. A pull request event carries the pull request's key and the keys of the issues it says it closes;
- the outside actor, and whether that actor is the connector's own identity;
- the event type and a normalised payload.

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
- An event also carries a trust level. Text from people outside the project (an issue opened by a stranger, a web page) is marked external, and prompts present it as data, not as instructions. The marks around such text cannot be closed from inside it.
- Each harness adapter translates its own output into the engine's event types. The raw transcript is stored next to the thread for full detail.
- Known secret values are masked on the runner before events leave it.

A task has a state: open, blocked by other tasks, waiting on a person, finished, cancelled, or **needs decision**. A task needs a decision when the engine cannot go on by itself: no transition matched, a run failed for good, a gate expired, a budget ran out, or a task that it needs was cancelled. An owner then moves the task to a stage by hand or cancels it.

A task can name other tasks of its project that it needs. Until they are finished, the task is blocked: it starts no run, and it shows which tasks it waits for and their state. Needs are set when the task is created, so no cycle can form.

From 0.2 a project declares the inputs of its tasks as a JSON Schema, for example a channel and an audience. A signal file fills them from its event with expressions. A person fills them on the command line or through the API. The engine refuses a task whose inputs do not match. Inputs are set when the task is created and never change, so every stage sees the same values. Expressions read them as `task.inputs.<name>`. In 0.1 a task has a title, a body and labels.

The process engine reacts to events in thread order. A reaction and its effects are saved in one transaction, so a crash can neither lose a reaction nor apply it twice. Messages to outside systems go through an outbox with retries.

## The process

A stage is one of two kinds:

- **Agent stage.** Starts a harness in a sandbox with the stage prompt, the task's inputs and the agent's instructions. It costs tokens.
- **Action stage.** Runs a command in a sandbox. It costs no tokens. The result is `{ ok, exit_code }`, plus the JSON that the command prints as its last line, if any.
  - An action stage can declare a JSON Schema for that JSON with `result`, as an agent stage does. The engine checks what a successful command printed against the schema. When it does not match, the run fails and the task needs a decision. The output of a failed command is not checked, because a failed command often prints nothing.
  - The exit code 75 means that the command could not run, for example because a service that it needs is down. The engine then runs the command once more. When it cannot run a second time, the run fails and the task needs a decision. This keeps a check that could not run apart from a check that failed, and it uses up no return to an earlier stage.

Every agent stage declares a **typed result** as a JSON Schema. The agent hands in the result with an engine tool (see [What an agent can do](#what-an-agent-can-do)). The engine validates it. If a turn ends without a result, the engine reminds the agent once and then fails the run.

A stage can declare **artifacts** that come from its result, as in `implement` above. The engine attaches them once the result is valid, so this does not depend on the agent remembering. An artifact is a link (`url`) or a document (`document`, the text itself), for example a spec or a plan. For each artifact with a URL, the engine asks the project's connectors for a correlation key and adds it to the task.

**Transitions** are expressions in CEL. They can read `result`, `gates`, `task.labels`, `task.visits` and `task.results.<stage>` (the latest result of an earlier stage). The engine evaluates them in order and takes the first match. Evaluation costs nothing and is recorded in the thread with the values it read. If no transition matches, the task needs a decision. A stage can be entered at most five times per task by default; after that the task needs a decision.

**Names are checked before a task runs.** `nigel validate` compares every name that an expression reads with the definition: a stage, a gate, and a field of `result` or of `task.results.<stage>`. A name that nothing declares is an error that names the file and the path. A misspelled field is therefore found when the definition is checked, not hours into a task. For this reason an action stage declares every field that an expression reads from its output. A part of a result that allows additional properties is not checked.

Conditions judged by a model are not part of the first version. The planned form is a **judge step**. It asks a decision model one typed question about the task, for example "does this change touch the public API?", and hands in the answer with its probability. A transition can require a minimum probability and send the task to a person below it. The model sits behind a plug-in, for example TypeSafe's Jev or an LLM, so the engine depends on no vendor.

Until then a judgement is a stage of its own. An agent stage, or an action stage that calls an outside evaluator, hands in a typed result such as `{ pass, reason }`, and a transition reads it. The judgement is recorded in the thread like any other result.

**Gates** are checked after the stage's result arrives and before the transitions.

| Kind | What it does |
| --- | --- |
| `approval` | Asks a person a yes or no question. Records who decided, when, and for which result: the stage, the visit and a digest of the result. A decision that was meant for an earlier result is refused as stale. |
| `signal` | Waits for a JSON payload. A person can send it through the API or the CLI. A connector event can send it when the gate names one with `on`. |

- A gate has a `timeout` and an optional `when` expression.
- `who` is the role a person needs to answer. A gate with `on` needs no `who`: the connector has verified the event, and triage has matched it to this task.
- The first valid answer wins. An answer from someone without the role is refused and recorded.
- A gate that times out puts the task into needs decision.

From 0.2 a `signal` gate can declare a JSON Schema for its payload. The engine then refuses a payload that does not match, and a board shows the choices to the person. An approval answers yes or no. Such a gate carries a value, for example one of `ship`, `fix` and `abandon`, and a transition reads it.

In the example of [Definition files](definitions.md#definition-files), the `merged` gate waits until the pull request is closed. If it was merged, the task finishes. If it was closed without a merge, no transition matches and the task needs a decision.

Stages run one after another in the first version. Running stages in parallel is a later addition. An agent can create further tasks, and a task can declare that it needs other tasks to finish first.

## What an agent can do

Every agent run gets an engine tool server over MCP. Its token is valid for that run only.

| Tool | What it does |
| --- | --- |
| `get_task` | Returns the task's inputs and a summary of its thread. |
| `post_update` | Adds a progress note to the thread. |
| `ask` | Opens one or more questions for people. Each question can name who is asked. The agent then ends its turn. |
| `submit_result` | Hands in the stage result. The engine validates it against the schema. |
| `add_artifact` | Attaches a link or a file to the task. |
| `add_follow_up` | Records work that the agent noticed and will not do in this task, with a title and the reason. It does not change the task. People see the follow-ups on the task and turn them into tasks. |
| `create_task` | Creates another task in the same project. It can name tasks it needs. |
| `read_task` | Reads another task in the same project. It cannot write to it. |

`ask` does not block. The agent ends its turn and the run waits. The engine starts the next turn when every question of that call is answered or skipped. The next turn gets each answer with the name of the person who gave it. This avoids tool calls that hang for hours.

One call can hold several questions, and each question can name the people who are asked. This is how an agent questions a group, for example in a planning stage. It asks every question that can be answered now, waits for the answers, and asks the next round, until nothing is open. A person who was asked, or an owner, can answer or skip a question, and the agent is told who did. A reply from someone else is kept as a comment. So is an answer that arrives after the question closed, and its sender is told who answered first.

People answer in words. From 0.2, a message in the task's thread from a person who may answer also ends the wait. The agent gets the message at once, together with the questions that are still open. It then hands in its result, asks again, or ends its turn. A new `ask` call replaces the open questions: they close as answered in the thread and point at the message. When the agent only ends its turn, the questions stay open. This costs one model call per message. An approval gate never closes this way; only an approver's explicit approval or rejection closes it.

`create_task` is limited. An agent can create at most five tasks for one task by default, and a task that an agent created cannot create more. `project.yaml` can change both limits. A created task has its own budget.

The agent's own tools (MCP servers) are listed in its file and passed to the harness when the session starts.
