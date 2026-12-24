# Measuring a pushed change (0.1)

To find out which reviews a pushed change needs in nigel's [issue process](../roadmap.md#01-nigel-builds-nigel), use a fresh checkout of the recorded base. Fetch the pushed commit there without checking it out. Never start the script from the candidate: it could change the rules that judge it.

Run `node scripts/measure.ts <base> <head>` with both full commit ids, as the `measure` action does. The command checks its own source against the base and reads the [rules](../../scripts/measure.json) from that commit. Missing inputs, an unavailable commit or no unique merge base stop the command without a report.

Git compares the merge base with the pushed head, using the merge base's attributes (`git --attr-source`) without external diffs or text conversion. The command pins the Myers algorithm and Git's default large-file threshold of 512 MiB so local choices of either cannot change the counts. A rename counts as deletion and addition. The JSON report names all three commits, the paths, additions, deletions, `small` and `security`. Counts of `null` mean Git could not count that path. Totals sum the counts Git supplied.

The command reads Git's output one record at a time. When a path is not valid UTF-8, `path` shows replacement characters and `pathHex` gives the exact bytes of the whole path. Such a change is never small. **Why.** Different paths can have the same displayed name.

An empty component, `.`, `..` or `.git` in any case makes a path sensitive before the rules apply. This check treats both slash and backslash as separators. **Why.** A reader of the report could resolve such a name outside the directory the rules matched.

The rules match exact paths, directory prefixes ending in `/` and sensitive file names at any depth. A nonempty change is small only within the inclusive line limit, with every path allowed, no sensitive path and only countable regular files. A zero byte anywhere on either side rules it out, even beyond the part Git samples. A sensitive path calls for security review regardless of the line count.

The report selects [specialist reviews and skill evaluation](../design/review-verdict.md#specialist-selection) in `specialists` and `evaluateSkills` from the same diff as the counts. The command tries to produce the complete text patch for [factory review](../design/review-verdict.md#factory-review-inputs-01-alpha) and records whether it succeeded in `patchAvailable`. A path with `null` counts makes the whole patch unavailable, even when the merge base's attributes mark plain text as binary.
