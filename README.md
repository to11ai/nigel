# nigel

nigel is an open-source orchestration engine for AI agents. It turns signals from outside systems into tasks, moves each task through a process that it enforces, and hands each step to an agent harness such as Claude Code or Codex in a sandbox. People can watch the work and steer it from Slack.

> **Status: building 0.1-alpha.** The engine is under development. The first milestone tests one real issue on a trusted machine. The [roadmap](docs/roadmap.md) says what each release must prove. The [design](docs/design/) describes how the parts work together.

## What you can build with it

A project on nigel is a factory. Work comes in, moves through stages and leaves as a finished result. An agent does a stage, or a plain command does, and a person or an agent approves where the process says so.

- **A software factory** takes an issue to a merged pull request. In 0.1-alpha a person merges and nigel verifies the outcome. Milestone 0.1 also takes an idea through an approved spec to published tickets.
- **[A video converter](docs/video-converter.md)** runs a command without an agent. A person supplies a recording, FFmpeg converts it, and the person downloads the result. The same runner can run a whole process of commands without a model login.
- **[A content factory](docs/content-factory.md)** takes a brief to a finished video. An agent can write the script. Actions generate clips and a voiceover, then assemble the cut. A reviewer checks it against the brief, and a person approves and downloads it. The local example for 0.1 uses a scripted pair of scenes and tones in place of speech. It needs no model or vendor login. Vendor examples and large-file support follow in 0.2. The project chooses the media tools. The same process can take an outline to a post, review it against a style guide and publish it after approval.

The core of nigel does not know what a repository, a video or a post is. The project defines the stages, commands and any agents and their instructions in files. The same engine can therefore run all three processes and other work that people, commands and agents share.

## Why

nigel is meant to run agent work for many kinds of product, for example a software factory. Most engines that exist today do one of two things, and often both. They let a model decide what happens next, so the order of the work depends on the model. Or they run the agent as the user who started them, with that user's credentials, so the agent can do whatever that user can do. A team that has a process to defend cannot hand its work to either as it is.

nigel is built for such a team. The engine enforces the process that the team declares, and an agent reaches only what its run was given. Such a team also has its own kind of work, its own tools and its own places where work begins. Three needs follow from that:

1. Work must be able to enter from anywhere: Slack, Linear, a spec, a failing test, an incoming call.
2. The engine must fit any kind of work. A project declares its own process, agents and instructions in files, and the engine has no process of its own.
3. Every part must be swappable: harness, model, sandbox, connector and board.

## What nigel must be best at

- **Deterministic by default.** When a rule can decide from recorded facts, nigel spends no model tokens on that decision. Reserve models for work that needs interpretation, judgement or generation. In the [example process](#a-process-as-an-example), a command runs the tests, the engine decides whether to retry and an agent works out how to fix a failure.
- **Proof.** The engine enforces the order of the work. Every step from one stage to the next is recorded with what it read, so anyone can check why a task is where it is.
- **Approvals that hold.** Rules that people would check by hand are gates. A named person in a role approves exact content, and the record says who approved and what. From 0.2 a gate can name an agent in the place of a role, and the record is the same.
- **Containment.** An agent reaches no long-lived credential and no network that was not allowed (see [What an agent can reach](docs/design/runs-and-sandboxes.md#what-an-agent-can-reach)).
- **Watching and steering.** Several people, each within a role, see the work live where they already talk, and they can steer it in the middle of a turn.
- **Openness.** Self-hosted, Postgres only, and no fee per agent or per run. Users and roles are part of the open core.

## What nigel must also do well

Other engines do these well today. nigel must do them well too, and it does not have to lead in them.

- **Choice.** Any harness, any model that the harness can use, any kind of sandbox and any connector. Each kind of plug-in is behind an interface with a conformance kit.
- **Speed.** A run starts from a kept sandbox, a warm spare or a snapshot whenever it can.
- **Measurement.** Cycle time, rework, active time and tokens come from the thread, exact and without extra instrumentation, and recorded tasks can be replayed against a changed definition.
- **Context.** What an agent was told is typed and recorded.

A run can execute in a folder or a git worktree on your machine, in a container, in a microVM, in a hosted sandbox, or with a hosted agent service such as Claude Managed Agents (see [Where a run executes](docs/design/runs-and-sandboxes.md#where-a-run-executes)). The first version covers the folder and the container. The worktree and either a microVM or a hosted sandbox come with 0.4. The other kinds, the hosted agent service among them, come later.

## What nigel must never become

The project has failed, even if it works, when any of these is true.

- The engine contains its own agent loop or calls a model to do agent work.
- The core knows about repositories, pull requests or code. Those belong in connectors, definitions and artifacts.
- Running nigel needs an account with a vendor, to11 included.
- A person cannot find out why something happened from the task history alone.

The goals of the first version, and what it leaves out, are in [Overview](docs/design/overview.md#goals).

## How it works, in short

The engine is the coordinator. It decides what happens next, and each agent is a worker that does one stage.

1. A **connector** receives something from outside, for example a labelled issue, and turns it into a **signal**.
2. **Triage** decides whether the signal starts a **task** or belongs to a task that exists.
3. The task moves through a **process** that the project declares in files: stages, typed results, conditions and gates.
4. Each stage is a **run**. A **runner** claims it, starts a **sandbox** and drives a **harness** that works in it. A stage can also be a plain command, which costs no tokens.
5. Everything that happens is an event in the task's **thread**. People and agents read it. On a **board**, people answer questions, approve and steer.
6. The engine checks the result of each stage and decides what comes next. Order, approvals and budgets do not depend on an agent behaving well.

[Overview](docs/design/overview.md) defines each term, shows the full flow and says how [the engine coordinates the work](docs/design/overview.md#the-engine-coordinates-the-work).

## A process, as an example

A project declares its process in files. The process is a graph: each stage names the stages that it needs, and a loop repeats the stages that it holds until all of them pass. This example takes a labelled issue to a merged pull request.

| Stage | Done by | What the engine does |
| --- | --- | --- |
| `planning` | A loop around `plan` and `plan_approval` | Repeats the two stages until a plan is approved, three rounds at most. |
| `plan` | An agent | Reads the typed result of the stage, the plan. |
| `plan_approval` | A person | Every plan waits for an approver. A rejected plan starts the next round, and the agent plans again. |
| `build` | A loop around `implement` and `check` | Starts only when `planning` has passed. Repeats the two stages until the tests pass, three rounds at most. |
| `implement` | An agent | The agent pushes a branch and opens a pull request. |
| `check` | A command, without a model | Runs the tests. When they fail, the next round starts at `implement`. |
| `merged` | A person or the GitHub connector | Starts only when `build` has passed. Ends the task when the pull request was merged. |

When a stage does not pass and no loop can repeat it, for example after the third failed round of `build` or when the pull request was closed without a merge, the task waits for a decision from a person.

The files of this example are in [Definitions and skills](docs/design/definitions.md#definition-files).

## Milestones

| Milestone | Who it is for, or what it proves |
| --- | --- |
| **0.1-alpha** | Maintainers take one real issue through a human merge on a trusted machine |
| **0.1 nigel builds nigel** | One person installs and runs the software and content factories locally at the command line |
| **0.2 The boundary** | An agent that misbehaves cannot approve where a person was asked, cannot reach a long-lived credential and cannot send data where it likes |
| **0.3 Teams** | A team in Slack and GitHub |
| **0.4 Speed and scale** | Runs start fast, and more than one of everything works |
| **0.5 Measure** | Teams that tune their agents |
| **0.6 Console** | Everyone who watches the work |
| [**0.7 Multiplayer**](docs/roadmap.md#07-multiplayer) | People who operate several factories together, with different rights in each |
| [**0.8 Factory assistant**](docs/roadmap.md#08-factory-assistant) | People who want to ask about work and steer it through conversation |
| [**0.9 Autonomous management**](docs/roadmap.md#09-autonomous-management) | Teams that delegate ongoing responsibilities within explicit limits |

The first version is complete with 0.3. [The roadmap](docs/roadmap.md) says what each milestone adds. Work is tracked in [GitHub issues](https://github.com/to11ai/nigel/issues), one milestone per release.

## Documents

| Document | What it holds |
| --- | --- |
| [Overview](docs/design/overview.md) | What the first version does and leaves out, ground rules, why a control plane, terms, the flow, how the engine coordinates the work |
| [Definitions and skills](docs/design/definitions.md) | The files that describe a project, tests of a definition, how an agent gets its instructions, and packs that projects share |
| [Tasks and the process](docs/design/tasks-and-process.md) | Signals and schedules, tasks and threads, identifiers, what an event holds, trust levels, what the thread proves, the process as a graph of stages, loops and gates, checks inside a stage, parallel stages and sub-processes, stages that share a session, the tools of an agent |
| [Runs and sandboxes](docs/design/runs-and-sandboxes.md) | Runs and leases, sandboxes, access, budgets and permissions, storage |
| [People and boards](docs/design/people-and-boards.md) | Boards, steering, roles, identity, the operator of a deployment |
| [HTTP API and client](docs/design/http-api.md) | Routes, task inspection, live updates, decisions, downloads and recovery after a lost reply |
| [Plug-ins](docs/design/plug-ins.md) | How plug-ins are described, and the interface of each kind |
| [Implementation](docs/design/implementation.md) | Layout, libraries, the local database and the data folder, the form of the ids, states and events, how an event is hashed, default numbers, commands, upgrades, testing |
| [Roadmap](docs/roadmap.md) | Milestones, 0.1 in detail, what is not decided, what comes later |

Rules for working on nigel, for people and for agents, are in [AGENTS.md](AGENTS.md). How to report a vulnerability is in [SECURITY.md](SECURITY.md).

## Influences

nigel is highly influenced by [Vercel's board](https://github.com/vercel/board), [Warp Factories](https://docs.warp.dev/factories/), [swamp](https://github.com/swamp-club/swamp), [OpenHands](https://github.com/OpenHands/OpenHands), the [Agent Client Protocol](https://agentclientprotocol.com), [OpenComputer](https://github.com/diggerhq/opencomputer), [beads](https://github.com/gastownhall/beads), [Gas City](https://github.com/gastownhall/gascity), [T3 Code](https://github.com/pingdotgg/t3code), [CompanyOS](https://github.com/kortix-ai/CompanyOS) and [TAKT](https://github.com/nrslib/takt). No code from these projects is used.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
