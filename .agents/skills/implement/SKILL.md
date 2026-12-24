---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
---

Implement the work described by the user in the spec or tickets.

If the user passes a ticket reference, [verify its scope and prerequisites](../../../docs/agents/development.md#select-and-verify-each-ticket) and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking regularly, single test files regularly, and the full test suite once at the end.

Give `code-review` the approved sources, evidence and any choices or confirmed departures for [independent review](../../../docs/agents/development.md#review-the-implementation).

Commit your work to the current branch.
