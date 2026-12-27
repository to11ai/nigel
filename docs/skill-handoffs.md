# Check a skill handoff

`pnpm handoffs < handoff.json` compares a recorded split and decision list with one snapshot of a parent, its native sub-issues and one PR. It reads only stdin. The JSON report names missing or unexpected items by skill. Exit 0 means the structures match. Malformed input or a mismatch exits 1.

Before publication, `pnpm handoffs --draft` checks just the decisions and the seven parent sections. Set `INTERVIEW` to JSON text containing `reserved` and `decisions` as in the example, and `SPEC` to the Markdown document. This mode needs no issue numbers, ticket split or PR. It reads no stdin and writes only the report.

**A match never grants approval.** `semanticReview` stays `required`. A person checks the source and meaning of the decisions and approves the spec, ticket sizes and dependencies. For review of the actual change and its evidence, follow [Review the implementation](agents/development.md#review-the-implementation). The command cannot establish that the snapshot is current or complete. It does not interpret labels, read conversations, call a model or change GitHub.

```json
{
  "reserved": ["storage"],
  "decisions": {"storage": "Keep the existing database"},
  "approvedParentBlockers": [9],
  "parent": {
    "number": 10,
    "repository_url": "https://api.github.com/repos/acme/api",
    "blockedBy": [{"number": 9, "repository_url": "https://api.github.com/repos/acme/api"}],
    "body": "## Problem Statement\nLost changes\n## Solution\nRecord changes\n## User Stories\n1. As an owner I can recover changes.\n## Implementation Decisions\nKeep the existing database\n## Testing Decisions\nReplay a change\n## Out of Scope\nBackups\n## Further Notes\nSee the recovery guide"
  },
  "approved": [{"number": 11, "blockedBy": []}, {"number": 12, "blockedBy": [11]}],
  "subIssues": [
    {"number": 12, "repository_url": "https://api.github.com/repos/acme/api", "blockedBy": [{"number": 11, "repository_url": "https://api.github.com/repos/acme/api"}]},
    {"number": 11, "repository_url": "https://api.github.com/repos/acme/api", "blockedBy": []}
  ],
  "pr": {"ticket": 12, "changesDesign": false, "body": "## Summary\nCloses #12. Part of #10.\nReplay stored changes.\n## Evidence\n- **Before:** Replay lost the change.\n  **After:** Replay restored the change.\n## Merge Danger\n**Door:** two-way\n**Blast Radius:** replay"}
}
```

## Check a proposal before publication

`pnpm handoffs --proposal < breakdown.json` checks one `/to-tickets` split offline. A pass adds a `summary` with the parent blockers and each ticket's id, title, kind and blockers. Review it with the exact input file. A failure names the problems and gives no summary. The same exit codes and need for human review apply.

```json
{
  "version": 1,
  "parent": {"blockedBy": []},
  "existing": [{"id": "#9", "kind": "release", "blockedBy": []}],
  "tickets": [
    {"id": "read", "kind": "implementation", "blockedBy": [], "pullRequests": 1, "title": "Read records", "body": "## What to build\nRead by name.\n## Acceptance criteria\n- [ ] Find a saved record."},
    {"id": "ship", "kind": "release", "blockedBy": ["read", "#9"], "pullRequests": 1, "title": "Publish the reader", "body": "## What to build\nPackage the reader.\n## Acceptance criteria\n- [ ] Install the published package.\n## Blocked by\n- read\n- #9"}
  ]
}
```

- Give each proposed child a unique id starting with a lowercase ASCII letter and using only lowercase ASCII letters, digits and hyphens. Reserve `parent` and `none`. Keep the id when reordering or retitling. Supply a single-line title, one pull request and the two body sections shown, with an unchecked criterion. A person judges whether the work fits.
- Include the complete prerequisite graph of existing issues in the same repository, using `#` and a positive issue number. Record their prerequisites, including those from their text, in `blockedBy`. Use `parent` for completion of the split, which needs every proposed ticket.
- List each child's actual needs once in `blockedBy`, including any shared ones. Only put a blocker on the parent if every child lists it. The checker includes inherited edges even on an invalid split so it can name a cycle. Publish shared edges on the parent and the remaining edges on each child.
- `implementation` can wait only for implementation. `acceptance` can also wait for acceptance. Only `release` can wait for a release requirement. Classify existing issues too. A dependency on `parent` counts as waiting for the latest kind among its children. A person checks the classification and whether each edge is necessary.
- In proposed bodies use `Blocked by:` or `Prerequisite:` on its own line with comma-separated ids, or list ids under `## Blocked by` or `## Prerequisites`. Use `None` for no blockers. Each named prerequisite must appear in `blockedBy`. The checker includes it in cycle detection even if omitted there. It uses the section rules below and does not infer dependencies from ordinary prose.

## Keep expectations independent of observations

- `reserved` lists the questions explicitly reserved for a person before `/grill-with-docs`. `decisions` maps each name to its recorded answer or reference. Use `[]` and `{}` when none were reserved. Keep private records local.
- Map the [approved split](agents/development.md#publish-only-the-approved-split) to issue numbers. Use its parent prerequisites for `approvedParentBlockers` and the remaining child edges for `approved`. Never derive either from GitHub observations. `pr.ticket` names the intended ticket.
- Read the `/to-spec` parent with `gh api 'repos/{owner}/{repo}/issues/10' --jq '{number,repository_url,body}'`. For `subIssues`, use `gh api --paginate 'repos/{owner}/{repo}/issues/10/sub_issues' --jq '.[] | {number,repository_url}'`.
- Fill `blockedBy` on the parent and each child with `gh api --paginate 'repos/{owner}/{repo}/issues/10/dependencies/blocked_by' --jq '.[] | {number,repository_url}'` using its number. Include closed issues too. Use `[]` only for a known empty list. Stop on incomplete reads. The check rejects links outside the parent's repository. Membership and blocker direction must match exactly, in any order. Older snapshots without either parent list check child edges only. Supplying just one list fails.
- Read the `/pr` body with `gh pr view 13 --json body`. Set `changesDesign` from the diff using the [Design criteria](../.agents/skills/pr/SKILL.md#design), not from the PR text. Use the skills' literal `##` headings and same-line field values. Put `Closes #12` and `Part of #10` at the start of lines or sentences outside comments and examples. A design change needs a nonempty Design section. This checks template structure, not arbitrary Markdown or GitHub's eventual closing action.

## What counts as section content

Separate `##` from the section name with spaces or tabs. `##Summary` does not start a section.

Level 3 through 6 headings fill the current section only when their titles contain visible text. Empty titles, HTML comments and closing hashes alone do not count. A subheading cannot start a template section or supply issue declarations or evidence fields.

Nonempty quotations and fenced or indented code blocks can fill a section. They cannot supply template headings, issue declarations or evidence fields. Empty quotations and quotations containing only HTML comments leave a section empty.

The checker recognizes one list level. A declaration can follow a bullet or an ordered marker (`1.` or `1)`) that starts an item. Only `1.` or `1)` can interrupt ordinary prose to start a numbered list. A number inside a paragraph does not introduce a declaration.

One to four columns after a marker are padding. With five or more, only the first column is padding and the rest starts indented code. Tabs advance to the next four-column stop.

Measure indentation from the item's first content column. A continuation heading, thematic break, fence, block comment or new paragraph after a blank line can start there or up to three spaces farther in. Four extra columns after a blank line start indented code. A fence or block comment can also start immediately after the list marker.

A sibling item or a nonblank line outside the item ends its paragraph, quotation, fence or block comment. The checker reads that line afresh, so an inline comment or code span inside the item cannot hide a declaration on a dedented line. Outside lists, an unmarked line can still continue a quotation.

An inline `<!--` needs a matching `-->` in the same paragraph to hide text. Once a block comment starts, its first `-->` ends it, even on a line that looks like a code fence. Visible text after the closer counts as content, including in a quotation. It cannot start a template heading on that line. The untouched `/pr` Summary instruction, `<diagram, diff-sketch, or tree>`, does not fill the section.

For the `/pr` template, a complete HTML comment starting a line after zero to three spaces ends the preceding paragraph. Backticks inside or after that block cannot match a backtick before it. The checker ignores comment markers in fenced examples. If a line starts with `<!--` without a closing `-->`, the marker stays literal inside an otherwise matched multiline code span. Resolve ambiguous Markdown before relying on the evidence.

### When a fence could belong to a comment

Fence markers inside a complete comment have no effect on later items. A quoted example needs both fences in the same uninterrupted run of quoted lines in the same item or outside lists. Count the `>` markers on each line: `>>` and `> >` both have depth two. An unquoted line or a change in depth ends the run, even if the original depth resumes.

An unmarked line that continues quoted prose preserves the paragraph's last explicit depth. Compare the next marked line with that depth. A change ends the paragraph but leaves an open HTML comment intact. Unlike prose, a quoted fence cannot span an unmarked line.

Keep the matched span only when the first `-->` is the only one inside a complete fenced example and ending the comment there would leave a fence unmatched. Count arrows in the opening line's info string and the example body, for both tilde and backtick fences. Ignore arrows after the closing fence, including those in later comments. Here `Closes #12` counts. The last `~~~` closes the example around `-->`. Moving the arrow onto the opening line (`~~~ a --> b`) gives the same result.

```text
Show `a literal
<!--
end` here.
Closes #12
~~~
-->
~~~
```

With one more fence line, the two fences after `-->` pair independently. The comment ends at `-->`, so the first `~~~` is comment text and `Closes #12` is hidden.

```text
Show `a literal
<!--
end` here.
Closes #12
~~~
-->
~~~
~~~
```
