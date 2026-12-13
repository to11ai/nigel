---
name: implement-spec
description: "Implement the result of /to-spec and /to-tickets in code."
disable-model-invocation: true
---

You have been provided a spec. This spec should have tickets associated with it, describing how to implement the spec.

The issue tracker should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

Work through the spec one approved batch at a time. Follow the [coordination rules](../../../AGENTS.md#commits-and-pull-requests) for selection, one PR per ticket, stacks and landing.

Communication to and from subagents should be sparse. Communicate primarily through **context pointers**: to the spec, tickets, research notes, and previous commits. Don't duplicate information already available via pointers.

## Steps

1. Read the spec and tickets. Run `pnpm ready` before selecting each batch. Refresh claims, blockers, decisions and bases with the tracker and confirm separate approval before dispatch. If nothing qualifies, report the blockers.

2. (optional) Use an **exploration subagent** to conduct any exploration required by the tickets - relevant codebase files or external documentation. Ensure the exploration subagent can save files - it should save its markdown notes in a directory outside the repo, accessible by all future subagents. This lets **implementer subagents** focus on implementation rather than exploration.

3. Give each approved ticket its own worktree and branch from the verified base. Have each implementer follow [the implementation steps](../implement/SKILL.md) and use `/pr` for its ticket. Leave the parent open for separate acceptance.

4. When prerequisites change, return to step 1 before starting more tickets. Report outstanding work and clean up only worktrees with no unaccounted changes.
