# Evaluation runners for redirect v1

**Keep the local replay and save its two observations together.** It distinguishes superseded work from the clean control in about ten seconds after provisioning. Neither Inspect AI nor Harbor removes the need for that independent check. Their extra machinery buys little for one public pair.

This [#442](https://github.com/to11ai/nigel/issues/442) comparison applies [#390](https://github.com/to11ai/nigel/issues/390) to development work outside the engine. It approves no tool, hosted service, spending or live write access.

## The same probe distinguishes both revisions

At [the measured checkout](https://github.com/to11ai/nigel/tree/a813c3485a7cc98039ddd28f76f48404b1fa2b97/evaluations/redirect), follow the [case instructions](../evaluations/redirect/README.md) in a full clone. After the frozen install, run `time bash evaluations/redirect/replay.sh` three times. Each call creates two fresh archives, installs offline and runs [one probe](../evaluations/redirect/observe.ts) with embedded PostgreSQL. The [normal CI job](https://github.com/to11ai/nigel/blob/a813c3485a7cc98039ddd28f76f48404b1fa2b97/.github/workflows/check.yml) [passed](https://github.com/to11ai/nigel/actions/runs/49164520784) but runs `pnpm check`, not this historical comparison. Doing nothing adds zero time and yields no paired verdict. Missing evidence cannot count as a clean review.

| Linux x86-64, 4 CPUs, Node 26.13.1, pnpm 11.29.0 | Before, Vitest | Control, Vitest | Whole pair, wall |
| --- | ---: | ---: | ---: |
| First after provisioning | 2.53 s | 2.37 s | 12.479 s |
| Repeat | 2.28 s | 2.36 s | 9.381 s |
| Repeat | 2.31 s | 2.34 s | 9.362 s |

The first run starts with a populated package store, not a cold machine. The pair includes archive, install and startup costs. Budget about 6.2 runner seconds per revision first and 4.7 warm, amortized in fixed order. The three pairs cost 31.222 runner seconds, zero model calls, zero model tokens and $0 in API charges. Compute pricing and human review time are unknown.

The probe confirms delivery before reporting success without resubmission. It checks the actual end event, including the old plan on success. Against the [owner's intent and historical contracts](../evaluations/redirect/README.md#what-counts-as-a-finding), each pair gave one true positive and one true negative, no misses or false alarms. The original behavior met the old contract. Repeats test reproducibility, not six independent examples or a model's review accuracy.

## The verdict survives without a provider

For the current runner use the [saved pair and standalone scorer](../evaluations/redirect/README.md#save-and-rescore-a-controlled-pair). The text comparison here uses the [original script](https://github.com/to11ai/nigel/blob/a813c3485a7cc98039ddd28f76f48404b1fa2b97/evaluations/redirect/replay.sh) at the measured checkout above, both Git objects and the provisioned lockfile inputs. Save these observed rows as `reference` outside any reviewer workspace:

```text
e14ac5a43fead628d1a4bd2f6993ff88aac56be4: stale_result
bdaaa09879da06f7288610356db7584d8087be71: no_result
```

```bash
set -euo pipefail
bash evaluations/redirect/replay.sh > replay.log
awk '/^[0-9a-f]+: / {print $1,$2}' replay.log > observed
cmp reference observed
```

Both repeats matched the first export byte for byte. In separate copies, replacing either label with the other or dropping the control made `cmp` exit 1. A failed replay is incomplete even if its log contains both lines. The rows identify engine outcomes, not the quality of a written review. Score a review separately against the trace rubric. A pending refusal alone misses the defect. A stale-success claim on the control wastes a review investigation. A person judges equivalent traces and disagreements.

For a review trial keep the sanitized finding and score with the case and scorer revisions, input selection, instructions, skills, harness, tools, model versions, effort, limits, order, attempts, errors, elapsed time and usage. Mark absent usage unknown. Here Bash 5.2.37 ran the fixed probe with Vitest 5.1.2. No reviewer, skills or model participated in the replay. Do not retain raw conversations or depend on a remote run ID.

## What the two runners add

These are source and CI comparisons. Neither Python stack was installed or timed here. In both, use one opaque ID per revision and score against the same external observations. A generic pass flag loses the difference between a successful replay and a successful task.

- **Local.** The [script](../evaluations/redirect/replay.sh) compares text and exits on mismatch. TypeScript checks the probe's API use when typechecked, not the shell labels. The [reviewer instructions](../evaluations/redirect/README.md#agent-input) separate the seven filtered files and question from the answers. Temporary archives isolate files, not processes or authority. Run only trusted code there.
- **Inspect AI.** A [Docker sample](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/src/inspect_ai/util/_sandbox/docker/docker.py#L198-L228) can start a Compose project. The [task loop](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/src/inspect_ai/_eval/task/run.py#L1968-L1976) puts the target in state and [passes it to scoring](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/src/inspect_ai/_eval/task/run.py#L3810-L3834). Leave it empty and join the finding to the answer outside the solver. Copy [typed sample scores, errors and usage](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/src/inspect_ai/log/_log.py#L470-L590) and [task version, revision and packages](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/src/inspect_ai/log/_log.py#L1172-L1258) into local records. Require the historical SHA separately. The full log can contain answers and messages.
- **Harbor.** Send only the finding as an artifact to a [separate verifier environment](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/src/harbor/trial/trial.py#L1049-L1096). The [verifier](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/src/harbor/verifier/verifier.py#L207-L310) can upload tests and reads reward files there. Running tests in a shared environment would expose them there. Keep both labels alongside any reward. Extract the task checksum, agent version, configuration identity and exceptions from the [typed trial result](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/src/harbor/models/trial/result.py#L75-L149) [written as JSON](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/src/harbor/trial/trial.py#L678). A checksum alone identifies neither the engine revision nor the verdict.

For all three, a reviewer needs a fresh offline, credential-free environment with only read-only inputs, no history, tests, labels, sibling case or answer mounts. Verify those restrictions separately. In particular, [Harbor's Docker fallback](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/src/harbor/environments/docker/docker.py#L235-L239) selects public networking. Filtering a public case cannot make it withheld. Keep genuine validation cases and keys outside the evaluated checkout from the start.

## Upstream CI exercises different boundaries

| Peer and extra runtime | Evidence at the source pin | Maintenance for nigel |
| --- | --- | --- |
| Inspect, [Python ≥3.11](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/pyproject.toml#L166) | [Conditional pytest](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/.github/workflows/build.yml#L289-L331) ran on 3.11 and 3.14 in [Build](https://github.com/UKGovernmentBEIS/inspect_ai/actions/runs/49050935960). Slow tests skipped. | [Agent guidance](https://github.com/UKGovernmentBEIS/inspect_ai/blob/b0a495330a9284fb6a43ef1924a3351f98c99f13/AGENTS.md) distinguishes opt-in checks. Maintain solver input filtering, log conversion and sandbox configuration. |
| Harbor, [Python ≥3.12](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/pyproject.toml#L9) | [Runtime pytest in a VM](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/.github/workflows/pytest.yml#L188-L200) passed for agents and Docker and Podman networking in [Python Tests](https://github.com/harbor-framework/harbor/actions/runs/49015058381). | [Agent guidance](https://github.com/harbor-framework/harbor/blob/956fcb575dcc0cc21810c18445f68f38a4efb22a/AGENTS.md) describes the framework. Maintain images, artifact transfer and reward conversion. |

Neither run establishes redirect accuracy or isolation here. On 13 December 2026 the GitHub APIs reported 3,523 [Inspect](https://api.github.com/repos/UKGovernmentBEIS/inspect_ai) and 7,998 [Harbor](https://api.github.com/repos/harbor-framework/harbor) stars. These changing counts suggest visibility, not installed use or model familiarity. Only the local path already ships with this project.

For either peer, retaining local scoring costs the same estimated 4.7 warm seconds per revision plus unmeasured startup, transfer and conversion. Deterministic scoring needs no model. The supplied files total 42,875 and 42,565 bytes respectively (sum `wc -c` over the [filtered inputs](../evaluations/redirect/README.md#agent-input)). For a hypothetical one-call review at 16,000 input and 1,000 output tokens and assumed $2 and $10 per million respectively, allow $0.042 per revision, $0.084 per pair before retries. These are illustrative assumptions, not token measurements, quotes or spending authority. Count extra prompts, failed attempts, adjudication and repairs before comparing cost per correct result.

The evaluation maintainer owns the pins, probe and rubric. Keep the manual comparison while it catches both outcomes without another runtime or required CI job. Revisit quarterly or when repeated trial bookkeeping (Inspect) or isolated artifact grading (Harbor) dominates human work. Replace the manual step only after a separately approved comparison preserves the negative controls and export, reduces intervention and time to integration, and accounts for total cost. Retire any adapter that loses those guarantees.
