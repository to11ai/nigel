---
title: What is nigel?
description: Define a business process that coordinates people, commands and AI agents. See how nigel keeps an approval tied to the work someone reviewed.
---

**nigel is an open-source orchestration engine for agentic business processes.**
It coordinates people, AI agents and existing systems, enforces the rules you define, and records every decision along the way.

## What do you want to enforce?

Suppose a reviewer approves a video on Monday. On Tuesday, an editor replaces the soundtrack. Can the team still send the new file to a customer?

In nigel, you can make delivery depend on approval of the **exact files** the reviewer saw. A different cut needs its own approval. [Follow a video through review](./review-a-video.md) to see where the work stops and what a rejection changes.

What if only some requests need review? Compare [video production and budget approvals](./use-cases.md).

## What do you build?

As a developer, you define the stages of a process in YAML. You choose which stages run commands, which need an AI agent and where a person must decide. Each item of work becomes a task. Its history shows what ran and why the process moved on or stopped.

You can self-host nigel under [Apache-2.0](https://github.com/to11ai/nigel/blob/main/LICENSE). You don’t need a to11 account. **to11** is a planned commercial, closed-source AI agent platform for business teams, built on nigel and delivered as a service.

## Can you run it today?

The engine is in **pre-release (0.1-alpha)**. Use the local runner only with projects and inputs you trust. Commands run as your operating system user and can access your files and credentials.

[Run your first task](./first-task.md) to try an approval without a model login.
