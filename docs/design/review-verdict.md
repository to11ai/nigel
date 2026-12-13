# Review verdict (0.1)

Local contributors and the software factory run `node scripts/review-verdict.ts < evidence.json` from the trusted base. The command prints one JSON result and writes the same result to `NIGEL_RESULT_FILE` when the [action runner](tasks-and-process.md#the-process) sets it. Exit 0 means the command delivered a verdict. Only `verdict: pass` clears review. **Why.** A failed action inside `build` starts another round, even when a person must decide.

## The caller selects the reviews

The input has two objects, `current` and `reports`. The caller supplies `current` independently of the reviewers:

- `entry` and `round` are the positive build entry and round numbers. `head` and `base` are full lowercase commit ids (40 or 64 hexadecimal digits). `approval` identifies the immutable set of approved requirements, including the original criteria and constraints even when there is no plan.
- `requirements` lists the distinct ids of those requirements and cannot be empty. Optional `deferrals` lists authorized exceptions, each with a requirement `id`, `authority` and `owner`, at most once per requirement.
- `securityRequired` is a boolean. `reports` always needs `standards_review` and `requirements_review`. It needs `security` only when this flag is true. Otherwise the command never reads that report, since a skipped stage can retain an earlier result.

## Version 1 reports

Each report has `version: 1`, `source` equal to its stage name, `status: complete`, the same `entry`, `round`, `head`, `base` and `approval` as `current`, and a `findings` array. Each finding has an `id` unique within its source, `evidence` explaining the failure, `severity` (`critical`, `high`, `medium` or `low`) and `route` (`correct`, `replan` or `ask`). Two sources can use the same id for distinct findings. Votes, recommendations and supplied counts have no effect.

The `requirements_review` report also has a `coverage` array with exactly one entry per approved `id`. Its `status` determines the evidence:

- `met` gives `evidence` of the behaviour.
- `unmet` names a `finding` by id in this report. It must be critical or high.
- `deferred` gives the same `authority` and `owner` as the approved exception.
- `unverified` leaves the review incomplete.

All text fields must be nonblank and contain no zero character. Missing, stale, malformed, incomplete or unavailable required evidence yields `ask` with a `reason` instead of partial counts.

## Only blockers choose the next step

With complete evidence the result gives `counts` for all four severities and a `verdict`. Only critical and high findings block. Among blockers, `ask` takes precedence over `replan`. Both require a person. Only when every blocker calls for `correct` can the builder try again within the approved approach. Without blockers the verdict is `pass`. Medium and low findings still need answers, without forcing a build.
