# Architecture

A task can wait weeks for approval. Changing the software during that wait must not change what the person approves. The control plane keeps the task's [definition snapshot](../../GLOSSARY.md#projects-and-definitions), current state and ordered thread in Postgres. It needs neither a message broker nor a running agent to remember the next step.

## Why a control plane

The process is [data, not a script](../adr/0002-the-process-is-a-graph-of-stages.md). `nigel validate` can check the graph before a run. Project code executes in an action, not inside the coordinator. This costs more design up front and what an expression cannot say needs a stage. In return, upgrades need not replay or patch old workflow code. Tables hold the state and events explain how it got there.

A shared board alone would leave enforcement to the workers. A lead agent would duplicate a harness's job. Instead, people and agents share the [thread](../design/tasks-and-process.md#tasks-and-the-thread) and only the engine decides what to do next. Keep the [core](../../AGENTS.md#code) independent of any one business or tool. Borrow ideas, not code, from [other projects](../../README.md#influences).

## The engine coordinates the work

Today `nigel up` runs one local control plane and runner. Given the same process, recorded state and inputs, the engine makes the same decision. It acts on events in order, not on messages passed between agents. It can wait, check a gate, replay history and enforce limits without calling a model. The engine, not a runner's clock, decides and records when gates and leases expire.

The runner claims a queued run with a [lease](run-lifecycle.md#who-may-write). A command needs no model. The control plane starts no agent loop and constructs no model requests. For an agent stage the harness drives the agent loop with the assigned goal, tools and budget. The agent returns a typed result; later stages get information through results and the thread. Agents neither coordinate other stages nor talk directly to each other.

An agent can record a [follow-up](../design/tasks-and-process.md#what-an-agent-can-do) in the thread. That does not create a task. A person decides whether to open one. The 0.2 design lets a stage explicitly enable `create_task`. The engine limits how many tasks the agent can create and coordinates each one.

The local runner **does not isolate work**. It runs as the user who started it. See the [security policy](../../SECURITY.md#what-is-not-in-scope) and [README](../../README.md#how-it-works-in-short) for today's limits. The [first-version goals](../design/overview.md#goals), [placement rules](../design/overview.md#ground-rules), [planned flow](../design/overview.md#the-flow), [delegation and judge constraints](../design/overview.md#the-engine-coordinates-the-work) and [milestones](../roadmap.md#milestones) describe work beyond the local configuration.

## Before changing the engine

- For definition checks, stage order, loops or gates, trace [an invalid definition and a rejected quote](process.md).
- For a task change, trace an [approval transaction](transactions.md) and the [Effect boundaries](effect.md) around it.
- For a run, lease or recovery change, follow the [run lifecycle](run-lifecycle.md).
- For a schema change, check [upgrades](../operations/upgrades.md) before changing what the engine writes.
- For workspace layout, runtime or library changes, follow the [dependency rules](../operations/dependencies.md).
