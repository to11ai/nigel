---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

Follow [ticket selection and verification](../../../docs/agents/development.md#select-and-verify-each-ticket) for each ticket. Keep parent acceptance separate from implementation.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

**Implementer subagents** should be run in the background where possible for maximum concurrency.

## Steps

1. Read the spec and tickets to understand the task graph.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Give each authorized ticket to an **implementer subagent** in its own worktree on a branch from the verified base. Pass the ticket, parent, applicable constraints, dependencies and approval evidence by reference. Have the implementer use `/implement` and `/tdd`.

4. Use `/code-review` and `/pr` for each ticket, not one combined PR. Pass on the implementer's evidence and any choices and confirmed departures. Resolve findings on that ticket's branch.

5. Refresh the ticket graph as prerequisites land. Report remaining blockers and parent acceptance work.

6. Clean up completed **implementer subagent** worktrees.
