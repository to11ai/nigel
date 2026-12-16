# Development checks

Run these commands from the repository root when building nigel. Reports are advisory. Keep inputs and logs private. A structural match cannot establish approval, freshness or meaning. The tracker steps apply to this repository's GitHub issues only.

## Carry decisions into the spec

- `/grill-with-docs`: before interviewing, save `reserved` in a private [interview JSON file](../skill-handoffs.md#keep-expectations-independent-of-observations) outside the checkout. Update `decisions` in that file with answers or references as the user gives them. Pass its location privately to `/to-spec` and `/pr`.
- `/to-spec`: start the draft with `Parent spec` on its own line so readiness excludes it before the first child exists. With `interview` and `draft` set to the file paths, run [the draft check](../skill-handoffs.md) before publishing: `INTERVIEW="$(cat "$interview")" SPEC="$(cat "$draft")" pnpm handoffs --draft`. Resolve findings and have a person check that the spec preserves the decisions. If the record or answers are missing, seek the originals or return to the user. Never infer them from the draft. Empty collections require confirmation that nothing was reserved.

## Publish only the approved split

For `/to-tickets`, read the source issue's current blockers with pagination before proposing a split. Reconcile them with the user: parent blockers affect every child. Without a source issue, leave `parent.blockedBy` empty and resolve any reference to `parent` before approval.

Keep every prerequisite in the proposal's `blockedBy` lists. Before approval, omit redundant `Blocked by` declarations from ticket bodies that will use native links. [Readiness](issue-tracker.md#ticket-readiness) cannot verify a child declaration against a link on the parent. If an approved body needs correction, submit the revision for approval before publishing.

Run [the proposal check](../skill-handoffs.md#check-a-proposal-before-publication) before review and after each revision: `pnpm handoffs --proposal < breakdown.json`. Resolve findings and missing prerequisites. Show the exact input with the summary, calling out changes to `existing[].blockedBy` omitted from the summary. Save the version the user approves, including sizes and dependencies. Regroup wide refactors until each ticket can pass `pnpm check` independently.

Publish in dependency order. Keep a private mapping from approved IDs to issued numbers for `/pr`. For all [blocking links](issue-tracker.md#wayfinding-operations), read native blockers with pagination, add only missing approved links and verify by reading back. Never replace or remove existing links. Stop on incomplete reads, ambiguous mappings or unexpected parent blockers and reconcile before proceeding.

- With a source issue, map `parent` to it and publish native sub-issues. Add `parent.blockedBy` to the parent. Each child gets its `blockedBy` minus `parent.blockedBy`. Use that same subtraction on the saved split for `approved`, retaining children with no remaining blockers.
- Without a source issue, publish standalone tickets with all their blockers.
- In both cases, check every approved prerequisite of each existing issue, including other existing issues, new tickets and, where applicable, `parent`. Preserve unrelated links.

## Select and verify each ticket

- `/implement` and `/implement-spec`: use [the coordination rules](../../AGENTS.md#commits-and-pull-requests) and `pnpm ready` before each selection, including when a blocker closes. Dispatch only separately authorized work on verified bases. Use one PR per ticket, with stacks as needed, instead of a single integration PR. Leave parent acceptance separate. Run `pnpm check` before every commit.
- `/implement` and `/diagnosing-bugs`: preserve the first failing check's output, revision and exit status. Use `node scripts/check-report.ts --json` for structured runs. Save each report separately outside the checkout. Follow [Testing](../design/implementation.md#testing) to compare equivalent clean revisions with `node scripts/classify.ts initial.json base.json` using the saved paths. For a merge include the second parent with `--other parent.json`. Report missing or inconclusive evidence. A classification or passing retry never clears a failure.
- `/diagnosing-bugs`: for suspected order or concurrency flakes in leases or steering, start with `pnpm test:flake 731`. Keep the seed, attempts file and original status. Elsewhere vary order and worker count separately against a fixed baseline before adding stress.
- `/code-review`: set `base` to the fixed point. For test or fixture changes run `pnpm test:review "$(git merge-base "$base" HEAD)"` in the reviewed worktree, clean for committed reviews. For work in progress include the tracked working diff against that merge base and additions from `git ls-files --others --exclude-standard` in both briefs, even if the committed diff is empty. The command sees only tracked files. Have the Standards reviewer inspect flags and missed changes, including whether replacement tests still catch the fault.

## Check the published PR

For `/pr`, after opening or updating the PR, verify the closing link directly. For spec tickets run `pnpm handoffs < handoff.json` with the [independent records and fresh snapshot](../skill-handoffs.md#keep-expectations-independent-of-observations). Without a spec, mark only that command inapplicable. If inputs are missing, report the affected check as incomplete and seek the originals. Never reconstruct expectations from observed outputs.

For every split, independently refresh the paginated `dependencies/blocked_by` reads. Compare repository and issue numbers against the saved mapping. The command checks child edges only: separately match the parent blockers exactly or, for a standalone split, match each ticket's full blocker set. In both cases require every `existing[].blockedBy` link, allowing unrelated blockers on existing issues. Investigate differences even on a pass.

## Review the implementation

Every PR requires a passing semantic review by someone independent of the implementer before it can land. A person must review unless the PR is routine, stays within an approved ticket and runs in a maintainer-led development queue. In that case an independent agent can perform the review without a person repeating it.

Compare the actual diff and evidence with each approved requirement. Verify that evidence of conformance matches the reviewed diff and exact base and head commits. Label historical controls separately and use them only for comparison. A score or structural check alone cannot establish conformance.

Record the reviewer, start time and conclusion. Keep an immutable snapshot of the inputs: full base and head commit ids, diff, approved requirements, required human decisions with their times and supporting evidence.

Before landing, verify that the independent pass still stands, the review began after all required human decisions and every recorded input matches its current source. If any check fails or cannot be verified, block landing until a fresh review passes. A withdrawn pass never counts, even with unchanged inputs.

If required evidence is missing, mark the review inconclusive and block landing. Investigate the gap and repeat the review once the evidence is available.

Where the design leaves a case open, an agent can [choose and document](../../AGENTS.md#documents) how to meet the approved requirements. That choice alone needs no human decision. Ask a person before departing from the design or approved scope, making an exception or taking on a new commitment involving design, compatibility, irreversible operations, dependencies, spending, trust boundaries or authority. A person also settles material disagreements the requirements cannot resolve.

While any required human decision is pending, block both review and landing. Review never replaces separate human approvals, including approval to activate a change.

Before landing, refresh [merge eligibility](issue-tracker.md#merge-eligibility), including holds and outstanding feedback. Review grants no merge rights. The [merge rules](../../AGENTS.md#commits-and-pull-requests), including human objections and the Fence when nigel builds itself, still apply.
