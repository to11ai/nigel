# nigel

**nigel is an open-source orchestration engine for agentic business processes.** It coordinates people, AI agents and existing systems, enforces the rules you define, and records every decision along the way.

How do you make sure the video you deliver is the exact cut a reviewer approved? You can tell nigel to give the delivery step only the file version the reviewer approved. If the reviewer rejects a cut, the next cut needs fresh approval. The whole process can run through commands and human decisions, without an agent or a model login.

> **Status: building 0.1-alpha.** Today you can define and test a process, create a task, inspect its history and approve or reject work on one trusted machine. The local runner executes commands and agents as your operating system user, with access to your files and credentials. Use only projects and inputs you trust.

As a developer, you can self-host nigel under [Apache-2.0](LICENSE) and build your own applications with its [HTTP API](docs/design/http-api.md). You need no to11 account or service.

to11 is a **planned commercial, closed-source AI agent platform** built on nigel. The plan is to offer it as SaaS for business teams, including people without technical expertise.

## What you can build with it

A project on nigel is a factory. Work comes in, moves through stages and leaves as a finished result. You decide which stages need an agent, which can run a command and where the work must wait for a person.

- **[A video converter](docs/video-converter.md)** runs one stage locally. You supply a recording, FFmpeg converts it and you download the MP4. No agent or external service takes part.
- **[A content factory](docs/content-factory.md)** takes a one-word brief, `sunrise` or `sunset`, to a finished video. Local commands generate two scripted scenes and tones in place of speech, assemble the cut and check it. You compare the preview with the brief, approve or reject the cut and download the approved files. It needs no model or vendor login.
- **[A software factory](.nigel/project.yaml)** is how nigel tests its own process. The [test cases](.nigel/tests/) simulate work on an issue through review, a human merge and verification of the outcome. The goal for 0.1-alpha is to prove that flow on one real issue. Milestone 0.1 also calls for taking an idea through an approved spec to published tickets. Today that path stops with the approved breakdown for a person to publish.

The core of nigel does not know what a repository, a video or a post is. The project defines the stages, commands and any agents and their instructions in files. You choose the tools. For example, an agent could write a script and your media tools could generate clips and a voiceover. The roadmap puts vendor examples and large-file support in 0.2. Another project could turn an outline into a post, check it against a style guide and publish it after approval.

## Why

nigel is meant to run agent work for many kinds of product, for example a software factory. A team that has to defend its process faces two problems. If a model decides what happens next, the order of the work depends on the model. If an agent runs as the user who started it, the agent can do whatever that user can do.

nigel enforces the process that the team declares. Limiting an agent to what its run was given also requires isolation. The local runner provides none. That boundary is a goal for 0.2. Each team has its own kind of work, its own tools and its own places where work begins. Three needs follow from that:

1. Work must be able to enter from anywhere: Slack, Linear, a spec, a failing test, an incoming call.
2. The engine must fit any kind of work. A project declares its own process, agents and instructions in files, and the engine has no process of its own.
3. Every part must be swappable: harness, model, sandbox, connector and board.

## What nigel must be best at

These are goals for the engine. Some require more than the local runner can offer today.

- **Deterministic by default.** When a rule can decide from recorded facts, nigel spends no model tokens on that decision. Reserve models for work that needs interpretation, judgement or generation. In the [example process](#a-process-as-an-example), a command runs the tests, the engine decides whether to retry and an agent works out how to fix a failure.
- **Proof.** The engine enforces the order of the work. Every step from one stage to the next is recorded with what it read, so anyone can check why a task is where it is.
- **Approvals that hold.** A gate can wait for your approval of an exact result or file version. The record says who approved what. Milestone 0.2 calls for gates that require a person in a particular role or name an agent instead. The record must identify the person or agent in either case.
- **Containment.** An isolated run must keep long-lived credentials out of an agent's reach and allow only approved network destinations (see [What an agent can reach](docs/design/runs-and-sandboxes.md#what-an-agent-can-reach)).
- **Watching and steering.** The goal for 0.3 is for several people, each within a role, to see the work live where they already talk and steer it in the middle of a turn.
- **Openness.** Self-hosted, Postgres only, and no fee per agent or per run. Users and roles must be part of the open core.

## What nigel must also do well

Other engines do these well today. These are goals for nigel too, though it does not have to lead in them.

- **Choice.** Any harness, any model that the harness can use, any kind of sandbox and any connector. Each kind of plug-in is behind an interface with a conformance kit.
- **Speed.** A run starts from a kept sandbox, a warm spare or a snapshot whenever it can.
- **Measurement.** Cycle time, rework, active time and tokens come from the thread, exact and without extra instrumentation, and recorded tasks can be replayed against a changed definition.
- **Context.** What an agent was told is typed and recorded.

Today a run executes in a folder on your machine. The first version also calls for a container in 0.2. Milestone 0.4 adds a git worktree and either a microVM or a hosted sandbox. Other kinds, including a hosted agent service such as Claude Managed Agents, are longer-term goals (see [Where a run executes](docs/design/runs-and-sandboxes.md#where-a-run-executes)).

## What nigel must never become

The project has failed, even if it works, when any of these is true.

- The engine contains its own agent loop or calls a model to do agent work.
- The core knows about repositories, pull requests or code. Those belong in connectors, definitions and artifacts.
- Running nigel needs an account with a vendor, to11 included.
- A person cannot find out why something happened from the task history alone.

The goals of the first version, and what it leaves out, are in [Overview](docs/design/overview.md#goals).

## How it works, in short

The engine is the coordinator. It decides what happens next, and each agent is a worker that does one stage.

1. You create a **task** from the command line or through the local API. A task is one piece of work, such as a recording to convert.
2. The task follows the **process** that the project declares in files: stages, typed results, conditions and gates.
3. For a command or agent stage, a **runner** claims a **run** and prepares a **sandbox**. A plain command needs no model tokens. For an agent, the runner starts a **harness**, the program that drives the agent. The local runner supports Claude Code and a fake harness that returns a fixed result without calling a model. Codex is planned for 0.2.
4. The engine checks the result against the rules you defined. It can move on, repeat work in a loop or wait at a **gate** for a decision. You can inspect what needs approval before you answer.
5. The task's **thread** records events in order. You can follow the work, answer questions, steer an agent and check why the task moved.

In the planned team workflow, a **connector** turns an outside event, such as a labelled issue, into a **signal**. **Triage** decides whether it starts a task or belongs to an existing one. People can then follow the thread, answer questions, approve and steer from a **board** such as Slack.

The [glossary](GLOSSARY.md) defines the terms. [Architecture](docs/internals/architecture.md) explains how [the engine coordinates the work](docs/internals/architecture.md#the-engine-coordinates-the-work) so that order, approvals and budgets need not depend on an agent behaving well. Today the engine enforces time limits but not token budgets.

## A process, as an example

A project declares its process in files. The process is a graph: each stage names the stages that it needs, and a loop repeats the stages that it holds until all of them pass.

This example shows the planned 0.3 workflow from a labelled issue to a merged pull request. It illustrates the rules, not a project you can run locally as written. It calls for Docker, automatic intake from GitHub and a Slack board. Today you create tasks and report merges yourself.

| Stage | Done by | What the engine does |
| --- | --- | --- |
| `planning` | A loop around `plan` and `plan_approval` | Repeats the two stages until a plan is approved, three rounds at most. |
| `plan` | An agent | Reads the typed result of the stage, the plan. |
| `plan_approval` | A person | Every plan waits for an approver. A rejected plan starts the next round, and the agent plans again. |
| `build` | A loop around `implement` and `check` | Starts only when `planning` has passed. Repeats the two stages until the tests pass, three rounds at most. |
| `implement` | An agent | The agent pushes a branch and opens a pull request. |
| `check` | A command, without a model | Runs the tests. When they fail, the next round starts at `implement`. |
| `merged` | A person or the GitHub connector | Starts only when `build` has passed. Ends the task only if the answer says the pull request was merged. |

When a stage does not pass and no loop can repeat it, for example after the third failed round of `build` or when the pull request was closed without a merge, the task waits for a decision from a person.

See the [example files](packages/engine/test/fixtures/issue-to-pr/) and the explanation in [Definitions and skills](docs/design/definitions.md#definition-files).

## Milestones

These are the goals for each release, not a list of shipped features.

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

The first version runs through 0.3. [The roadmap](docs/roadmap.md) says what each milestone must prove. Work is tracked in [GitHub issues](https://github.com/to11ai/nigel/issues), one milestone per release.

## Documents

Start with the [developer documentation](docs/user/index.md) to run your first task or try a video approval. The [design](docs/design/) describes how the parts work together, including capabilities planned for later milestones.

| Document | What it holds |
| --- | --- |
| [Overview](docs/design/overview.md) | Goals, exclusions and planned flow for the first version |
| [Architecture](docs/internals/architecture.md) | Why a control plane and how the engine coordinates work, with links to the rules for [transactions and identifiers](docs/internals/transactions.md) and [Effect](docs/internals/effect.md) |
| [Definition language](docs/user/reference/definitions.md) and [Definitions and skills](docs/design/definitions.md) | Supported syntax and test cases, how an agent gets its instructions, and the design for sharing packs across projects |
| [From definition to decision](docs/internals/process.md) and [Tasks and the process](docs/design/tasks-and-process.md) | Validation, stage order, loops and approvals, tasks and threads, identifiers, event contents, trust levels, what the thread proves, agent tools, and plans for signals, schedules, checks inside a stage, parallel stages, sub-processes and shared sessions |
| [Runs and sandboxes](docs/design/runs-and-sandboxes.md) | [Run lifecycle and recovery](docs/internals/run-lifecycle.md), sandboxes, access, budgets and permissions, storage |
| [People and boards](docs/design/people-and-boards.md) | Boards, steering, roles, identity, the operator of a deployment |
| [HTTP API and client](docs/design/http-api.md) | Routes, task inspection, live updates, decisions, downloads and recovery after a lost reply |
| [Plug-ins](docs/design/plug-ins.md) | How plug-ins are described, and the interface of each kind |
| [Implementation](docs/design/implementation.md) | Local data folder, states and events, how an event is hashed, default numbers, commands and testing |
| [Workspace and dependencies](docs/operations/dependencies.md) and [upgrades](docs/operations/upgrades.md) | Setup, library choices, the local database and compatibility across restarts |
| [Roadmap](docs/roadmap.md) | Milestones, 0.1 in detail, what is not decided, what comes later |

Rules for working on nigel, for people and for agents, are in [AGENTS.md](AGENTS.md). How to report a vulnerability is in [SECURITY.md](SECURITY.md).

## Influences

nigel is highly influenced by [Vercel's board](https://github.com/vercel/board), [Warp Factories](https://docs.warp.dev/factories/), [swamp](https://github.com/swamp-club/swamp), [OpenHands](https://github.com/OpenHands/OpenHands), the [Agent Client Protocol](https://agentclientprotocol.com), [OpenComputer](https://github.com/diggerhq/opencomputer), [beads](https://github.com/gastownhall/beads), [Gas City](https://github.com/gastownhall/gascity), [T3 Code](https://github.com/pingdotgg/t3code), [CompanyOS](https://github.com/kortix-ai/CompanyOS) and [TAKT](https://github.com/nrslib/takt). No code from these projects is used.

## Licence

Apache-2.0. See [LICENSE](LICENSE).
