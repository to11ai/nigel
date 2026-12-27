# Issue tracker: GitHub

Issues and specs for this repository are GitHub issues. Use the `gh` CLI for every operation.

The repository and its issues are public. An issue holds no secret, no token and no private name, and it links only to what is public.

## Conventions

- **Create an issue**: `gh issue create --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create --parent <parent> ...`, or `gh issue edit <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/<owner>/<repo>/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Comment on an issue**: `gh issue comment <number> --body "..."`
- **Apply / remove labels**: `gh issue edit <number> --add-label "..."` / `--remove-label "..."`
- **Close**: `gh issue close <number> --comment "..."`

Infer the repo from `git remote -v`; `gh` does this automatically when run inside a clone.

## Find related decisions

Search by the behaviour and its current and earlier names. For example, `gh issue list --state all --search '"redirect" "kept result" in:title,body,comments' --limit 100` includes open and closed issues across milestones and work without a milestone. Split searches that hit the limit. Read matching issues, comments and linked PR discussions. Search GitHub Discussions separately where enabled.

Follow native relationships even when the linked issue uses different words. Read `gh api 'repos/{owner}/{repo}/issues/306/parent'` with the relevant issue number. For lists, run `gh api --paginate 'repos/{owner}/{repo}/issues/306/dependencies/blocked_by'`, also substituting `dependencies/blocking`, `sub_issues` and `comments`. Follow relevant links from the parent too. Resolve missing or incomplete evidence before relying on the search. [Readiness](#ticket-readiness) alone misses closed decisions.

## Ticket readiness

`pnpm ready` reads open issues in the current repository through `gh`. `pnpm ready --json` prints the same report as one array. **Ready means available for consideration.** The command never approves, claims or starts work. It reads no comments and makes no model calls. Issue-body markers are optional hints for this report. Check the issue and discussion for decisions or stack requirements the report may have missed.

- An issue with children or a `Parent spec` line is blocked even before the split or after every child closes. An assignee or an open PR linked to close a ticket counts as a claim. GitHub ignores closing keywords on a non-default base, so the report also recognizes affirmative declarations such as `This PR fixes #123`, `Closes #123, resolves #124` and `Closes https://github.com/acme/api/issues/123` for local issues. It looks at the start of a sentence, line or list item and does not interpret arbitrary prose. This is evidence of work in progress only. It does not close the issue.
- The report looks for `ready-for-agent` as the only [triage label](triage-labels.md) on the ticket and every ancestor. A missing open ancestor or missing or conflicting triage gives `unknown`, `wontfix` blocks work and other triage needs a human. A `Decision:` or `- [ ] Decision:` line or a heading `Decisions to settle`, `Open decisions` or `Outstanding decisions` anywhere in that chain gives `human`. A checked box does not trigger the marker. No label or prose proves approval.
- Open native blockers on the ticket or any ancestor block work. The default branch is the base unless the ticket declares `Stack base: #123` on its own line. That one blocker must have exactly one open PR claim with a live branch in this repository. Otherwise the base is unknown. The prerequisite still merges first.
- When only `Part of #123`, `Blocked by: #123` or a reference at the start of a line or list item under `## Parent` or `## Blocked by` records a relationship, the report cannot verify it. It returns `unknown` instead of recommending the ticket or its apparent parent.

`pnpm ready --replay < pages.json` reads an array of recorded GraphQL responses instead of contacting GitHub. A cycle, repeated page, incomplete response (including more than 100 open PRs in the repository or 100 labels, blockers or closing PRs per issue) or failed query exits 1 with `unknown` and no candidates. Individual unknown tickets remain in a complete report, which exits 0.

## Resume a ticket offline

Run `pnpm --silent context origin/main < facts.json` from the working checkout with the intended base. Keep the facts and output private. Refresh the issue, parent, decisions and base first. Supply short facts and paths or URLs to the original evidence, including contrary evidence. Never pass a conversation. For example:

```json
{
  "ticket": 10,
  "scope": "Check event payloads at the store boundary",
  "files": ["packages/engine/src/store/event-types.ts"],
  "decisions": ["Keep version 1"],
  "skills": ["implement", "tdd"],
  "evidence": ["docs/design/implementation.md#states-and-events"]
}
```

- Read every `required` source. The command resolves the base to a commit and includes rule paths for every proposed file, even before an edit. Supply repository skill names and explicit lists for decisions and evidence (`[]` when none). Add any applicable guidance outside the repository separately.
- `relevant` previews up to eight callers and eight tests from the checkout's [affected graph](../operations/test-runs.md#preview-affected-tests), importing tests first. `broaden` explains uncertainty. `onDemand` links the issue, supplied evidence and the `--full` command for all matches and engine-relative import paths. Check the sources before resolving a conflict. The graph cannot see every file read or determine scope.
- To resume, run `pnpm --silent context origin/main PREVIOUS_ID < facts.json` with the saved `id` and refreshed inputs. A mismatch returns fresh context with `stale: true` and exits 1. The ID covers the base, facts, rule and skill contents and graph result. It cannot detect a decision you did not refresh or a change behind an evidence link. Refresh when scope changes. This command grants no authority and never replaces `pnpm check`.

## Who needs to act

`pnpm attention` groups linked actions by who needs to act. Add `--json` for one array per group. It reads the [readiness](#ticket-readiness) pages and makes one [eligibility](#merge-eligibility) query per open PR. It writes nothing to GitHub, calls no model and gives no permission to start, close or merge anything. Refresh before acting.

- `work` shows claims and PR work such as drafts. `ready` and `blocked` retain the other known readiness outcomes. `human` calls for decisions, including checking an open parent's own criteria when all its native children completed. It also flags differences between an explicit blocker list in the ticket and GitHub's native relationships, even on claimed tickets. Native relationships govern.
- `verification` shows check and merge problems or the need to verify integration. `review` shows open invitations, outstanding reviews, objections and threads. A PR can need both. A reason marked `unknown` lacks evidence. A missing PR response or incomplete child list goes in `unknown`. A failed readiness scan exits 1 with `unknown`; individual unknowns leave the report usable and exit 0.
- `completed` shows issues GitHub closed as completed among the 50 most recently updated closed issues and the children of open parents (up to 100 per parent). It counts each URL once. Closing as not planned does not count.

`pnpm attention --replay < snapshot.json` takes an object with `pages` (readiness responses, including `subIssues.nodes` and the first page's `recent` connection, each with `url`, `state` and `stateReason` per issue) and `pulls` (eligibility responses keyed by PR number). Replay never contacts GitHub.

### After a merge

Run `pnpm attention --merged 123` after PR #123 merges, or refresh manually with the same command if the notification never arrives. The number selects the PR. The command keeps no event history and reads current facts every time. Only GitHub's `closingIssuesReferences` on the merged PR can link a completion to it. An open or abandoned issue needs human attention. A partial query, foreign issue, inconsistent merge or truncated list of closing issues or claims (limit 100 each) exits 1 with `unknown`. For offline replay add the merge query response as `merged` in the snapshot and pass both flags.

- `available` lists currently ready tickets with a completed prerequisite from this PR, including prerequisites inherited from a parent. It cannot establish when a ticket first became ready. `stale` flags assignments and open PR claims left on those completed issues for review.
- `stack` identifies tickets declaring a completed base and PRs still targeting the merged branch. Recheck the intended base and integration before retargeting. Check the parent's own criteria under `human` separately.
- `cleanup` suggests reviewing a remote branch only for a local PR into the default branch, with the live tip equal to the merged head, no open PR using the branch as head or base and no outstanding stack declaration for the completed issues. Otherwise `keep` applies. The default branch is never a candidate. Recheck the tip, dependents, protections and any local or unpublished work before acting. The report never changes a claim, branch, PR or issue.

## Merge eligibility

`pnpm eligibility 123` reads PR #123 in the current repository with one `gh api graphql` query. Add `--json` for the revision, verdict, linked reasons and separate merge authority. `pnpm eligibility 123 --replay < response.json` reads one recorded query response instead. Neither mode writes to GitHub or calls a model.

A `hold` label in any letter case blocks eligibility. A missing or incomplete list of labels cannot clear the hold. Refresh the report after removal.

The report checks the default branch, the head and base against the proposed merge's parents, the merge commit and tree, required checks on the head, native blockers of closing issues, review requests, change requests and unresolved threads. Pending checks and incomplete review history give `unknown` unless GitHub independently reports a blocker, such as a failed check or a current request for changes. An incomplete query, including a connection truncated at 100 entries, cannot establish eligibility. Both `blocked` and `unknown` exit 1.

A green head does not identify the [integration result that ran](../operations/ci.md#identify-the-checked-revision). Eligibility requires complete suite history even when the rollup is green. The report retains earlier failures of required jobs across suites. A skipped or neutral required check does not prove success. GitHub's `BLOCKED` while a check is pending does not by itself prove a failure. The query checks native dependencies on closing issues and their parents. Deeper ancestry gives `unknown`.

If `test:extended` changes during verification, the older run can fail its [required verdict](../design/implementation.md#testing) even after the newer run passes. Preserve both runs and compare their merge parents, selections, label history and job results. Investigate every failure. Once the labels settle, verify the next genuine integration, such as a reviewed change or an update to a newer base. Do not cancel the older run, retry blindly, push an empty commit or relax the gate to clear its result.

The [check workflow](../../.github/workflows/check.yml) runs `Compare affected` only on pull requests. Its expected `SKIPPED` result on a GitHub Actions push does not count as a comparison failure. It cannot satisfy a required check or excuse a skipped comparison on the PR.

The report counts open invitations separately from required reviews. A change request blocks unless the same reviewer later approves the current head and the caller verifies withdrawal. The author type and ID must both match: a bot can withdraw only its own objection. A reply or thread resolution does not suffice. For a dismissed review the command checks the original state in the dismissal history and requires a fresh approval after dismissal. Missing history gives `unknown`. The command does not interpret prose.

`pnpm eligibility 123 --evidence result.json --trusted-sha256 <digest>` can report `eligible` (exit 0) only against live GitHub state. **The caller must independently verify the source and freshness of the evidence** and supply its lowercase SHA-256 from a trusted channel outside the change. Hashing an untrusted file yourself proves nothing about its origin. The digest checks the exact bytes. Neither a file nor a replay can declare itself trusted. Run the command from a trusted checkout and refresh the evidence before acting.

The caller supplies one compact UTF-8 JSON object (`JSON.stringify` without indentation, to reject duplicate keys). Include exactly the `revision` object from `--json` for the result actually verified: PR URL including repository and number, `updatedAt`, target `branch`, `base`, `head`, proposed `merge` and `tree`. Include four other fields, each `passed`, `failed` or `unknown`:

- `checks`: the required checks passed on the exact integration result and `pnpm check` passed on the head.
- `dependencies`: the caller verified the full set of prerequisites, including any outside GitHub.
- `reviews`: all required reviews apply, every finding is settled and each person who objected lifted their own objection.
- `confirmations`: every applicable human decision is confirmed, or the caller verified none applies.

Only four passes can supplement a clean observation. They cannot remove any GitHub blocker. Eligibility grants no permission. Read and triage access rule out merging. Write access alone leaves the caller's authority `unknown` under the [merge rules](../../AGENTS.md#commits-and-pull-requests).

### When GitHub reports UNSTABLE

Keep the result `unknown` unless the trusted verifier has established **one advisory infrastructure failure and its aggregate**. A job name, a timeout, a green retry or a PR comment proves none of this. Never use a candidate checker to authorize its own landing.

Before issuing the digest, independently verify the workflow against the trusted base, the workflow and job IDs, the checked-out integration on attempt 1, and the complete logs. Establish that infrastructure alone caused the comparison failure and that `Compare verdict` failed solely because of it. Verify the maintainer's identity, authority and still-current clearance for that exact result. Keep the original evidence. If the cause, scope or freshness is uncertain, omit clearance. Never take the attestation or digest from candidate code, artifacts or PR text.

For this case only, include `advisory` in the same trusted object as `revision` and the four outcomes. It attests to those independent checks. Supply exactly:

- `workflowId`: the numeric GitHub workflow ID for `.github/workflows/check.yml`; `run`: its full Actions run URL.
- `infrastructure` and `aggregate`: each has the GraphQL CheckRun `id`, `name` and `conclusion`. The first names one `Compare` job (static, pure, database, smoke or affected; also root in the legacy layout) with `CANCELLED`, `TIMED_OUT` or `FAILURE`. The second names `Compare verdict` with `FAILURE`.
- `attribution`: the full URL of the evidence comment on an issue or PR in this repository; `clearance`: a distinct comment URL on this PR recording the maintainer's decision. The command checks the references' form. The verifier checks their contents and authors.

Live eligibility matches the revision and both failures against the GitHub Actions `pull_request` run, its complete job list and the head's suites and rollup. The required `check`, `ordinary`, `selection`, `crash` and all remaining comparisons must pass. In the split layout, mandatory `root` replaces `Compare root` and must pass; it can never receive advisory clearance. The legacy layout still requires `Compare root`. Missing both jobs or mixing both layouts prevents clearance. Require `extended` to pass unless the verified selection excluded it and `test:extended` is absent. A second run of the same workflow on that head rules out clearance, even if all its jobs pass. Missing, extra or retried jobs in that workflow, other failures and pending results also prevent clearance. Earlier comparison failures remain visible even if the rollup turns green. The report retains both cleared outcomes under `advisory`. All other gates still apply. Recheck immediately before landing.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view <number> --comments` and `gh pr diff <number>` for the diff.
- **List external PRs for triage**: `gh api --paginate 'repos/{owner}/{repo}/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `gh pr comment`, `gh pr edit --add-label`/`--remove-label`, `gh pr close`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view 42` and fall back to `gh issue view 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue in the milestone of the work. When the work already has an issue, replace the text of that issue and open no second one. The earlier text stays in the edit history.

**Why.** One issue is one pull request ([AGENTS.md](../../AGENTS.md)).

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh api --method POST repos/<owner>/<repo>/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/<owner>/<repo>/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). GitHub reports `issue_dependencies_summary.blocked_by` (open blockers only, the live gate). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Frontier query**: list the map's open children (`gh issue list --state open`, scoped to the map's sub-issues / task list), drop any with an open blocker (`issue_dependencies_summary.blocked_by > 0`, or an open issue in the `Blocked by` line) or an assignee; first in map order wins.
- **Claim**: `gh issue edit <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment <n> --body "<answer>"`, then `gh issue close <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.
