---
title: How a video reaches approval
description: Follow a two-scene video from a brief through creative review, release approval and delivery. See what happens when a reviewer rejects a cut.
---

An editor needs two decisions: does the video match the brief, and are these the files we can send? The [content project](https://github.com/to11ai/nigel/blob/main/examples/content-factory/project.yaml) makes those decisions separately.

## From a brief to a preview

For a brief of `sunset`, commands generate an orange scene followed by a navy one. A falling tone stands in for narration. FFmpeg joins the scenes. Technical checks verify the media before a person sees the preview. This example needs no AI agent or model login.

## Two decisions before delivery

1. At **creative review**, compare the preview with the brief. Rejecting it sends the cut back for another edit. Approving it opens the release decision.
2. At **release approval**, inspect the full cut and its preview. If you approve, the delivery stage copies those two files. It never renders a replacement.

The delivery stage declares which approval supplies its input:

```yaml
files: [{ approved_by: release }]
```

## What if the reviewer rejects the release?

The next cut goes through creative review again. The example uses preset edits: a straight cut, a fade in, then fades at both ends. It records your note but doesn’t interpret it. After three unsuccessful rounds the task waits for a decision.

To try the [local walkthrough](https://github.com/to11ai/nigel/blob/main/docs/content-factory.md), use a trusted checkout and trusted inputs. The commands run with your local permissions. Both decisions use the same approver role, so this example doesn’t enforce separation between two people.

[Check the task history](./learn/processes.md#history-and-accountability) to see which account approved or rejected each cut.
