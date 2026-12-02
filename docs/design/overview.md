# Overview

Why nigel exists, what it must do, and the terms it uses.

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
- One path that works end to end (see [Milestones](../roadmap.md#milestones)).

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
- Budgets in money. The engine keeps no price table. Budgets are in active time and tokens (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).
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

nigel uses the control plane. It matches both needs from [Why](#why). It also contains a board: every task has a shared thread that agents and people read and write (see [Boards](people-and-boards.md#boards)).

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

There are two kinds of process:

- **The control plane** receives signals, holds all state, runs the process engine and serves the API.
- **Runners** connect outbound to the control plane. No inbound port is needed on a runner's machine.
