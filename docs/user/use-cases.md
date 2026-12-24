---
title: Video and budget approvals
description: Try two release decisions in a working content production project. Compare the video review with a proposed budget rule for captions.
---

Your team needs to approve a video and a quote for captions. What exactly does each approval cover? For the video, it’s a pair of files. For the quote, it’s an amount and what you’ll get for it.

## Marketing and content: video production

**Run this example locally.** The [video project](./review-a-video.md) makes a short video from a one-word brief. A good preview doesn’t mean the full cut is ready to send. The [project definition](https://github.com/to11ai/nigel/blob/07572c9a6efff85a5685cc1728d8b8495ec5d187/examples/content-factory/project.yaml#L105-L118) makes delivery depend on a separate [release approval](./learn/processes.md#decisions-and-approvals).

Use a fresh, trusted checkout with Node.js, pnpm, FFmpeg and FFprobe. The commands run as your operating system user and can access your files and credentials. You don’t need a model login.

Follow the [local walkthrough](https://github.com/to11ai/nigel/blob/07572c9a6efff85a5685cc1728d8b8495ec5d187/docs/content-factory.md) to create two tasks with the same `sunset` brief. For each review, use the digest shown for that request and a new download directory. Approve the first preview in both tasks, then change just the release decision:

1. **Approve the release.** Compare each delivered file with the copy you reviewed. Both comparisons should match byte for byte. Delivery doesn’t publish the video.
2. **Reject the release.** In the release command, replace `approve` with `reject`. Instead of downloading the delivery, inspect the new preview. It fades in from black. Check the [task history](./learn/processes.md#history-and-accountability): creative review opens again and delivery hasn’t started.

## Finance and procurement: budget approvals

**This is a design example, not a runnable project.** Suppose a quote for captions needs review at 500 US dollars or more. Record the purpose and amount together as the first stage’s [result](./learn/processes.md#results-and-artifacts). Use the amount to decide [when to ask for approval](./learn/processes.md#conditions-and-exceptions), but ask the reviewer to approve the whole request.

- **At $499**, skip review and prepare the paperwork. A skipped review isn’t an approval.
- **At $500**, wait. Approval lets the paperwork go ahead. Rejection stops it and leaves the task needing a decision. Unlike the video project, this design has no automatic round of revisions.

A simulation can check which steps run. It can’t authorise spending, move money or grant access. On a [single local account](./learn/processes.md#history-and-accountability), the requester can also approve the request. Keep those permissions in your finance system.
