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

## Ticket readiness

`pnpm ready` reads open issues in the current repository through `gh`. `pnpm ready --json` prints the same report as one array. **Ready means available for consideration.** The command never approves, claims or starts work. It reads no comments and makes no model calls. Issue-body markers are optional hints for this report. Check the issue and discussion for decisions or stack requirements the report may have missed.

- An issue with children or a `Parent spec` line is blocked even before the split or after every child closes. An assignee or an open PR linked to close a ticket counts as a claim. GitHub ignores closing keywords on a non-default base, so the report also recognizes affirmative declarations such as `This PR fixes #123`, `Closes #123, resolves #124` and `Closes https://github.com/acme/api/issues/123` for local issues. It looks at the start of a sentence, line or list item and does not interpret arbitrary prose. This is evidence of work in progress only. It does not close the issue.
- The report looks for `ready-for-agent` as the only [triage label](triage-labels.md) on the ticket and every ancestor. A missing open ancestor or missing or conflicting triage gives `unknown`, `wontfix` blocks work and other triage needs a human. A `Decision:` or `- [ ] Decision:` line or a heading `Decisions to settle`, `Open decisions` or `Outstanding decisions` anywhere in that chain gives `human`. A checked box does not trigger the marker. No label or prose proves approval.
- Open native blockers on the ticket or any ancestor block work. The default branch is the base unless the ticket declares `Stack base: #123` on its own line. That one blocker must have exactly one open PR claim with a live branch in this repository. Otherwise the base is unknown. The prerequisite still merges first.
- When only `Part of #123`, `Blocked by: #123` or a reference at the start of a line or list item under `## Parent` or `## Blocked by` records a relationship, the report cannot verify it. It returns `unknown` instead of recommending the ticket or its apparent parent.

`pnpm ready --replay < pages.json` reads an array of recorded GraphQL responses instead of contacting GitHub. A cycle, repeated page, incomplete response (including more than 100 open PRs in the repository or 100 labels, blockers or closing PRs per issue) or failed query exits 1 with `unknown` and no candidates. Individual unknown tickets remain in a complete report, which exits 0.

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
