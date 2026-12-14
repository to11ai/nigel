# CLI style guide

From 0.1-alpha, all nigel commands share one style. The reference is the [Vercel CLI](https://github.com/vercel/vercel/tree/155eacfa16840e68ae54bc50ee72fc8e16733857/packages/cli/src/util/output). Use its compact lines, restrained colour and indentation. Use [nigel's terms](../../GLOSSARY.md) for what happened.

## People and coding agents read the same text

Default to concise text. In alpha, nigel checks whether it has a terminal and never tries to identify a coding agent. A pipe gets plain text without colour or animation. A command in CI never prompts. A script can request [structured output](implementation.md#api-and-cli) in any environment.

**Why.** A person reading `nigel task tail api#42 | less` wants to read the thread. The pipe alone says nothing about who reads it.

## Help and usage

Group available commands by what the person wants to do. List only commands the installed release can run. Give each command a short purpose, usage, arguments, options, defaults and examples. Explain unusual exit codes where they apply, especially for `task wait`.

On a usage error, show the relevant command's syntax and an example. Suggest a close match for an unknown command or option within the current group. Never run the suggestion. See [help and arguments](implementation.md#help-and-arguments-in-01-alpha) for the shared flags and structured format.

## Keep the terminal usable between commands

Use standalone commands that leave their results in scrollback. In alpha there is no full-screen interface. `task tail` shows what happened in the language of the work. Keep the time, event type and cursor visible but secondary. It reads no input. Ctrl+C stops watching and leaves the task alone.

Guide a person through task creation, open questions and approval review. Keep a complete command form for each operation. Ask only when both standard input and standard output are terminals, outside CI and JSON mode. Report invalid arguments as usage errors rather than starting a conversation.

All commands use the same rendering code from alpha. Test representative output with and without colour, at narrow and wide widths, and through a pipe. Check that JSON preserves the same facts.

## Confirm the requested action

Use `(Y/n)` for guided creation and for interactive confirmation after the person invokes `approve` or `reject` and sees the subject. Name the action. Enter, `y` or `yes` confirms it. `n`, `no`, Ctrl+C or end of input sends nothing. Ask again on any other input. The default applies only to a confirmation, never to an unanswered question or a missing digest outside a terminal.

```text
? Create task in api? (Y/n)
✓ Created api#42
```

The engine assigns the task number during creation. For an existing task, name the gate and task in the prompt: `? Approve plan_approval for api#42? (Y/n)` or `? Reject plan_approval for api#42? (Y/n)`. Submit only the digest of the opening shown.

Use `(Y/n)` to confirm a redirect or a separate offer to save a refused redirect as a comment. Cancellation is irreversible. Ask `? Cancel task api#42? (y/N)` and leave the task alone on Enter. Use the same default for a retry that might repeat an external effect. `--yes` confirms only the requested redirect, cancellation or retry. It never authorises a gate decision.

## Put the result first

Start with the outcome and what it applies to. Indent supporting details by two spaces. Use the same labels for the same facts across commands. For example, `nigel test` shows where a case first took a different path:

```text
fail: review a change
  path differs at entry 2
  expected: plan, review
  actual: plan, implement
```

Keep labels short. Use the terminal's normal text for the result and reserve emphasis for what a person needs to notice. A reader who sees no colour must still be able to tell a failure from a warning and a warning from a request for input.

Keep routine replies and activity compact. Use a compact table for task lists. Leave a blank line between sections when inspecting a task, answering a question, reviewing an approval or recovering from a failure. Omit banners, decorative boxes and rules. Show the name and version in `--help`, `--version` and startup output where useful. Do not repeat them on every invocation.

## Use the terminal's palette

Use the terminal's own colours so the reader's theme applies. Disable colour for a nonempty `NO_COLOR`, in CI or with `--no-color`. Use ASCII marks for `TERM=dumb` and the C and POSIX locales. A dumb terminal also gets no colour. Use bold for headings and important labels, dim text for timestamps, cursors, event types and secondary hints, and cyan for commands and actionable references. Use these marks for nigel's messages, with plain ASCII alternatives where needed. Use no emoji.

| Meaning | Mark | ASCII | Colour | Example |
| --- | --- | --- | --- | --- |
| Information | `>` | `>` | Default | `> Created api#42` |
| Success | `✓` | `OK` | Green | `✓ Applied api · version 12 [1.2s]` |
| Prompt | `?` | `?` | Cyan | `? Answer:` |
| Attention | `!` | `!` | Yellow | `! Approval required` |
| Error | `✗` | `Error:` | Red | `✗ Check failed` |

## Show units for people

Use local time (`14:32:01`), readable durations (`12m 34s`), decimal file sizes (`4.2 KB` for 4,200 bytes), grouped counts (`32,418` tokens) and dollar amounts (`$0.84`). Write `Unknown` for a missing measurement. Keep the original precision, timestamps and representation of missing data in JSON.

## Replace only temporary progress

Use a subtle spinner only while a person waits at a terminal without useful output, such as while connecting. Replace it with a permanent result when the operation ends. Never rewrite an event in `task tail`. Omit spinners in pipes, CI and JSON mode.

For a slow download at an interactive terminal, show transferred bytes and, when the total is known, the percentage. Replace the progress line with the final result. Skip it for quick transfers, pipes, CI and JSON output.

## Say who can act next

When work stops, give the reason, who can act and the commands available to them. Give the same information in text and JSON. Distinguish a command that failed from a task waiting for a person. For example, `task show` can succeed while the task waits for an approver. Direct the approver to the exact subject before offering a decision.

Show the verdict of a check and the command's exit code. Distinguish a check that ran and failed from a run that ended without a result. When the process handles a failed check itself, say what it does next. Do not suggest that the person retry work already in progress.

For an actionable failure, start with what failed. Give the reason in plain language, the next action when one exists, then the stable error or reason code. Suggest only commands available in this release. If cancellation is the only option, say so. Keep stack traces and transport details out of ordinary output. Preserve relevant structured diagnostics in JSON.

## Keep nigel's words distinct from a run's output

In normal text output, name the source before quoting an agent, a command or an outside system. Prefix each line of the quotation with two spaces, `│` and a space. Use `|` in ASCII. Keep that gutter on continuation lines when wrapping. Only nigel writes a prompt or suggests a command outside it. Never shorten an approval subject to fit the terminal.

```text
> Command output · pnpm test

  │ Expected 3000, received 8080.
  │ ? Approve this? Type yes:
```

**Why.** A command can print `Approve this?` in ordinary text. Replacing control characters alone does not tell the reader who asked.

## Keep presentation out of data

Apply terminal styles only to human output. Leave JSON and downloaded file bytes free of labels, colour and progress indicators. The [API and CLI](implementation.md#api-and-cli) define safe text and the data a command returns. The [command list](implementation.md#commands-in-01) defines invocation and exit codes.
