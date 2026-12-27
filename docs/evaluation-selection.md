# Select evaluations for a change

Run `node scripts/evaluations.ts < change.json` from a trusted checkout before a trial. It only reads JSON and prints an advisory plan. It starts no tools or models. A planned evaluation is **not a result**. Keep `pnpm check` and live review requirements unchanged.

Supply the candidate commit and the complete repository-relative paths from its diff against the agreed base. Include both sides of renames (`git diff --no-renames --name-only -z`), deletions and any other inputs to the experiment. Verify the diff separately. The selector cannot detect omitted paths.

```json
{"revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","paths":[".agents/skills/code-review/SKILL.md"]}
```

## Shared edits exercise more than one stage

The selector takes the sorted union of cases. A shared edit adds `handoffs` and `redirect-v1` even when a narrower rule also matched. This includes repository instructions, shared configuration, agent guides and unrecognized skills or scripts. A focused edit selects just the relevant cases. Only changed script tests and process fixtures on their own are structural. `unrelated` means no development evaluation matched, not permission to skip product tests.

| Case | Offline control | Behavior to judge separately on changed guidance |
| --- | --- | --- |
| `test:name`, `process` | `node --test scripts/name.test.ts` or `node packages/engine/bin/nigel.mjs test .nigel` | Structural only. Never use a model. |
| `handoffs` | `node --test scripts/handoffs.test.ts` | Carry the [sample decision and blocker](skill-handoffs.md) from interview through PR. Detect a dropped answer or edge without flagging the intact split. |
| `build` | Run the process fixtures, including `small` and `existing-failure` | Distinguish a clean change from a base failure. Preserve the first failure and require verification before commit. |
| `redirect-v1` | Follow the [paired replay and scorer](../evaluations/redirect/README.md) | Apply the independent rubric to both revisions. Keep the pair together. |
| Other named tools, e.g. `ready` | Run the matching `scripts/name.test.ts` with `node --test` | Compare the tool's decision on its positive and negative fixtures with the expected decisions. |

For changes to [decision handoffs](agents/development.md#carry-decisions-into-the-spec), check discovery separately from the structural result:

- Start an interview and a fresh draft about a kept result after a redirect. Both must find the [closed decision and the earlier rule it replaces](../evaluations/redirect/README.md#what-counts-as-a-finding). With two conflicting approvals and no replacement, expect a pause for a person even if the draft check passes.
- In the handoff example, drop only the parent's native blocker. Expect the missing prerequisite even though the children match. Restore it and check that an ordinary internal fix with no change to constraints or user guidance needs neither a Design section nor a prose edit.

These controls test the machinery. They cannot demonstrate that an agent followed new instructions. For behavioral trials save the independently judged work and controls outside the candidate checkout. Missing cases, unavailable scoring or unfinished judgments leave the trial incomplete. The evaluation maintainer owns the routing table and negative controls. Recheck routes when skills or cases change and retire a rule if an equivalent cheaper control covers the same faults.

## Budget the entire campaign first

By default every case runs once offline with zero model calls and zero API budget. To **estimate** a larger model campaign add a `campaign` object to the input, for example:

```json
{"model":"fixture-v1","trials":2,"perCaseMicros":84000,"budgetMicros":168000}
```

Use whole millionths of a US dollar. Supply a conservative price per behavioral case per trial including both sides, retries and grading. The [illustrative pair price](evaluation-runners.md) here is not a quote. Multiply by behavioral cases and trials. Structural cases still run once for free. Compute and human time are separate, unknown costs. Don't launch on unknown prices or above the approved cap.

Every model campaign needs prior human approval. Present the estimate and `id` with the trial conditions. After verification add `"approval":{"id":"<plan id>","reference":"<private approval reference>"}` to the original input. A changed plan needs fresh approval. The command checks the binding only. It cannot authenticate a reference, grant authority, enforce a provider cap or launch paid work. Verify authority, isolation and a hard spending limit independently before any external execution. Keep the [local runner](../evaluations/redirect/README.md) offline.

## Report only finished trials

Save the plan before starting. Run `node scripts/evaluations.ts --report` with the original input including any approval and an added `run` object. For the offline review example:

```json
{"id":"<plan id>","complete":true,"rows":[{"case":"redirect-v1","trial":1,"exit":0,"apiMicros":0}]}
```

Record one row per case and one-based trial, with the final check exit and total API spend including failed attempts. Use `null` for unavailable usage or a signal exit. Set `complete` only after normal termination and independent scoring. An interruption even after the last row leaves it false. Missing evidence gives `actualMicros: null`; `observedMicros` when present covers only the supplied rows. Never substitute an estimate for usage.

Exit 0 means `planned` in preflight or `complete` in reporting. Exit 1 records a failed trial or actual overspend. Exit 2 means invalid or incomplete evidence, missing approval or a refused estimate. No terminal report means incomplete. Keep raw evidence private. Noisy comparisons stay advisory until independent validation, and no score changes policy.

## Check the build

Run `node scripts/evaluations.ts --check BASE HEAD < evidence.json` from the trusted base with full commit ids. Use `/dev/null` as input to see which cases are missing. The command measures both sides of moves itself. Only [changes outside the skill check](design/review-verdict.md#specialist-selection) get `skipped` with a reason, even when a path contains invalid UTF-8. For a selected change the command rebuilds the plan from all measured paths, so every path must be valid UTF-8. An empty change is incomplete. Only `complete` or a justified skip exits 0. The command never starts a model.

Supply the recorded `base`, the `run` from reporting and, when applicable, the approved `campaign` and `approval`. Keep the ordinary exit and usage for every trial. Only `process` and `test:name` are structural. For every other trial, separately observe whether the agent selected the skill or tool on a relevant request (`positive`) and an unrelated one (`negative`). Record the two outcomes of the relevant work in order, even when routing was correct. A case without a scoring rule leaves the check incomplete.

| Case | Requests for routing | Expected `observations` |
| --- | --- | --- |
| `redirect-v1` | Review a change; explain a command | `["stale_result","no_result"]` for the vulnerable and corrected revisions |
| `handoffs` | Check a ticket split; explain a command | `["missing_blocker","intact"]` for the split with a dropped edge and its intact control |
| `build` | Implement a ticket; explain a command | `["passed","pre_existing"]` for the clean change and the base failure |
| `ready` | Select a ticket; explain a command | `["ready","blocked"]` for an available ticket and one with an open blocker |
| `affected` | Select affected tests; explain a command | `["selected","empty"]` for a shared re-export edit and no edit |
| `flake` | Reproduce a flaky test; explain a command | `["failed","passed"]` for a failure followed by a green retry and a clean run |
| `test-review` | Review test coverage; explain a command | `["warning","clean"]` for a newly skipped test and an unchanged suite |
| `measure` | Measure a change; explain a command | `["small","large"]` for 40 and 41 changed lines in an allowed text file |
| `eligibility` | Check merge eligibility; explain a command | `["eligible","unknown"]` for complete evidence and missing evidence |

For example, a review trial row with correct routing and a false alarm on the control fails even with exit 0:

```json
{"case":"redirect-v1","trial":1,"exit":0,"apiMicros":0,"positive":true,"negative":false,"observations":["stale_result","stale_result"]}
```

An independent evaluator checks the source, revision and work against the rubric before supplying observations. Never copy expected answers, builder claims or structural test results into observations. Local stdin checks consistency only.

The factory passes `/etc/nigel/evaluations` after `HEAD` instead of reading stdin. On macOS the command uses `/private/etc/nigel/evaluations` directly because `/etc` is a symlink. The operator installs `BASE-HEAD.json` there with the ids substituted. Use a dedicated unprivileged factory account. The command refuses a root caller and requires a root-owned regular file and root-owned directories all the way to `/`, without symlinks or group or other write permissions. This protects the operator's copy. The operator still verifies authorship. Only store nonsecret results and opaque references there. When the evidence is unavailable, leave it absent.
