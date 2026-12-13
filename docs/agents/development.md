# Development checks

Run these commands from the repository root when building nigel. Reports are advisory. Keep inputs and logs private. A structural match cannot establish approval, freshness or meaning. The tracker steps apply to this repository's GitHub issues only.

## Carry decisions into the spec

- `/grill-with-docs`: before interviewing, save `reserved` in a private [interview JSON file](../skill-handoffs.md#keep-expectations-independent-of-observations) outside the checkout. Update `decisions` in that file with answers or references as the user gives them. Pass its location privately to `/to-spec` and `/pr`.
- `/to-spec`: start the draft with `Parent spec` on its own line so readiness excludes it before the first child exists. With `interview` and `draft` set to the file paths, run [the draft check](../skill-handoffs.md) before publishing: `INTERVIEW="$(cat "$interview")" SPEC="$(cat "$draft")" pnpm handoffs --draft`. Resolve findings and have a person check that the spec preserves the decisions. If the record or answers are missing, seek the originals or return to the user. Never infer them from the draft. Empty collections require confirmation that nothing was reserved.

## Publish only the approved split

For `/to-tickets`, run [the proposal check](../skill-handoffs.md#check-a-proposal-before-publication) before review and after each revision: `pnpm handoffs --proposal < breakdown.json`. Resolve findings and missing prerequisites. Show the exact input with the summary, calling out changes to `existing[].blockedBy` omitted from the summary. Save the version the user approves, including sizes and dependencies. Regroup wide refactors until each ticket can pass `pnpm check` independently.

Publish native GitHub sub-issues and [blocking links](issue-tracker.md#wayfinding-operations) in dependency order. Keep a private mapping from approved IDs to issued numbers for `/pr`. Map `parent` to the source issue. Without a source issue, publish standalone tickets with all their blockers; resolve any reference to `parent` with the user before approval.

- Put `parent.blockedBy` on the parent. Each child gets its `blockedBy` minus `parent.blockedBy`. Use that same subtraction on the saved split for `approved`, retaining children with no remaining blockers.
- For each existing issue, check every approved prerequisite, whether it names another existing issue, a new ticket or `parent`. Read native blockers with pagination, add only missing links explicitly approved for publication and verify by reading back. Preserve unrelated links. Stop on incomplete reads, ambiguous mappings or unapproved changes.

## Select and verify each ticket

- `/implement` and `/implement-spec`: use [the coordination rules](../../AGENTS.md#commits-and-pull-requests) and `pnpm ready` before each selection, including when a blocker closes. Dispatch only separately authorized work on verified bases. Use one PR per ticket, with stacks as needed, instead of a single integration PR. Leave parent acceptance separate. Run `pnpm check` before every commit.
- `/implement` and `/diagnosing-bugs`: preserve the first failing check's output, revision and exit status. Use `node scripts/check-report.ts --json` for structured runs. Save each report separately outside the checkout. Follow [Testing](../design/implementation.md#testing) to compare equivalent clean revisions with `node scripts/classify.ts initial.json base.json` using the saved paths. For a merge include the second parent with `--other parent.json`. Report missing or inconclusive evidence. A classification or passing retry never clears a failure.
- `/diagnosing-bugs`: for suspected order or concurrency flakes in leases or steering, start with `pnpm test:flake 731`. Keep the seed, attempts file and original status. Elsewhere vary order and worker count separately against a fixed baseline before adding stress.
- `/code-review`: set `base` to the fixed point. For test or fixture changes run `pnpm test:review "$(git merge-base "$base" HEAD)"` in the reviewed worktree, clean for committed reviews. For work in progress include the tracked working diff against that merge base and additions from `git ls-files --others --exclude-standard` in both briefs, even if the committed diff is empty. The command sees only tracked files. Have the Standards reviewer inspect flags and missed changes, including whether replacement tests still catch the fault.

## Check the published PR

For `/pr`, verify the closing link directly. For standalone tickets mark the spec check inapplicable. For spec tickets, after opening or updating the PR, run `pnpm handoffs < handoff.json` with the [independent records and fresh snapshot](../skill-handoffs.md#keep-expectations-independent-of-observations). If inputs are missing, report the check as incomplete and seek the originals. Never reconstruct expectations from observed outputs.

The command compares only child edges. Repeat the paginated `dependencies/blocked_by` read for the parent and every existing issue in the approved split. Compare repository and issue numbers against the saved mapping: match the parent set exactly and require every `existing[].blockedBy` link, allowing unrelated blockers on existing issues. Investigate differences even on a pass. A person judges the evidence against the diff. Before landing follow [merge eligibility](issue-tracker.md#merge-eligibility) and the separate authority rules in `AGENTS.md`.
