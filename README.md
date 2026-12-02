# nigel

nigel is an open-source orchestration engine for AI agents. It turns signals from outside systems into tasks, moves each task through a process that it enforces, and hands each step to an agent harness such as Claude Code or Codex in a sandbox. People can watch the work and steer it from Slack.

> **Status: design stage.** Nothing described here is built yet. This document is the design for the first version. It will move to `docs/` once there is code to describe.

## Contents

- [Why](#why)
- [Goals](#goals)
- [Ground rules](#ground-rules)
- [Why a control plane](#why-a-control-plane)
- [Terms](#terms)
- [How it works](#how-it-works)
- [Implementation](#implementation)
- [Testing](#testing)
- [Milestones](#milestones)
- [Not decided yet](#not-decided-yet)
- [Later](#later)
- [Prior art](#prior-art)
- [Licence](#licence)

## Why

nigel is meant to run agent work for many kinds of product, for example a software factory. Engines that exist today tend to be tied to one product, tied to one vendor's hosted control plane, or slow to pick up new harnesses and models. Two needs follow from that:

1. Work must be able to enter from anywhere: Slack, Linear, a spec, a failing test, an incoming call.
2. Every part must be swappable: harness, model, sandbox.

## Goals

### Goals for the first version

- A control plane that turns outside signals into tasks, moves tasks through a declared process, and starts agents for them.
- A process that the engine enforces. Order, approvals and budgets do not depend on an agent behaving well.
- Swappable harnesses, sandboxes and connectors, each behind a plug-in interface with two real implementations.
- One durable, ordered history per task. People can watch it live, replay it, and steer the work through Slack.
- No duplicate work: one signal starts at most one task in a project, and a crashed run never holds work forever.
- Steps that need no model cost no tokens.
- One path that works end to end (see [Milestones](#milestones)).

### What nigel must be best at

- **Proof.** Every transition is recorded with the values it read and with who approved. Anyone can check why a task is where it is.
- **Speed.** A run starts from a kept sandbox, a warm spare or a snapshot whenever it can.
- **Choice.** Any harness, any model, any kind of sandbox and any connector, each behind an interface with a conformance kit.
- **Watching and steering.** People see the work live where they already talk, and they can steer it in the middle of a turn.
- **Measurement.** Cycle time, rework, active time and tokens come from the thread, exact and without extra instrumentation. Recorded tasks can be replayed against a changed definition.
- **Context and governance.** What an agent was told is typed and recorded. Rules that people would check by hand are gates.
- **Openness.** Self-hosted, Postgres only, and no fee per agent or per run.

### Not in the first version

- A web UI. The first version has an API, a CLI and Slack.
- Taking over a sandbox by hand.
- Scorers, benchmarks and self-improvement.
- Plug-ins for other automation tools. The deterministic step in the first version runs a command.
- Sandbox providers beyond local, Docker, the warm pool and one provider with snapshots. Hosted services (E2B, Daytona, Vercel Sandbox, Unikraft Cloud) and Kubernetes follow.
- Connectors other than GitHub and Slack. Schedules and generic webhooks come next.
- A GitHub App. The GitHub connector uses a token at first.
- Rules written as code by product builders. The internal rule interface exists, but only built-in rules use it.
- Agents that the engine did not start claiming tasks ("bring your own agent").
- Several organisations in one deployment. One deployment serves one organisation with many projects.
- More than one control-plane process at a time.
- Outbound network allow-lists for sandboxes.
- Budgets in money. The engine keeps no price table. Budgets are in active time and tokens (see [Control at the edges](#control-at-the-edges)).
- Syncing a definition from a git repository. A definition is applied with the CLI.
- Real-time voice.

### What nigel must never become

The project has failed, even if it works, when any of these is true.

- The engine contains its own agent loop or calls a model to do agent work.
- The core knows about repositories, pull requests or code. Those belong in connectors, definitions and artifacts.
- Running nigel needs an account with a vendor, to11 included.
- A person cannot find out why something happened from the task history alone.

## Ground rules

- **Language:** plain TypeScript. It runs on Node.js (current LTS) and on Bun, and the core uses no runtime-specific API.
- **The engine never runs its own agent loop.** It starts a harness in a sandbox with a goal, tools and a budget, and records what happens.
- **Every signal passes triage before it becomes a task.**
- **Control lives at the edges:** sandbox, tool access, spend and human approval.
- **Storage is Postgres.**
- **Ideas are borrowed from other projects; code is not.**

## Why a control plane

Three designs were considered for what sits at the center.

| Option | What it is | Trade-off |
| --- | --- | --- |
| Scripts at the center | Each product is a set of workflow scripts that the engine keeps alive | Most predictable. Least dynamic. Needs a durable workflow runtime, which is the hardest part to build. |
| A shared board at the center | Everything is a message or task on a shared log; agents pull work | Most dynamic, smallest core. Nothing enforces a process. |
| **A control plane at the center** | A durable task log, rules that react to events, and runners that start agents | Enforced where rules exist, dynamic elsewhere. Most design up front. |

nigel uses the control plane. It matches both needs from [Why](#why). It also contains a board: every task has a shared thread that agents and people read and write (see [Boards](#boards)).

A fourth design, a lead agent that delegates to sub-agents, was dropped early. Harnesses already do this inside themselves.

## Terms

| Term | Meaning |
| --- | --- |
| Project | One product built on nigel. It has one active definition. |
| Definition | A folder of YAML and Markdown files that describes a project. |
| Connector | A plug-in for an outside system. It can receive signals and act as a board. It is set up once per deployment as a named instance. |
| Board | A place where people see tasks, read along, answer, approve and steer. nigel has its own; Slack and others are plug-ins. |
| Signal | Something that happened outside: an issue was labelled, a message was posted. |
| Triage | The intake step that decides what a signal means. |
| Task | One unit of work. It keeps its identity from intake to the end. |
| Thread | The ordered history of one task. It is made of events. |
| Stage | One step of the process. It is an agent step or an action step. |
| Agent | A configured agent: harness, model, instructions, tools, secrets, budget. |
| Action | A step that runs a command and needs no model. |
| Gate | A point where a stage waits for a person or for an outside event. |
| Run | One execution of a stage for a task. |
| Continuation | A run that carries on from an earlier run of the same stage. |
| Runner | A process that claims runs and executes them. |
| Environment | Where a run executes: sandbox provider, image, setup and start commands. |
| Harness | The agent runtime, for example Claude Code or Codex. |
| Sandbox | The isolated place where a run's commands execute. |
| Artifact | A result attached to a task: a link, a file, a document. |
| Skill | A folder of instructions that an agent loads for one kind of work. |

## How it works

### The flow

```
outside system
   │ webhook
   ▼
connector ──► signal ──► triage ──► task ──► stage ──► run (queued)
                            │                              │ claimed with a lease
                            └─ follow-up on an             ▼
                               existing task           runner ──► sandbox ──► harness
                                                           │
   thread (ordered events) ◄───────────────────────────────┘
        │
        ├─► process engine: evaluates gates and transitions, enters the next stage
        ├─► connectors: milestones, questions and approval requests go out
        └─► API and CLI: live stream and replay
```

There are two kinds of process:

- **The control plane** receives signals, holds all state, runs the process engine and serves the API.
- **Runners** connect outbound to the control plane. No inbound port is needed on a runner's machine.

### Definition files

A project is described by files.

```
project.yaml              name, budget, boards, the process
agents/<name>.md          front matter is configuration; the body is the instructions
signals/<name>.yaml       which signals start work, and where
environments/<name>.yaml  sandbox provider, image, setup and start commands
skills/<name>/SKILL.md    optional skills, copied into the sandbox
```

Example, shortened:

```yaml
# project.yaml
schema: v0
name: issue-to-pr
budget: { tokens: 5000000, duration: 6h }    # for one task
boards:                                      # where people see the tasks, besides nigel's own board
  - connector: slack
    channel: C0123456789
process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Read the issue. Write a short plan. Ask if anything is unclear. Do not edit code.
      result:
        type: object
        required: [plan, risky]
        properties:
          plan: { type: string }
          risky: { type: boolean }
      gates:
        plan_approval:
          kind: approval
          when: result.risky
          who: approver
          timeout: 72h
      to:
        - stage: implement
          when: "!result.risky || gates.plan_approval.approved"
        - stage: plan
          when: gates.plan_approval.rejected
    implement:
      agent: builder
      prompt: Implement the approved plan on the current branch. Push it and open a pull request. Do not merge.
      result:
        type: object
        required: [pr_url]
        properties:
          pr_url: { type: string }
      artifacts:
        - url: result.pr_url
      to: check
    check:
      action:
        run: npm test
        environment: docker-node
      gates:
        merged:
          kind: signal
          on: { connector: github, event: pull_request.closed }
          when: result.ok
          timeout: 14d
      to:
        - stage: end
          when: result.ok && gates.merged.payload.merged
        - stage: implement
          when: "!result.ok && task.visits.implement < 3"
```

```markdown
<!-- agents/planner.md -->
---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: docker-node
budget: { duration: 45m, tokens: 2000000 }   # for one run
permissions:
  - { kind: execute, match: "git push --force*", decision: deny }
---
You plan changes for the acme/api repository.
```

```yaml
# signals/labeled-issue.yaml
connector: github
event: issue.labeled
filter: { repo: [acme/api], label: [agent] }
start: plan
```

```yaml
# environments/docker-node.yaml
sandbox: docker
image: node:24
secrets: [GITHUB_TOKEN]
setup:                      # prepares what does not depend on the task; the result may be reused
  - git clone "https://x-access-token:$GITHUB_TOKEN@github.com/acme/api.git" .
  - npm ci
start:                      # runs at the start of every run
  - git fetch origin
  - git checkout "task/$NIGEL_TASK_ID" 2>/dev/null || git checkout -b "task/$NIGEL_TASK_ID"
  - npm ci
```

Rules for definitions:

- The engine publishes a JSON Schema for every file type and rejects unknown keys.
- `nigel validate` checks a definition without applying it.
- `nigel apply` validates and then applies the whole definition as one unit. If validation fails, the previous definition stays active.
- Each applied definition is stored as a snapshot. A task keeps the snapshot it started with, even after a newer one is applied.
- `connector: github` names a connector instance. Connector instances are not part of the definition (see [Signals and triage](#signals-and-triage)).
- Fields that hold a condition or a value (`when`, `url`, `env` values) are plain CEL expressions. There is no text templating. Prompts are plain text; an agent reads the task's inputs with a tool (see [What an agent can do](#what-an-agent-can-do)).

### Skills

A skill is a folder with a `SKILL.md` file and optional further files. It holds the instructions for one kind of work, for example how to question people about a plan. An agent file lists the skills that the agent gets:

```yaml
skills: [grilling, tdd@stable]
```

- A name is looked up in the definition's `skills/` folder first and then in the **skill registry**.
- The skill registry belongs to the deployment, and all its projects share it. `nigel skill store <name> --dir <folder>` saves a new version. A label such as `stable` points at one version. A reference without a label means the label `latest`.
- `nigel apply` resolves every reference to one version and stores the skill's files in the definition snapshot. A running task therefore keeps the skills it started with.
- A stage can add skills to those of its agent with its own `skills` list. One agent can then do several kinds of work, for example write a spec in one stage and review code in another.
- The runner writes each skill into the folder where the harness looks for skills. The harness adapter names that folder.
- The runner names the file of every skill in the prompt. The agent therefore reads the skills of its stage even when the harness would not load them by itself.
- A skill that was written for a chat works unchanged. The agent is told that "the user" means the people on the task, and that the stage prompt wins where it disagrees with a skill.
- The registry needs no outside account. Other skill sources can be added later as plug-ins.

**Where instructions go.** An agent learns what it needs from four places. The example is a product that writes content.

| What the agent must know | Where it goes | Example |
| --- | --- | --- |
| Who it is and how it always behaves | The body of the agent file. The harness gets it as the system prompt, or in front of the first message when the harness has no such setting. | "You write for acme. Use plain words. Make no claim without a source." |
| How to do one kind of work | A skill, listed in the agent file or on a stage. Several agents and projects can share it, and a task keeps the version it started with. | `brand-voice`: the style guide, the word lists, good and bad examples |
| What to do in this step | The stage prompt | "Write the launch post from the approved outline." |
| The facts of this piece of work | The task and the results of earlier stages | The brief, the outline |

Material that is large or changes often, such as product documents, is fetched by the environment's commands or read through the agent's own tools.

A prompt asks; it does not enforce. What must hold is checked by a later stage: a reviewing agent with its own skill hands in findings, and a transition or a gate blocks on them (see [The process](#the-process)).

### Signals and triage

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

### Tasks and the thread

Everything that happens to a task is an event in its thread: the signal, each stage, each run, agent messages, tool calls, questions, answers, approvals, comments, artifacts, results, and each transition with the values it used.

- Events in a thread have a strict order. Writes to one task are serialised.
- Every event carries who caused it. The control plane stamps this; an agent cannot set it.
- An event also carries a trust level. Text from people outside the project (an issue opened by a stranger, a web page) is marked external, and prompts present it as data, not as instructions. The marks around such text cannot be closed from inside it.
- Each harness adapter translates its own output into the engine's event types. The raw transcript is stored next to the thread for full detail.
- Known secret values are masked on the runner before events leave it.

A task has a state: open, blocked by other tasks, waiting on a person, finished, cancelled, or **needs decision**. A task needs a decision when the engine cannot go on by itself: no transition matched, a run failed for good, a gate expired, a budget ran out, or a task that it needs was cancelled. An owner then moves the task to a stage by hand or cancels it.

A task can name other tasks of its project that it needs. Until they are finished, the task is blocked: it starts no run, and it shows which tasks it waits for and their state. Needs are set when the task is created, so no cycle can form.

The process engine reacts to events in thread order. A reaction and its effects are saved in one transaction, so a crash can neither lose a reaction nor apply it twice. Messages to outside systems go through an outbox with retries.

### The process

A stage is one of two kinds:

- **Agent stage.** Starts a harness in a sandbox with the stage prompt, the task's inputs and the agent's instructions. It costs tokens.
- **Action stage.** Runs a command in a sandbox. It costs no tokens. The result is `{ ok, exit_code }`, plus the JSON that the command prints as its last line, if any. The exit code 75 means that the command could not run, for example because a service that it needs is down. The engine then runs the command once more. When it cannot run a second time, the run fails and the task needs a decision. This keeps a check that could not run apart from a check that failed, and it uses up no return to an earlier stage.

Every agent stage declares a **typed result** as a JSON Schema. The agent hands in the result with an engine tool (see [What an agent can do](#what-an-agent-can-do)). The engine validates it. If a turn ends without a result, the engine reminds the agent once and then fails the run.

A stage can declare **artifacts** that come from its result, as in `implement` above. The engine attaches them once the result is valid, so this does not depend on the agent remembering. An artifact is a link (`url`) or a document (`document`, the text itself), for example a spec or a plan. For each artifact with a URL, the engine asks the project's connectors for a correlation key and adds it to the task.

**Transitions** are expressions in CEL. They can read `result`, `gates`, `task.labels`, `task.visits` and `task.results.<stage>` (the latest result of an earlier stage). The engine evaluates them in order and takes the first match. Evaluation costs nothing and is recorded in the thread with the values it read. If no transition matches, the task needs a decision. A stage can be entered at most five times per task by default; after that the task needs a decision.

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

In the example, the `merged` gate waits until the pull request is closed. If it was merged, the task finishes. If it was closed without a merge, no transition matches and the task needs a decision.

Stages run one after another in the first version. Running stages in parallel is a later addition. An agent can create further tasks, and a task can declare that it needs other tasks to finish first.

### Runs, runners and workspaces

**Runs and leases**

- Entering a stage queues a run. The run names an environment.
- A runner announces which sandbox providers it has. It claims the oldest queued run that it can execute.
- A claim is a **lease** that the runner renews with a heartbeat. If the runner dies, the lease expires. The run is then queued again, up to a maximum number of attempts (two by default). After that the run fails and the task needs a decision.
- The runner creates the sandbox, runs the setup and start commands, injects the allowed secrets, starts the harness through its adapter, forwards events, and reports the end state.
- The runner always enforces the time limit of a run.
- A claimed run cannot wait for ever on work that never starts. A setup or start command has a timeout, and a harness that sends nothing after its first message fails the run.

The runner protocol is outbound-only and language-neutral. Appending events is safe to retry.

**A sandbox is disposable.** A run must be able to start in a fresh sandbox on any runner, because a runner can die. Work that a later run needs must leave the sandbox: pushed to an outside system such as a git branch, attached as an artifact, or put in the stage result.

- Every run gets these environment variables: `NIGEL_PROJECT`, `NIGEL_TASK_ID`, `NIGEL_STAGE`, `NIGEL_RUN_ID`.
- A stage or an environment can declare more with `env`. Each value is an expression over the task, for example `PR_URL: task.results.implement.pr_url`.
- Values are passed as environment variables. They are never pasted into command text.
- The core has no repository feature. An environment prepares its workspace with commands. In the example, every run works on a clone of the repository with the branch `task/<task id>` checked out. That is how `check` tests what `implement` pushed.
- An environment has two lists of commands. `setup` prepares what does not depend on the task, for example cloning and installing dependencies, and the engine may reuse its result. `start` runs at the start of every run, for example to fetch and check out the task's branch.

**Access without the credential.** An agent needs the outside systems it works on. It reads discussions and check results, pushes its work so that the work survives the sandbox, and opens the pull request. It does not need a credential that reaches further than its task or lives longer than its run. nigel keeps the two apart.

- **Content in.** An environment can list `sources`. Each names a connector and what to fetch, for example a repository. The runner fetches it outside the sandbox, keeps a copy for later runs, and places it in the sandbox before `setup`. The first copy needs no token inside the sandbox, and the clone step drops out of every run.
- **Access during the run.** When a command in the sandbox needs a credential, for example `git push`, it asks a broker on the runner. The broker hands out a short-lived credential that covers only what the task needs, for example one repository. Where the provider allows it, the request goes through a proxy that adds the credential outside the sandbox instead. The long-lived secret never enters the sandbox.
- **Limits.** The connector applies the limits that the outside system offers, for example a credential for one repository and branch rules that keep the agent's identity off protected branches. These hold even when an agent ignores its instructions.
- **Publishing by the engine.** A stage that must run without any outside access can `publish` a source instead. After a valid result, the runner hands the changed content to the connector, which publishes it under the task's name and returns a link. This also serves content that has no push of its own.
- **Secrets** that an environment names are given to its `setup` and `start` commands only. The harness process gets a secret only when the agent file names it.

These parts are the same for every product. Which one a project leans on differs. A software project lets the agent push through the broker. An advertising project would give the agent read access to campaign results through a tool and let the engine publish an approved ad through the connector, because that credential can spend money.

Commands that clone with a token still work, and the example above uses one for brevity. It is the weakest choice: a long-lived token is inside the sandbox. The broker, sources and publishing arrive with 0.3.

**Waiting and continuing.** A kept sandbox saves time and tokens, so the engine reuses one when it can.

1. When an agent asks a question, its turn ends and the run waits. The runner keeps the session and the sandbox alive for a **warm period**. An answer inside that period starts the next turn in the same session.
2. After the warm period, the runner closes the session and stops the sandbox. It keeps the stopped sandbox for a **retention period** and then destroys it. The run ends as paused.
3. When the answer arrives later, the engine queues a **continuation** that points at the paused run. The runner that holds the stopped sandbox has the first claim for a short time. It starts the sandbox and resumes the harness session, if the adapter can resume.
4. If that runner does not claim in time, or the sandbox is gone, or the adapter cannot resume, any runner takes the continuation. It starts a fresh sandbox and a new session. The new session gets the stage prompt, the task's inputs, earlier results, the questions, answers and comments from the thread, and the new answer. The engine builds this text without a model.

The same steps apply when a stage is entered again, for example after a failed check. They also apply after a budget is raised. A run that is lost in a crash always continues on the fresh path.

**Starting fast.** A fresh sandbox that runs every command is the slowest way to start a run. It is also the one that always works, so it stays the reference: a run that starts any other way must reach the same result. The engine uses a faster way when the provider offers one, in this order:

1. **The kept sandbox** of the same task, as described above.
2. **A warm spare.** A sandbox that was prepared before any run needed it, with `setup` done and, when the adapter allows it, the harness already started.
3. **A snapshot.** `setup` ran once, the provider saved the result, and each run starts from the saved state. Some providers can also **fork** a running sandbox, memory included.
4. **A fresh sandbox**, then `setup`.

`start` runs in every case. A warm spare or a snapshot belongs to one environment of one definition snapshot, and it is rebuilt when it is older than the environment's `refresh` period. The thread records which way a run started and how long the start took.

### Plug-in interfaces

Each interface ships with a **conformance test kit**, so anyone who writes a plug-in can check it. The sketches below show the shape; exact signatures are not final.

**Harness adapter**

```ts
interface HarnessAdapter {
  capabilities: { resume: boolean; injectMidTurn: boolean; interrupt: boolean;
                  permissionRequests: boolean; usage: boolean }
  start(spec: SessionSpec): Session            // goal, instructions, model, tools, sandbox handle
  resume(sessionId: string, spec: SessionSpec): Session
}
interface Session {
  events: AsyncIterable<HarnessEvent>          // messages, tool calls, usage, permission requests, turn end
  send(message: string): Promise<void>         // starts the next turn
  inject?(message: string): Promise<"injected" | "not_running">   // delivers into the running turn
  interrupt(): Promise<void>
  decidePermission(requestId: string, decision: "allow" | "deny"): Promise<void>
  close(): Promise<void>
}
```

Implementations in the first version:

- **ACP adapter.** Drives any harness that speaks the Agent Client Protocol. It is tested with Claude Code and Codex through their ACP wrappers. The interface must not expose ACP types, so that a harness without ACP can get its own adapter later.
- **Fake adapter.** Plays back scripted events. It is used in tests and in the conformance kit.

The adapter starts the harness in a mode where it asks for permission, so the engine can decide (see [Control at the edges](#control-at-the-edges)). Each adapter records in its capabilities what its harness reports and supports.

A capability is true only when it works. The engine decides from the capabilities what it does, and it never calls a method to find out. The conformance kit fails an adapter that declares more than it can do.

**What ACP gives today.** Steering during a turn is not part of the protocol. It is an extension that the Claude Code wrapper implements; an agent without it gets a comment at the start of its next turn. A redirect is a cancel followed by a new turn in the same session. A permission request is a call that waits on the live connection, so it ends when the runner is gone. Whether Claude Code and Codex need adapters for their native interfaces is decided in 0.3, from measurement.

**Sandbox provider**

```ts
interface SandboxProvider {
  capabilities: {
    suspend: boolean      // stop a sandbox and start it again with its files
    snapshot: boolean     // save a prepared sandbox and create new ones from it
    fork: boolean         // copy a running sandbox, memory included
    persistent: boolean   // a sandbox can outlive its run and be attached again
  }
  create(spec: EnvironmentSpec, from?: SnapshotRef): Promise<Sandbox>
  attach?(id: string): Promise<Sandbox>
}
interface Sandbox {
  spawn(command: string[], opts: { env: Record<string, string>; cwd?: string }): Process  // stdio streams
  writeFile(path: string, data: Uint8Array): Promise<void>
  readFile(path: string): Promise<Uint8Array>
  suspend?(): Promise<void>
  resume?(): Promise<void>
  snapshot?(): Promise<SnapshotRef>
  fork?(): Promise<Sandbox>
  destroy(): Promise<void>
}
```

nigel is meant to work with every kind of sandbox. A provider reports what it can do, and the engine uses what is there. No kind is required.

| Kind | Examples | What it brings |
| --- | --- | --- |
| A folder on the runner | Local | No isolation. For development. |
| Container | Docker, Podman, also with gVisor or Kata as the runtime | Isolation. A prepared image works as a snapshot. |
| MicroVM or unikernel | Firecracker, Unikraft | Its own kernel per sandbox. Starts from a snapshot in milliseconds. Can fork a running sandbox. |
| Hosted sandbox service | E2B, Daytona, Vercel Sandbox, Unikraft Cloud | No machines to operate. |
| Cluster | Kubernetes pods | Fits an existing cluster. |
| Durable machine | One machine per project with one workspace per task | Nothing to start. Weaker separation between tasks. |

Implementations in the first version:

- **Docker.** One container per run. A continuation can reuse the stopped container, and a prepared image is its snapshot.
- **Local.** A directory on the runner's machine. It gives no isolation and is for development only.
- **Warm pool.** A wrapper around any other provider. It keeps a set number of prepared sandboxes ready and hands one out when a run starts.
- **One provider with snapshots.** Which one is decided by measuring the time from claim to the first agent turn on our own workload.

**Connector**

A connector has two halves, and both are optional:

- **Receive.** Verify a webhook, turn it into signals with their delivery ID and correlation keys, and name the outside actor.
- **Board.** Be a board for tasks (see [Boards](#boards)): show milestones, questions and approval requests, and turn what people do there back into signals. Milestones come from one typed stream that the API also serves, so a board stays thin.

A connector also answers one question for the engine: "which correlation key belongs to this URL?" It returns nothing for a URL it does not know.

**Board**

```ts
interface Board {
  capabilities: { buttons: boolean; privateNotes: boolean; verifiedIdentity: boolean; files: boolean }
  open(task: TaskRef): Promise<BoardThread>                  // the place for this task
  post(thread: BoardThread, item: Milestone | Question | ApprovalRequest | Artifact): Promise<BoardMessage>
  update(message: BoardMessage, state: ItemState): Promise<void>   // for example "answered by alice"
  tell?(person: PersonRef, thread: BoardThread, text: string): Promise<void>   // a private note
}
```

What people do on a board comes back as signals: a comment, an answer, a decision, a stop or a redirect. Each carries the person's identity on that board, and the engine maps it to a user and a role.

Implementations in the first version:

- **nigel's own board.** The API and the CLI. It needs no outside account.
- **GitHub.** It is set up with a token and a webhook secret. It receives issue, issue comment, pull request, review and check events. As a board it is small: a comment when work starts and when it ends.
- **Slack.** It is set up with a bot token and a signing secret, from an app manifest that nigel provides. It receives app mentions, thread replies and button clicks. As a board it has one thread per task: started, question, approval request, artifact added, finished. It does not show every tool call.

### What an agent can do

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

### Boards

A **board** is a place where people see tasks, read along, answer, approve and steer. The thread is the record. A board shows the thread and feeds into it, and it never replaces it: the engine writes the thread in one transaction with the state of the process, and the thread is the proof of why a task moved.

- **nigel has its own board.** It needs no outside account. Until 0.5 it is the API and the CLI; the console of 0.5 is a web page on top of it.
- **Other boards are plug-ins.** A Slack thread, a GitHub issue or a Vercel Board can show the same task. A project can use several boards at once, and a task has the same state on each.
- **One interface.** Every board implements the interface in [Plug-in interfaces](#plug-in-interfaces) and passes its conformance kit.
- **The rules live in the engine.** Who may answer, that the first answer wins, and that typed text never approves are decided in one place. A board only translates, so the rules are the same on every board.
- **A board says what it can do:** buttons, private notes, verified identity, files. The engine uses what is there. A board that cannot verify who acted cannot carry an approval.
- **nigel's own board is not a chat product.** It shows tasks, their threads and what waits on whom. It has no free channels, no reactions and no file sharing. A team that wants a chat app uses Slack, and a team that wants a general message board that it hosts itself uses Vercel Board.

**One protocol for boards (to be tested before 0.2).** Vercel Board has an open protocol with a conformance kit. nigel could serve that protocol on top of its own threads: a task is a thread, an event for people is a message, and a state is a label. Vercel Board's command line, its viewer and its sync with Slack, GitHub and Linear would then work against nigel directly, with no second store. The protocol has not reached 1.0, so nigel tests this first (see [Not decided yet](#not-decided-yet)).

### People: watching and steering

**Watching**

- The API streams a task's thread live and serves it from any earlier point.
- The CLI can tail a thread or replay it from the start.
- A board such as a Slack thread shows milestones and links to the full history.

**Steering**

| Level | From | Who | What the engine does |
| --- | --- | --- | --- |
| Comment | 0.1 | Commenter | Delivers it to the running agent: during the turn when the adapter can, otherwise at the start of the next turn. The sender is told which. |
| Answer | 0.1 | The people asked, or an owner | Closes the open question. |
| Approve or reject | 0.1 | Approver | Closes an approval gate. Typed text never does. |
| Redirect | 0.1 | Owner | Interrupts the current turn and starts a new one in the same session with the instruction. |
| Cancel | 0.1 | Owner | Stops the run and cancels the task. |
| Stop | 0.2 | Commenter | Interrupts the run. The task then needs a decision, and the thread names who stopped it. Everyone on the task can use this brake. |
| Take over | Later | | |

When several people act at once, the engine puts every action into the task's thread in the order it arrives, with the name of the person.

- The first valid answer to a question or a gate wins. A later one is refused and recorded, and its sender is told who answered. A late answer to a question is also kept as a comment, so the agent still reads it.
- Comments reach the agent in the order of the thread.
- A comment never closes an approval gate.

**Roles** are per project: viewer, commenter, approver, owner.

| Role | Can do |
| --- | --- |
| Viewer | Read tasks and threads. |
| Commenter | Also start tasks, comment, answer questions and stop a run. |
| Approver | Also answer approval gates and raise a budget. |
| Owner | Also answer any question, redirect, cancel, move a task by hand and apply definitions. |

**Identity.** The engine has its own users. A user authenticates to the API with a personal token. A Slack user is linked to an engine user by verified email, and a GitHub user by an explicit link. A message from an unlinked person is recorded as external. It cannot answer or approve.

**People without access.** A person who lacks the role for an action is told so in a private note. From 0.2, when such a person mentions nigel in a task's thread, the owners are asked once and can let the person in with one click. The message that was held is then delivered.

### Control at the edges

- **Secrets.** Named secrets are stored encrypted in the control plane. An environment and an agent each have an allow-list, and a run gets the secrets on both lists as environment variables in the sandbox. Harness credentials are secrets too. A local runner may use the machine's own harness login instead; this is for development.
- **Budget.** Budgets are in **active time** and **tokens**.
  - An agent's `budget` limits one run. The `budget` in `project.yaml` limits the sum of all runs of one task. Time counts only while a run is active, not while a task waits.
  - The runner always enforces time. Tokens are enforced when the adapter reports usage. If a harness reports no usage, only the time limit applies, and `nigel validate` warns when a token budget is set for it.
  - There are no money amounts in the first version, because the engine keeps no price table. Usage events record tokens per model, so cost can be worked out later.
  - When a limit is hit, the engine interrupts the run and the task needs a decision. An approver raises the task's limit or cancels. After a raise, the engine queues a continuation.
- **Permissions.** When a harness asks "may I do this?", the engine answers from the agent's ordered `permissions` rules. A rule matches on the kind of tool call and a pattern, and decides allow, deny or ask. "Ask" becomes an approval request to a person; if nobody answers within the rule's timeout, the answer is deny. When the runner is lost while a request is open, the request closes as expired, and the person is told. The default is allow, because the sandbox is the boundary. A harness that never asks is controlled by the sandbox only.
- **Gates.** See [The process](#the-process).
- **Sandbox.** Isolation is the provider's job.

### Storage

- One Postgres database holds signals, tasks, threads, runs, leases, timers, definitions, connector instances, users and secrets. Other databases are not supported.
- Raw transcripts and uploaded files go to a blob store behind a small interface. A local directory is the first implementation.
- nigel must start locally with one command and no manual database setup. An embedded Postgres is acceptable if it passes the same tests.

### API and CLI

- **HTTP API:** webhook endpoints for connector instances; tasks (create, list, read, cancel, move); threads (history from a cursor, live stream); comments, answers and approvals; runs; definitions (validate, apply); connector instances; users, tokens and secrets.
- **Runner protocol:** claim, heartbeat, append events, deliver steering messages, finish.
- **CLI:** start the control plane, start a runner, start everything locally, set up a connector, validate and apply a definition, work with tasks (list, show, tail, comment, answer, approve, redirect, stop, cancel, move), and store skills.
- **Replies say what happened.** The reply to a comment says whether a running agent gets it or whether the next run reads it. The thread records when the agent got it.
- **Reading a thread.** A client reads from a position, in pages of a fixed maximum size, and follows the live stream from the last position it saw. It skips an event type that it does not know and still moves its position, so an older client works with a newer server.
- **Writes are safe to repeat (from 0.2).** Every write carries a command id. The engine stores the reply under that id in the same transaction as the change, and a repeated command gets the stored reply. A connector derives the id from the outside event, so a webhook or a click that arrives twice changes nothing.

## Implementation

This section records the choices for milestone 0.1. A choice changes here first and then in the code. Rules for writing code are in [AGENTS.md](AGENTS.md).

### Layout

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

### Libraries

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

### States and events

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
  | 'run.queued' | 'run.started' | 'run.lease_expired' | 'run.retried' | 'run.ended'
  | 'setup.output' | 'action.output' | 'agent.message' | 'tool.call' | 'usage'
  | 'permission.decided' | 'skill.skipped' | 'steering.delivered'
  | 'update.posted' | 'question.asked' | 'question.answered' | 'question.skipped' | 'answer.refused'
  | 'comment.added' | 'redirect.requested' | 'result.submitted' | 'result.rejected' | 'artifact.added' | 'follow_up.added'
  | 'gate.opened' | 'gate.decided' | 'gate.refused' | 'gate.expired'

// why a task needs a decision
type DecisionReason =
  | 'no_transition' | 'max_visits' | 'expression_error' | 'gate_expired' | 'budget_time' | 'needed_task_cancelled'
  | `run_failed:${string}`   // the run's own reason: no_result, setup_failed, setup_timeout, harness_silent, could_not_run, runner_lost, budget_time, timeout, …
```

An expression that fails to evaluate puts the task into `needs_decision`. It is never read as false.

### Default numbers

| What | Default |
| --- | --- |
| Lease of a run | 60 s |
| Heartbeat of a runner | 15 s |
| Attempts of a run before it fails | 2 |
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

### Commands in 0.1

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
nigel task approve <id> <gate> [--note <text>]
nigel task reject <id> <gate> [--note <text>]
nigel task signal <id> <gate> --payload <json>
nigel task move <id> <stage> [--comment <text>]
nigel task cancel <id>
```

## Testing

- The fake harness adapter and a fake sandbox allow end-to-end tests of the control plane without a model.
- Each plug-in interface has a conformance kit, and every shipped plug-in passes it.
- An adapter for a real harness is also tested with recorded sessions. The frames that the harness sent are replayed through the adapter, without a model.
- The acceptance path of each milestone runs as an automated test with the fakes, and by hand with real harnesses.

## Milestones

nigel is built with nigel. The first release is the smallest engine that can take work on its own repository from an idea to a merged pull request. Everything after it is built as nigel tasks.

| Milestone | Who it is for | What it adds |
| --- | --- | --- |
| **0.1 nigel builds nigel** | One person on one machine, at the command line | Definitions, tasks and threads, the enforced process, runs with leases, the local sandbox, Claude Code through ACP, the agent tools, questions in rounds, comments that reach an agent during a turn, redirect, approvals bound to the result they were given for, tasks that wait for other tasks, skills from the definition folder |
| **0.2 Teams** | A team in Slack and GitHub | The board interface with its conformance kit, the Slack and GitHub connectors, signals and triage, users and roles, several people who watch and steer one task together in its Slack thread (comment, answer, approve, stop, redirect), questions put to several people, typed replies that count as answers, a one-click request for access, buttons bound to one approval request, writes that are safe to repeat, deliveries deduplicated on their signed content, a link to the thread in the first message of a task, the skill registry |
| **0.3 Speed and isolation** | Anyone who runs nigel for a product | The Docker sandbox, snapshots of prepared environments, the warm pool, one provider with snapshots, credentials kept out of the sandbox, Codex, a measured decision on native adapters for Claude Code and Codex, runners on other machines, kept sandboxes and resumed sessions, token budgets, usage events that count only once, permission requests to people, stored secrets, a cleanup step after a task ends, a retry after an outage of the model provider, conformance kits, a nightly test of each harness against the real thing |
| **0.4 Measure** | Teams that tune their agents | Numbers from the thread (cycle time, rework, active time, tokens) per stage, per model and per version of a definition, scorers and judge steps, benchmarks that replay recorded tasks against a changed definition, tests of the text that agents read against real models, harness tests against a second model |
| **0.5 Console** | Everyone who watches the work | A web UI on nigel's own board: what waits on you, live view and replay, where each task is in its process, and why each transition happened |

The first version is complete with 0.3. Work is tracked in [GitHub issues](https://github.com/to11ai/nigel/issues), one milestone per release. The repository holds no plans: a plan belongs to its issue.

### 0.1: nigel builds nigel

The definition is the folder `.nigel/` of this repository. Everything runs on one machine and is driven from the command line. `nigel up` starts the control plane, a runner and a database with one command, and `nigel apply .nigel` applies the definition.

The stages below are files in `.nigel/`. The engine's code names none of them, and another product declares other stages.

**A feature** is an idea that is not specified yet. Its task starts with `nigel task create --start grill` and ends when its issues exist.

1. At `grill`, Claude Code asks questions in rounds, and the person answers with `nigel task answer`. The session stays open between rounds. The stage ends with a list of decisions.
2. At `spec`, the agent writes the spec and hands it in. The engine attaches it to the task as a document.
3. At `spec_review`, a second agent that cannot change files reviews the spec. It hands in findings, each with a severity. A critical or high finding sends the task back to `spec`. Otherwise the task waits until the person approves or rejects the spec.
4. At `issues`, the agent splits the approved spec into issues, one per pull request, and creates them. Each issue is then started as its own task. A task for an issue that depends on others is created with `--needs` and starts when they are finished. In 0.1 a person starts these tasks. From 0.2 a label on the issue starts its task.
5. A last action opens a pull request when the earlier stages changed the glossary.

**An issue** is the spec for one pull request. Its task starts at `triage`, the default.

1. At `triage`, the agent classifies the task, reproduces a bug, and says whether the change is security-relevant.
2. At `plan`, the agent hands in a plan: the steps with their files, the tests and the risks.
3. At `plan_review`, the reviewing agent checks the plan against the code. A critical or high finding sends the task back to `plan`. Otherwise the task waits until the person approves or rejects the plan.
4. At `implement`, the agent works on the branch `task/<task id>`, pushes it and hands in the commit. Every later stage works on exactly this commit. When nothing has to change, or the agent cannot go on, it says so, and the task needs a decision.
5. The `check` action runs the project's checks in a fresh workspace and without a model. On failure the task returns to `implement`, and the agent gets the end of the failed output.
6. At `review`, the reviewing agent reviews the change. A `security` review follows when triage marked the change as security-relevant. A critical or high finding sends the task back to `implement`.
7. At `conformance`, the reviewing agent compares the commit with the approved plan, step by step. A deviation that it cannot justify waits for the person.
8. The `pull_request` action opens the pull request, and the engine attaches it as an artifact. The task then waits for the merge. In 0.1 the person reports the merge with `nigel task signal`. From 0.2 the GitHub connector does this.
9. At `outcome`, the agent compares what the task asked for with what was merged.

While an agent works, `nigel task comment` reaches it during the turn, and `nigel task redirect` interrupts it and gives it a new instruction in the same session.

A task returns to `implement` at most three times. After that, and whenever no transition matches, the task needs a decision from the person. `nigel task tail <id> --from-start` replays the whole history, including each transition and the values it used.

The stages `grill`, `spec` and `plan` use three skills from [mattpocock/skills](https://github.com/mattpocock/skills), unchanged: `grilling`, `to-spec` and `domain-modeling`. The last one keeps the project's glossary up to date. Each review stage has a rules file that says what to check, what blocks, what only warns and what must not be flagged.

The following checks must also pass:

- **Findings.** A spec or a plan with a critical or high finding never reaches the person.
- **One commit.** The check, the reviews and the pull request use the commit that the agent handed in. A commit that was not pushed fails the run.
- **Fence.** The agents use a GitHub account of their own. The repository lets a change reach `main` only through a pull request with one approval, and an account cannot approve its own pull request. A merge is therefore always the act of a person, also when an agent ignores its instructions.
- **Crash.** Kill `nigel up` during a run and start it again. The lease expires, the run is queued again, and the task either finishes or needs a decision. It never hangs.
- **Late answer.** Answer a question after the warm period. The work continues in a fresh session, which gets the questions and answers from the thread.
- **Budget.** A run that passes its time limit is stopped, and the task needs a decision.
- **No tokens.** The action stages start no harness.

0.1 leaves these out on purpose: connectors and signals, users and roles (one local user holds every role), the stop level, typed replies that count as answers, the Docker sandbox, a second harness, token budgets, kept sandboxes and the skill registry.

### The first version: acceptance test

This is the acceptance test for the first version. It uses the example definition from [Definition files](#definition-files).

1. A person labels a GitHub issue `agent`. A task starts at `plan`. The configured Slack channel gets a new thread.
2. A runner with Docker claims the run and starts Claude Code. The agent reads the issue and asks a question.
3. The question appears in the Slack thread. A teammate replies. The agent gets the answer with the teammate's name and continues.
4. The agent hands in `{ plan, risky: true }`. Slack shows Approve and Reject buttons. A click by someone who is not an approver is refused and recorded. An approver approves.
5. The task moves to `implement`. The agent pushes the branch `task/<task id>`, opens a pull request and hands in `{ pr_url }`. The engine attaches the pull request as an artifact and adds its key to the task.
6. The `check` action runs the tests on the pushed branch, in a fresh sandbox and without a model. On failure the task returns to `implement`, at most three times. On success the task waits for the pull request to be closed.
7. A person merges the pull request. The GitHub event answers the gate and the task finishes. Slack and the issue get the pull request link.
8. `nigel task tail <id> --from-start` replays the whole history, including each transition and the values it used.

The following checks must also pass:

- **Swap.** Change the harness to Codex in the agent file and the sandbox to local in the environment file. The same path passes with no other change.
- **Crash.** Kill the runner during a run. The lease expires, the run is claimed again, and the task either finishes or needs a decision. It never hangs.
- **Duplicate.** Deliver the same webhook twice. One task exists. A new comment on the same issue lands in the same task.
- **Own events.** Add a signal file that matches opened pull requests. The pull request that the agent opens does not start a task.
- **Late answer.** Answer the question after the warm period. The work continues in the kept sandbox when its runner is alive, and in a fresh sandbox when it is not.
- **Closed without merge.** Close the pull request without merging. The task needs a decision.
- **Budget.** A run that passes its time limit is stopped, and the task needs a decision.

## Not decided yet

The choices for milestone 0.1 are in [Implementation](#implementation). These points are still open:

- The transport of the runner protocol (WebSocket or long-polling) and its exact messages.
- The normalised payload of each connector event, and the Slack and GitHub client libraries.
- Whether nigel serves Vercel Board's protocol on top of its own threads. A short test comes before the connectors of 0.2 are built: one task mirrored end to end, an approval tied to a nigel user, and sync with Slack without Vercel services. If it holds, that sync can take the place of connectors that nigel would write itself.
- Exact plug-in signatures. They are final when the conformance kits ship.
- Default numbers for kept sandboxes: the retention period and the first-claim time for a continuation.
- Whether the warm period depends on the adapter: short when the harness can resume a session by itself, long when it cannot.
- How secrets are encrypted at rest.
- The build and packaging for a published release.

## Later

These are planned after the milestones above, in no fixed order.

- Taking over a sandbox by hand.
- Cost in money, and proposals that turn repeated agent work into action steps.
- Stages that run in parallel, rules written as code, and judge steps (see [The process](#the-process)).
- Tasks that start other tasks and wait for them: a limit on how many, a rule for what one failed task means for the rest, and a gate that closes when they are finished.
- Time: a gate that waits until a set time, tasks that start on a schedule, and a mode for tasks that run with nobody there, in which an agent records its open questions in its result instead of asking.
- A check with a third outcome, "could not tell", that runs again under a limit of its own.
- In nigel's own definition: artifacts that name what they were made from, and an action stage that checks coverage, for example that every requirement has an issue.
- More plug-ins: cloud sandboxes, more connectors (Linear, schedules, generic webhooks), a GitHub App, and skill sources outside the deployment.
- Agents that nigel did not start claiming tasks.
- Several control-plane processes, and several organisations in one deployment.

## Prior art

nigel's design borrows ideas from several projects:

- [Vercel's board](https://github.com/vercel/board): claims that expire, waits with a timeout, conformance kits for plug-ins, and a board as a surface of its own with an open protocol.
- [Warp Factories](https://docs.warp.dev/factories/): a product defined as a tree of files.
- [swamp](https://github.com/swamp-club/swamp): typed step results, conditions as expressions, and gates that the engine enforces.
- [OpenHands](https://github.com/OpenHands/OpenHands) and the [Agent Client Protocol](https://agentclientprotocol.com): driving different harnesses through one protocol.
- The ["grill me" skill](https://www.aihero.dev/skills-grill-me) by Matt Pocock: an agent that questions people in rounds until no question is left.
- [OpenComputer](https://github.com/diggerhq/opencomputer): credentials that stay outside the sandbox, warm spares, a message that joins a running turn, and a brake for everyone on the task.
- [beads](https://github.com/gastownhall/beads) and Gas City, which is built on it: tasks that say what blocks them, a cheap way for an agent to record work it found, a check that can say it could not run, and a limit on how long a claimed run may stay silent.
- [T3 Code](https://github.com/pingdotgg/t3code): adapter tests that replay recorded sessions, stored replies for repeated commands, and capability records that say only what works.

No code from these projects is used.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
