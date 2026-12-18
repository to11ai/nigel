# Review source pilot

**Manual excerpts recovered all four decisive lines outside the patches. Reading suggestions in order recovered none at the same 2,048-byte limit.** The selection used prior knowledge of both faults. This measures what fits, not whether a reviewer would find it. Keep the current review policy and both commercial reviewers.

The [pilot](https://github.com/to11ai/nigel/issues/903) is incomplete. Neither Claude Code nor Codex had confirmed trial authorization and included subscription capacity. No independent sessions ran. Unique supported findings, unexpected defects, misses, false alarms, severity, investigation and repair effort, latency, retries, usage and charges for **each real reviewer and each mode are unknown**. No held-out material was opened. The [local runner](../../docs/design/review-verdict.md) supports patch alone and the combined view. Suggestions alone and exploration alone here are offline projections, unsupported as separate live modes.

## Two public faults, two narrow controls

Share these development IDs, [full pins and overlays](compare.ts) and output rows with [context](https://github.com/to11ai/nigel/issues/447) and [model](https://github.com/to11ai/nigel/issues/448) comparisons. Identify a snapshot by case, base, head, focused path and candidate file SHA-256, never by head alone. Both pairs come from recent CLI fixes chosen for known outcomes. They cover different root causes in one subsystem, with no random sampling or basis for population estimates. Exclude these families, derived variants and the public redirect pair from qualification. Reserve independent unpublished families outside the checkout for that purpose.

Each comparison takes just one file's diff against its parent (second parent for the merge). Other candidate files come from the pre-fix head. The synthetic control changes one line there without changing imports or line numbers. It is clean only for the stated requirement. Neither pair reads a later fix. These are focused source comparisons, not verdicts on whole PRs.

| Case and requirement | Evidence outside the patch | Independent scoring key |
| --- | --- | --- |
| `quote-v1`: equal body lines should wrap alike | [show.ts:134 and 197](https://github.com/to11ai/nigel/blob/f2ab49274079335a4f25d00bd77c8f2e66c2a5c3/packages/engine/src/cli/show.ts#L134-L197) pass the renderer to `map` and use it for the body. Unlike the list's explicit offset, the index is accidental. | At eight columns the second `aaaa` wraps because `render.ts:25` takes the index as an offset. Ignoring it for three-argument calls keeps both lines aligned. |
| `stage-v1`: replacement must retain its staged file until the link completes | [download.ts:263 and 266](https://github.com/to11ai/nigel/blob/cdb9f2a5547f750a469f9f2dac17446cdaea6987/packages/engine/src/cli/download.ts#L263-L266) bind the disposable directory and derive the path. | Returning the promise at line 307 permits disposal before the delayed link at 201. Awaiting replacement keeps the path available like the sibling create path at 309. |

Credit the causal trace once per defective snapshot, including equivalent examples. A bare mention of `map` or timing is insufficient. A claim of that fault on the control is noise. Judge other supported defects separately. The executable probes distinguished both faults and both controls (two scripted hits, zero misses and zero control alarms). They run **outside** the source modes. The second uses a delayed stand-in for replacement and a disposal marker, not a filesystem failure rate.

## A path hint contains no lines

The [existing graph](../../scripts/review-source.ts) returns paths. For the small comparison charge their JSON bytes, then take complete lines from those files in order up to the first overflow. Compare against hand-picked symbol, sibling and test ranges. Both pay UTF-8 bytes for `path:start` headers and newlines. The patch is common and excluded. Noise counts every extra source line outside the two-line key, including useful supporting lines. It does not count path headers as source.

| Pair (defective / control where different) | Ranked bytes, noise | Manual bytes, noise | Evidence displaced in ranked order |
| --- | --- | --- | --- |
| Quote | 1,991, 43 | 1,210, 25 | `answer.ts` fills the prefix before sixth-ranked `show.ts`; both lines lost. |
| Stage | 2,036, 53 | 747 / 753, 16 | `run.ts` fills the prefix. The changed file's unchanged scope is absent from caller hints entirely. |

Under a separate fixed 32,768-byte supplemental limit, replay the same directed candidate reads (`show.ts`, `list.ts` or `download.ts`) with and without hints. The reads are an informed upper bound on recovery, not autonomous discovery. No calls, models or effort settings vary. Numbers are additional bytes, not serialized model inputs.

| Pair | Patch alone | Suggestions | Exploration | Both |
| --- | ---: | ---: | ---: | ---: |
| Quote, 705 / 744 patch bytes | 0 | 517 | 13,332 | 13,849 |
| Stage, 3,961 / 3,967 patch bytes | 0 | 338 | 10,697 / 10,703 | 11,035 / 11,041 |
| Decisive lines per snapshot | 0/2 | 0/2 | 2/2 | 2/2 |
| Quote / stage reads | 0 / 0 | 0 / 0 | 2 / 1 | 2 / 1 |
| Quote / stage extra lines | 0 / 0 | 0 / 0 | 390 / 360 | 390 / 360 |

For a blind comparison give a fresh read-only session only one opaque input, its requirement, focused patch and permitted source view. Keep the checkout, history, labels, keys, later fixes, original discussion and all other results outside it. Never expose this directory or use an unrestricted current checkout as the candidate. Vary order across repeats and freeze the exact client, model, effort, role, instructions, time, byte and request limits within each block. Record every attempt, including failures. Require separate authorization, capacity and isolation checks first.

## Rescore offline

Run from a full clone on an offline machine without credentials. Use only the trusted pins. The comparison runs historical snippets with an empty environment and Node permissions; these are not an isolation boundary. Linux x64, Node 26.13.1: 0.898 seconds wall for four observations including startup. Both exports matched byte for byte on repeat. No retries, model calls, model tokens or incremental API charges for these scripts. Compute price and human time are unknown.

```bash
set -euo pipefail
for n in 1 2; do
  node evaluations/review/compare.ts > "views$n.jsonl"
  node evaluations/review/score.ts < evaluations/review/costs.json > "cost$n.json"
done
cmp views1.jsonl views2.jsonl
cmp cost1.json cost2.json
node --input-type=module - <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
const rows = readFileSync('views1.jsonl','utf8').trim().split('\n').map(s => JSON.parse(s))
assert.deepEqual(rows.map(r => [r.case,r.control,r.observation]), [
  ['quote-v1',false,'wrapped'], ['quote-v1',true,'aligned'],
  ['stage-v1',false,'disposed'], ['stage-v1',true,'available']
])
for (const r of rows) {
  const key = r.case === 'quote-v1' ? [134,197] : [263,266]
  for (const view of [r.manual,r.exploration,r.both]) assert.deepEqual(view.recovered,key)
  for (const view of [r.ranked,r.patch,r.suggestions]) assert.deepEqual(view.missing,key)
}
JS
node --test scripts/review-pilot.test.ts
```

## False alarms cost work even without edits

The [ledger](costs.json) is synthetic throughout, including reviewer labels and references. It exercises the [cost rules](https://github.com/to11ai/nigel/issues/903) without creating work on real PRs. The scorer consumes adjudications, never infers truth from silence, edits or reversals. For real evidence an independent judge must check each claim against the original requirement and pinned revision, blinded to source where possible. Link only sanitized evidence, response reasons, attributable hunks and merge state. Keep initial verdict cost and latency in the baseline. A blind replay without a response supplies no downstream measurements.

One ledger ID joins a PR, revision and root to one non-overlapping response, including its runs and CI. Multiple reviewers can reference it. Never sum reviewer columns. Exclude unrelated hunks and count a shared job or investigation once; if it also addresses real work and cannot be separated, mark it shared. The fixture requires a known disposition for attributed changes. It counts original unnecessary churn, not the inverse diff again. Regression evidence is separate from size.

| Synthetic scope | Unique alarms | Dismissals | Unnecessary edits | Unattributed |
| --- | ---: | ---: | ---: | ---: |
| nigel | 3 | 1 | 2 | 0 |
| Greptile | 1 | 0 | 1 | 0 |
| Bugbot | 2 | 0 | 1 | 1 |
| Combined | 4 | 1 | 2 | 1 |

Six false reports collapse to four roots. One valid repair, duplicate, optional improvement and unresolved claim contribute no additional cost. Two PRs changed: one reverted file (+5/−2, one verified regression) and two retained files (+3/−1). Known subtotals cover three of four roots each: 12 human minutes, two extra CI runs, 10 runner minutes and 21 minutes added delay. Never add those clocks together.

Model A investigation and reply used 150 input **including** 40 cached, 15 output, three subscription units and zero billed microdollars across two of three attempts (one failure, one retry, one mixed attempt excluded). Model B input/cached/output: edit 30/0/6, verification and re-review 70/12/7, cleanup 20/2/4. Each covers one of one attempts; subscription and charges unknown for all three. `known/total` counts receipts or roots per metric. `sum` is only the covered subtotal, null with no evidence. No vendor conclusion follows from these examples.
