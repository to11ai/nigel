---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
---

Start ticket selection with `pnpm ready` and the [coordination rules](../../../AGENTS.md#commits-and-pull-requests). Implement only the work the user authorized.

If the user passes a ticket reference, fetch it from the issue tracker and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run focused tests and type checks while editing. For a failing repository check, preserve the first output and follow [the failure comparison](../diagnosing-bugs/SKILL.md#repository-check-failures) before retrying.

Once done, call the Skill tool with "code-review" to review the work.

Run `pnpm check` before every commit to the current branch.
