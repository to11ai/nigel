# Overview

Start with [Architecture](../internals/architecture.md) for the local engine and the constraints on changes. The first-version scope and planned flow follow here.

The [README](../../README.md) says what nigel is, why it exists, what it must be best at, what it must also do well and what it must never become. Those parts are written down there only.

## Goals

The [first version](../roadmap.md#milestones) runs through 0.3. These are goals, not a list of shipped features.

### Goals for the first version

- A control plane that turns outside signals into tasks, moves tasks through a declared process, and starts agents for them.
- A process that the engine enforces. Where the sandbox isolates, order, approvals and budgets do not depend on an agent behaving well (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)).
- Swappable harnesses, sandboxes and connectors, each behind a plug-in interface with two real implementations.
- One durable, ordered history per task. People can watch it live, replay it, and steer the work through Slack.
- No duplicate work: one signal starts at most one task in a project. After a crash the engine either continues safely or tells a person what needs a decision (see [When a replacement is safe](../internals/run-lifecycle.md#when-a-replacement-is-safe)).
- Steps that need no model cost no tokens.
- One path that works end to end (see [Milestones](../roadmap.md#milestones)).

### Not in the first version

- A web UI that does more than show one thread. The first version has an API, a CLI, Slack and a read-only web page for one thread.
- Taking over a sandbox by hand.
- Scorers, benchmarks and self-improvement.
- Plug-ins for other automation tools. A step without a model runs a command in the first version, or from 0.3 calls one tool of a connector.
- Sandbox providers beyond local and Docker. The warm pool and one provider with snapshots come with 0.4. Hosted services (E2B, Daytona, Vercel Sandbox, Unikraft Cloud) and Kubernetes follow, and so does a hosted agent service such as Claude Managed Agents (see [Where a run executes](runs-and-sandboxes.md#where-a-run-executes)).
- What 0.4 adds for speed and scale: kept sandboxes, worktrees, stages that share a session, stages that run at the same time, processes inside a process, and packs (see [Milestones](../roadmap.md#milestones)).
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

See [Architecture](../internals/architecture.md) for coordination, [Effect](../internals/effect.md) for implementation conventions and [task transactions](../internals/transactions.md) for storage, background work and locks. The following requirements extend beyond the local runner:

- **Split placement is the default for qualified harnesses on isolating providers (from 0.2).** The harness runs in its own sandbox without a workspace. The runner checks each file or command request against the run's permissions and carries out allowed calls in the work sandbox. In other configurations the harness runs inside the work sandbox by default. The agent file can override the default with a [supported placement](runs-and-sandboxes.md#what-an-agent-can-reach).
- **Every signal passes triage before it becomes a task (0.3).** Outside events become signals, not direct instructions from one component to another.
- **Control lives at the edges:** sandbox, tool access, spend and human approval.

## Why a control plane

See [Why a control plane](../internals/architecture.md#why-a-control-plane) for the choice over scripts, workflow replay, a shared board or a lead agent.

## Terms

The words of nigel and what each one means are in [GLOSSARY.md](../../GLOSSARY.md).

## The flow

This example shows the planned 0.3 flow through a connector. Split placement and separate runner and relay processes are 0.2 requirements, not local isolation today.

```
outside system
   │ webhook
   ▼
connector ──► signal ──► triage ──► task ──► stage ──► run (queued)
                            │                              │ claimed with a lease
                            └─ follow-up on an             ▼
                               existing task           runner ◄──► harness sandbox (agent loop)
                                                           ├─────► work sandbox (files and commands)
   thread (ordered events) ◄───────────────────────────────┘
        │
        ├─► process engine: judges whether a stage passed, enters the next stages
        ├─► connectors: milestones, questions and approval requests go out
        └─► API and CLI: live stream and replay
```

There are three kinds of process:

- **The control plane** receives signals, holds all state, runs the process engine and serves the API.
- **Runners** connect outbound to the control plane. No inbound port is needed on a runner's machine.
- **The relay** (from 0.2) forwards model requests and holds the credentials of model providers. Runners connect outbound to it, as to the control plane.

## The engine coordinates the work

Read [how the engine coordinates the work](../internals/architecture.md#the-engine-coordinates-the-work) for the local flow. Later milestones add these constraints:

- A judge step planned for 0.5 lets one condition read one answer of a model. A plug-in makes that call as a claimed row, outside the lock of the task, and the engine reads a typed value (see [The process](tasks-and-process.md#the-process)).
- Order, approvals and budgets must not depend on an agent behaving well. From 0.1-alpha through 0.1 each agent stage runs only the root agent. From 0.2 a [qualified harness](plug-ins.md#plug-in-interfaces) may delegate within one stage when the agent's policy allows it. The engine still sees one run.
