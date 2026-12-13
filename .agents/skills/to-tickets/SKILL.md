---
name: to-tickets
description: Break a plan, spec, or the current conversation into a set of tracer-bullet tickets, each declaring its blocking edges, published to the configured tracker (edges as text in one file per ticket locally, or native blocking links on a real tracker).
disable-model-invocation: true
---

# To Tickets

Break a plan, spec, or conversation into a set of **tickets**: tracer-bullet vertical slices, each declaring the tickets that **block** it.

The issue tracker and triage label vocabulary should have been provided to you. If not, tell the user to run `/setup-matt-pocock-skills`.

## Process

### 1. Gather context

Work from whatever is already in the conversation context. If the user passes a reference (a spec path, an issue number or URL) as an argument, fetch it and read its full body and comments.

### 2. Explore the codebase (optional)

If you have not already explored the codebase, do so to understand the current state of the code. Ticket titles and descriptions should use the project's domain glossary vocabulary, and respect ADRs in the area you're touching.

Look for opportunities to prefactor the code to make the implementation easier. "Make the change easy, then make the easy change."

### 3. Draft vertical slices

Break the work into **tracer bullet** tickets.

<vertical-slice-rules>

- Each slice cuts a narrow but COMPLETE path through every layer (schema, API, UI, tests): vertical, NOT a horizontal slice of one layer
- A completed slice is demoable or verifiable on its own
- Each slice is sized to fit in a single fresh context window
- Any prefactoring should be done first

</vertical-slice-rules>

Give each ticket its **blocking edges**: the other tickets that must complete before it can start.

**Wide refactors are the exception to vertical slicing.** Use **expand–contract**: add the new form alongside the old, migrate callers in batches blocked by that expansion, then remove the old form in a ticket blocked by every batch. If a batch cannot pass `pnpm check` independently, regroup interdependent edits into one verifiable ticket or revise the split with the user before publication.

### 4. Quiz the user

Run `pnpm handoffs --proposal < breakdown.json` on the [proposed split](../../../docs/skill-handoffs.md#check-a-proposal-before-publication) before review and after every revision. Resolve findings and show the summary with the exact input for human review. Explicitly show proposed changes to `existing[].blockedBy`: the summary omits them. Request missing prerequisites before approval. If a dependency on `parent` has no source issue, settle the parent or revise the split first.

Present the proposed breakdown as a numbered list. For each ticket, show:

- **Title**: short descriptive name
- **Blocked by**: which other tickets (if any) must complete first
- **What it delivers**: the end-to-end behaviour this ticket makes work

Ask the user:

- Does the granularity feel right? (too coarse / too fine)
- Are the blocking edges correct: does each ticket only depend on tickets that genuinely gate it?
- Should any tickets be merged or split further?

Keep the exact breakdown the user approves, including sizes and dependencies. A structural match alone does not approve it.

### 5. Publish the tickets to the configured tracker

Publish the approved tickets. **How** depends on the tracker `/setup-matt-pocock-skills` configured; the tickets are the same either way, only the shape of the blocking edges changes:

- **Local files** → write one file per ticket under `.scratch/<feature-slug>/issues/<NN>-<slug>.md`, numbered from `01` in dependency order (blockers first). Each file's "Blocked by" lists the numbers/titles it depends on. Use the per-ticket file template below: one ticket per file, never a single combined file.
- **GitHub** → publish one issue per ticket in dependency order using native blocking links. With a source issue, make each ticket its sub-issue. Put `parent.blockedBy` on the parent and each ticket's `blockedBy` minus `parent.blockedBy` on that child. Without a parent, keep all blockers on the tickets. Apply `ready-for-agent` unless instructed otherwise.

Once numbers are known, map ticket IDs to their issues and `parent` to the source issue. For each existing issue approved to wait on a new ticket or `parent`, read its native blockers with pagination. [Add only missing approved links](../../../docs/agents/issue-tracker.md#wayfinding-operations) on that issue, preserving unrelated blockers. Read back and verify each addition. Stop on incomplete reads or ambiguous mappings.

For `/pr`, keep the mapping and saved split. Build `approved` with the same subtraction for each child, including children with no remaining blockers. Verify parent edges separately. Never reconstruct approval from GitHub.

Leave the parent open and its text unchanged.

<local-ticket-template>

# <NN>: <Ticket title>

**What to build:** the end-to-end behaviour this ticket makes work, from the user's perspective, not a layer-by-layer implementation list.

**Blocked by:** the numbers/titles of the tickets that gate this one, or "None".

**Status:** ready-for-agent

- [ ] Acceptance criterion 1
- [ ] Acceptance criterion 2

</local-ticket-template>

<issue-template>

## Parent

A reference to the parent issue on the tracker (if the source was an existing issue, otherwise omit this section).

## What to build

The end-to-end behaviour this ticket makes work, from the user's perspective, not layer-by-layer implementation.

## Acceptance criteria

- [ ] Criterion 1
- [ ] Criterion 2

## Blocked by

- A reference to each blocking ticket, or "None". Omit this section when blockers were set as native edges.

</issue-template>

In either form, avoid specific file paths or code snippets: they go stale fast. Exception: if a prototype produced a snippet that encodes a decision more precisely than prose can (state machine, reducer, schema, type shape), inline it and note briefly that it came from a prototype. Trim to the decision-rich parts, not a working demo, just the important bits.
