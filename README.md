# nigel

nigel is an open-source orchestration engine for AI agents. It turns signals from outside systems into tasks, moves each task through a process that it enforces, and hands each step to an agent harness such as Claude Code or Codex in a sandbox. People can watch the work and steer it from Slack.

> **Status: design stage.** Nothing described here is built yet. The design for the first version is in [docs/design](docs/design/), and the plan is in [docs/roadmap.md](docs/roadmap.md).

## Why

nigel is meant to run agent work for many kinds of product, for example a software factory. Engines that exist today tend to be tied to one product, tied to one vendor's hosted control plane, or slow to pick up new harnesses and models. Two needs follow from that:

1. Work must be able to enter from anywhere: Slack, Linear, a spec, a failing test, an incoming call.
2. Every part must be swappable: harness, model, sandbox.

## How it works, in short

1. A **connector** receives something from outside, for example a labelled issue, and turns it into a **signal**.
2. **Triage** decides whether the signal starts a **task** or belongs to a task that exists.
3. The task moves through a **process** that the project declares in files: stages, typed results, conditions and gates.
4. Each stage is a **run**. A **runner** claims it, starts a **sandbox** and drives a **harness** in it. A stage can also be a plain command, which costs no tokens.
5. Everything that happens is an event in the task's **thread**. People read it on a **board**, answer questions, approve and steer.
6. The engine checks the result of each stage and decides what comes next. Order, approvals and budgets do not depend on an agent behaving well.

[Overview](docs/design/overview.md) has the goals, the ground rules, the terms and the full picture.

## Milestones

| Milestone | Who it is for |
| --- | --- |
| **0.1 nigel builds nigel** | One person on one machine, at the command line |
| **0.2 Teams** | A team in Slack and GitHub |
| **0.3 Speed and isolation** | Anyone who runs nigel for a product |
| **0.4 Measure** | Teams that tune their agents |
| **0.5 Console** | Everyone who watches the work |

The first version is complete with 0.3. [The roadmap](docs/roadmap.md) says what each milestone adds. Work is tracked in [GitHub issues](https://github.com/to11ai/nigel/issues), one milestone per release.

## Documents

| Document | What it holds |
| --- | --- |
| [Overview](docs/design/overview.md) | Why, goals, ground rules, terms, the flow |
| [Definitions and skills](docs/design/definitions.md) | The files that describe a project, and how an agent gets its instructions |
| [Tasks and the process](docs/design/tasks-and-process.md) | Signals, tasks and threads, stages and gates, the tools of an agent |
| [Runs and sandboxes](docs/design/runs-and-sandboxes.md) | Runs and leases, sandboxes, access, budgets and permissions, storage |
| [People and boards](docs/design/people-and-boards.md) | Boards, steering, roles |
| [Plug-ins](docs/design/plug-ins.md) | How plug-ins are described, and the interface of each kind |
| [Implementation](docs/design/implementation.md) | Layout, libraries, states and events, default numbers, commands |
| [Roadmap](docs/roadmap.md) | Milestones, 0.1 in detail, what is not decided, what comes later |

Rules for working on nigel, for people and for agents, are in [AGENTS.md](AGENTS.md).

## Influences

nigel is highly influenced by [Vercel's board](https://github.com/vercel/board), [Warp Factories](https://docs.warp.dev/factories/), [swamp](https://github.com/swamp-club/swamp), [OpenHands](https://github.com/OpenHands/OpenHands), the [Agent Client Protocol](https://agentclientprotocol.com), [OpenComputer](https://github.com/diggerhq/opencomputer), [beads](https://github.com/gastownhall/beads), [Gas City](https://github.com/gastownhall/gascity), [T3 Code](https://github.com/pingdotgg/t3code) and the ["grill me" skill](https://www.aihero.dev/skills-grill-me) by Matt Pocock. No code from these projects is used.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
