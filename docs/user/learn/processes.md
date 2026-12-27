---
title: How a decision changes a task
description: Follow a video release through approval or rejection. See why the same task can return to review and how to check who decided what.
---

Your team can make a video that plays perfectly and still send the wrong cut. How do you make sure you **deliver only the files a reviewer approved for release**?

## Projects and processes

A **project** is a product you build on nigel. The [content project](../review-a-video.md) turns short briefs into videos. Its **process** describes the work and the rules that put it in order. You define that process once and use it for many videos.

A **definition** is the folder of files that describes your project. See the [definition language](../reference/definitions.md) for a complete example you can check offline.

## Tasks and stages

One request for a `sunset` video is a **task**. Making the cut, checking it and delivering it are **stages**, the individual steps of the process. Each stage names the steps it needs first. Delivery has to wait for editing and review to pass, even if the finished video file already exists.

## People, agents and actions

Who can tell whether the cut is ready? An **action** runs a command. Here, a command checks that both the cut and its preview play for two seconds. A person judges whether to release them.

An **agent** is an AI worker you can assign to a stage, for example to draft a script from a brief. This project uses commands and people alone. In either case, nigel applies the rules about what happens next.

## Decisions and approvals

A **gate** is a stage that waits for an answer. Once the preview passes creative review, the `release` gate asks for **approval**. Its **subject** is what you inspect: the exact versions of `cut.mp4` and `preview.mp4` from this edit. Your **decision** is to approve or reject that pair. A new cut needs its own approval even if the filenames stay the same.

## Conditions and exceptions

A **condition** is a yes-or-no test that nigel applies to recorded facts. For example, you could run an extra check only on revised cuts. You don’t need a custom condition to enforce the release rule. An approval gate passes only when the reviewer approves.

To handle rejection, the project groups editing and review in a **loop**. Each pass through those stages is a **round**. Suppose the preview passes creative review in the first round. At release review in that round, you have two choices:

| Your decision | What you see next |
| --- | --- |
| Approve | The loop passes. Delivery copies the approved pair and the task finishes. |
| Reject | The same task enters another round. A new preview awaits creative review. Nothing goes to delivery. |

Creative review and release review share the same three rounds. A rejection at either gate in the third round means the task **needs a decision**. There’s no open gate to answer now. The owner must decide how to proceed.

## Results and artifacts

A **result** is a value a stage returns. The release result tells you whether the reviewer approved or rejected the cut. An **artifact** is something attached to the task, such as a file. Look for `delivery/cut.mp4` and `delivery/preview.mp4` to see what the delivery stage actually produced. It doesn’t send anything to a customer.

## History and accountability

The task’s **thread** is its history in order. Each **event** records what happened and who caused it. To check a release, follow the [local walkthrough](https://github.com/to11ai/nigel/blob/main/docs/content-factory.md) through a release decision. With nigel still running and `id` set to your task ID, read the thread:

```sh
nigel task tail "$id" --from-start --json
```

1. Find a `gate.answered` event where `payload.gate` is `release`. Read `actor.name` for the account and `payload.state` for `approved` or `rejected`.
2. Find the `gate.opened` event with the same `payload.digest`. This value identifies the exact request, even if the gate opened several times.
3. Match each value in `payload.files` to the `cursor` of an earlier `artifact.added` event. Its `payload.path` gives the filename. The cursor identifies the version.

On a local machine, nigel attributes answers to the operating system account that started nigel. The record can’t distinguish people sharing that account or prove that anyone watched the video.

To check a release from your own application, [read the same events over HTTP](../reference/http.md#get-tasksidevents).
