# Overview

What the first version must do, the ground rules, why nigel is a control plane, the terms, the flow and how the engine coordinates the work.

The [README](../../README.md) says what nigel is, why it exists, what it must be best at, what it must also do well and what it must never become. Those parts are written down there only.

## Goals

### Goals for the first version

- A control plane that turns outside signals into tasks, moves tasks through a declared process, and starts agents for them.
- A process that the engine enforces. Where the sandbox isolates, order, approvals and budgets do not depend on an agent behaving well (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).
- Swappable harnesses, sandboxes and connectors, each behind a plug-in interface with two real implementations.
- One durable, ordered history per task. People can watch it live, replay it, and steer the work through Slack.
- No duplicate work: one signal starts at most one task in a project, and a crashed run never holds work forever.
- Steps that need no model cost no tokens.
- One path that works end to end (see [Milestones](../roadmap.md#milestones)).

### Not in the first version

- A web UI that does more than show one thread. The first version has an API, a CLI, Slack and a read-only web page for one thread.
- Taking over a sandbox by hand.
- Scorers, benchmarks and self-improvement.
- Plug-ins for other automation tools. A step without a model runs a command in the first version, or from 0.3 calls one tool of a connector.
- Sandbox providers beyond local and Docker. The warm pool and one provider with snapshots come with 0.4. Hosted services (E2B, Daytona, Vercel Sandbox, Unikraft Cloud) and Kubernetes follow, and so does a hosted agent service such as Claude Managed Agents (see [Where a run executes](runs-and-sandboxes.md#where-a-run-executes)).
- What 0.4 adds for speed and scale: kept sandboxes, worktrees, stages that share a session, stages that run at the same time, processes inside a process, packs, and plug-ins from packages (see [Milestones](../roadmap.md#milestones)).
- Connectors for outside systems other than GitHub and Slack. Generic webhooks come next.
- A second implementation of the Access part of a connector. GitHub is the only one, so the signature of that part stays open until a second code host has been sketched against its duties.
- Tool servers that take only the sign-in of a person. A connector can keep and renew a grant for a tool server (see [Plug-in interfaces](plug-ins.md#plug-in-interfaces)).
- Rules written as code by product builders. The internal rule interface exists, but only built-in rules use it.
- Agents that the engine did not start claiming tasks ("bring your own agent").
- Several organisations in one deployment. One deployment serves one organisation with many projects.
- More than one control-plane process at a time.
- Syncing a definition from a git repository. A definition is applied with the CLI.
- Real-time voice.

## Ground rules

- **Language:** TypeScript, written with Effect ([why](../adr/0001-effect-as-the-programming-model.md)). It runs on Node.js, at the version that [Layout](implementation.md#layout) names.
- **The engine never runs its own agent loop.** It starts a harness in a sandbox with a goal, tools and a budget, and records what happens.
- **Every signal passes triage before it becomes a task.**
- **Control lives at the edges:** sandbox, tool access, spend and human approval.
- **Storage is Postgres.** There is no message broker.
- **One transaction.** A change to a task, its events and every intention that follows from it commit in one transaction. An intention is what the engine means to do next, such as a run to queue, a gate to open or a message to send.
- **Background work is claimed.** Every background action is a row that a worker claims. The worker checks under the lock of the task that the action is still wanted, and the action can run twice without harm.
- **Outside Postgres, at least once.** Everything outside Postgres happens at least once and carries an idempotency key.
- **Nothing waits under the lock of a task.** While the lock of a task is held, the engine reads and writes the database and computes. No other input or output happens: no call to an outside system, no file, no plug-in that can wait.
- **Ideas are borrowed from other projects; code is not.**

**Why the four rules on transactions and locks.** They decide how every later feature is written. A crash between two steps then loses nothing and repeats nothing that does harm, and one call that hangs cannot stop every task.

## Why a control plane

Three designs were considered for what sits at the center.

| Option | What it is | Trade-off |
| --- | --- | --- |
| Scripts at the center | Each product is a set of workflow scripts that the engine keeps alive | Most predictable. Least dynamic. The process is code of its author: it runs inside the engine, it cannot be checked as a whole before a task runs, and a task in flight needs the version of the code that it started with. |
| A shared board at the center | Everything is a message or task on a shared log; agents pull work | Most dynamic, smallest core. Nothing enforces a process. |
| **A control plane at the center** | A durable task log, rules that react to events, and runners that start agents | Enforced where rules exist, dynamic elsewhere. Most design up front. |

nigel uses the control plane. It matches the three needs from [Why](../../README.md#why). It also contains a board: every task has a shared thread that agents and people read and write (see [Boards](people-and-boards.md#boards)).

**What a declared process gives.** A definition is data. `nigel validate` checks the whole process before a task runs, a task keeps its snapshot where a script needs versioned code, and no code of an author runs in the control plane. The cost: what an expression cannot say needs an action stage.

**Why not a library for durable execution.** Such a library replays the code of a workflow, so that code must give the same steps each time, and a change to it needs a patch or a version for every workflow in flight. A gate of nigel can wait for days or weeks, so tasks are in flight across most releases. nigel keeps the state in tables and the reasons in events instead (see [Ground rules](#ground-rules)).

A fourth design, a lead agent that delegates to sub-agents, was dropped early. Harnesses already do this inside themselves.

## Terms

| Term | Meaning |
| --- | --- |
| Project | One product built on nigel. It has one active definition, an id that never changes and a name that can change. |
| Factory | The plain word for a project: work comes in, moves through stages and leaves as a finished result. The README uses it. The design documents say project. |
| Definition | A folder of YAML and Markdown files that describes a project. |
| Connector | A plug-in for an outside system. It can receive signals and act as a board. It is set up once per deployment as a named instance. |
| Board | A place where people see tasks, read along, answer, approve and steer. nigel has its own; Slack and others are plug-ins. |
| Signal | Something that happened outside: an issue was labelled, a message was posted. |
| Triage | The intake step that decides what a signal means. |
| Task | One unit of work. It keeps its identity from intake to the end, and its id is unique everywhere. |
| Thread | The ordered history of one task. It is made of events. |
| Event | One thing that happened to a task. It is recorded in the thread with who caused it, as a process event or a stream event (see [The event contract](tasks-and-process.md#the-event-contract)). |
| Stage | One step of the process. It is an agent step or an action step, and from 0.3 it can be one call of a connector tool. |
| Agent | A configured agent: harness, model, instructions, tools, secrets, budget. |
| Action | A step that runs a command and needs no model. |
| Gate | A point where a stage waits for a person or for an outside event. |
| Entry | One time that a task enters a stage. Expressions read the count as `task.visits.<stage>`. The count is 1 after the first entry. |
| Run | One execution of a stage for a task. |
| Attempt | One claim of a run by a runner. A run that loses its runner gets a new attempt. |
| Lease | The time for which an attempt holds its run. The runner renews it with a heartbeat. |
| Placement | Where the harness of a run executes: inside the sandbox of the work, or split from it. |
| Continuation | A run that carries on from an earlier run of the same stage, or of a stage that shares its session. |
| Runner | A process that claims runs and executes them. |
| Operator | The person who runs a deployment. The role stands above the projects (see [People: watching and steering](people-and-boards.md#people-watching-and-steering)). |
| Head | The task, the cursor and the hash of the newest process event of a thread. A person keeps it to see later that nothing is missing at the end. |
| Environment | Where a run executes: sandbox provider, image, setup and start commands. |
| Harness | The agent runtime, for example Claude Code or Codex. |
| Sandbox | The isolated place where a run's commands execute. |
| Relay | The process that forwards the model requests of a harness and holds the model credential. |
| Proxy | The process on a runner that all outbound traffic of a sandbox passes. It refuses hosts that are not allowed, and it adds credentials outside the sandbox. |
| Artifact | A result attached to a task: a link, a file, a document. |
| Skill | A folder of instructions that an agent loads for one kind of work. |
| Pack | A folder of processes, agents and skills that several projects share. |

## The flow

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

There are three kinds of process:

- **The control plane** receives signals, holds all state, runs the process engine and serves the API.
- **Runners** connect outbound to the control plane. No inbound port is needed on a runner's machine.
- **The relay** (from 0.2) forwards model requests and holds the credentials of model providers. Runners connect outbound to it, as to the control plane.

## The engine coordinates the work

nigel is an orchestrator. One coordinator decides what happens next, and the agents are workers.

- **The engine is the only coordinator.** It decides which stage a task enters, when a run is queued and when a task waits for a person. It decides from the declared process and from the typed result of each stage (see [The process](tasks-and-process.md#the-process)).
- **The coordinator is not a model.** The engine never calls one. Coordination is therefore predictable, and it costs no tokens. A judge step, which is planned for 0.5, lets one transition read one answer of a model. A plug-in makes that call as a claimed row, outside the lock of the task, and the engine reads a typed value (see [The process](tasks-and-process.md#the-process)).
- **An agent is a worker.** It does one stage and hands in a result. It never starts another agent. It can create another task within a limit, and the engine runs that task through the process like any other (see [What an agent can do](tasks-and-process.md#what-an-agent-can-do)).
- **Agents do not talk to each other.** What one agent needs from another comes from the results of earlier stages and from the thread.

**Why.** Order, approvals and budgets must not depend on an agent behaving well. A harness can still delegate to sub-agents inside one stage. That happens inside the harness, and the engine sees one run.

**Events are how the engine works inside.** Something that happens outside becomes a signal, every step of a task is recorded as an event in its thread, and the engine reacts to the thread in order (see [Tasks and the thread](tasks-and-process.md#tasks-and-the-thread)). The parts do not react to each other, so this is not what "event-driven" usually means.

- Runners claim queued runs with a lease (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). No run is assigned to a runner.
- Time comes from the engine. It notices that a lease or a gate has run out, and it records that as an event.
