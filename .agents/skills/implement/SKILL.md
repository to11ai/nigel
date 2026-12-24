---
name: implement
description: "Implement a piece of work based on a spec or set of tickets."
disable-model-invocation: true
---

Implement the work described by the user in the spec or tickets.

Use `docs/agents/development.md` from the trusted checkout root. For a ticket, follow “Select and verify each ticket” and state its title before starting. If the reference is ambiguous, ask.

Call the Skill tool with "tdd" where possible, at pre-agreed seams.

Run typechecking regularly, single test files regularly, and the full test suite once at the end.

Follow “Review the implementation” in the same guide. Give `code-review` the approved sources, evidence and any choices or confirmed departures.

Commit your work to the current branch.
