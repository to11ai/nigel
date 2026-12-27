---
title: Definition language
description: Write a v1 process, check its stages and gates, and fix validation errors. Test a revised quote without a model or a server.
---

How do you make sure a revised quote gets a fresh [approval](../learn/processes.md#decisions-and-approvals)? Put the quote and the decision in the same loop. If you already have a definition, look up the [stage keys](#stages) or [fix a validation error](#validation-errors).

## Complete example

[Install nigel](../first-task.md) and run it as a non-root user. In a new folder called `quotes`, save these two files. The first defines the [process](../learn/processes.md#projects-and-processes). The second simulates the answers. Neither command below contacts a supplier, spends money or needs a model login.

**`quotes/project.yaml`**

```yaml
schema: v1
name: quotes
process:
  start: review
  stages:
    review:
      loop:
        max: 2
        stages:
          quote:
            signal: {}
            passes: result.payload.total > 0
          approve:
            needs: quote
            approval: { who: approver, subject: task.results.quote.payload }
```

**`quotes/tests/revised.yaml`**

```yaml
task: { title: Order paper }
gates:
  quote:
    - { payload: { total: 600 } }
    - { payload: { total: 520 } }
  approve: [reject, approve]
expect:
  path: [review, quote, approve, quote, approve]
  state: finished
```

Run these commands from the **parent** of `quotes`:

```sh
nigel validate quotes --json
nigel test quotes --json
```

Expect `ok: true` and two gates, then `passed: 1`. In `actual.path`, `review` appears once but `approve` appears twice. The rejection ends the first round. The second decision covers the quote for 520, not the one for 600.

## Project file

Every [definition](../learn/processes.md#projects-and-processes) needs `project.yaml`. Add other files only as needed. Refer to them by name, without the folder or extension. Project and file names start with a lowercase ASCII letter or digit and can also contain hyphens. Stage names follow a [different rule](#stages).

Use UTF-8 text and one YAML document per file. Don’t use duplicate keys, aliases or tags. Quote text that YAML would treat as a number or boolean. Put an expression in single quotes if it starts with `!`, `[`, `{` or a quote, contains a colon followed by a space or a space followed by `#`, or sits inside a `{ }` map. When in doubt, quote it.

**Inside those single quotes, use double quotes for text**, as in `'"rush" in task.labels'`, and double any apostrophe. YAML reads `''` as one apostrophe, so a comparison with empty text can change meaning, pass validation and skip an approval.

Two more slips can do the same. In text, write a backslash as `\\` and a double quote as `\"`. Don’t put YAML double quotes around such an expression: YAML would remove a backslash. Don’t put a `//` comment in an expression that spans lines: YAML joins the lines, so the comment hides the rest.

Write a duration as a positive whole number without leading zeros followed by `ms`, `s`, `m`, `h` or `d`, such as `45m`.

Dots in the tables show nesting, not literal keys. For a list, they refer to a key in one item. Unless stated otherwise, keys are optional and omitted lists and maps are empty.

| Project key | Value and effect |
| --- | --- |
| `schema` | Choices: `v1`. Required language version. |
| `name` | Required project name. |
| `description` | Text explaining the project. |
| `process` | Required map. |
| `process.start` | Required name of one top-level stage without dependencies. A task starts here unless you select another start. |
| `process.stages` | Required nonempty map of stage names to [stages](#stages). |
| `budget` | Limits for one task, across runs. |
| `budget.duration` | Total active time. No task-wide limit by default. Waiting for a person doesn’t count. |
| `budget.tokens` | Integer. nigel warns and does **not** enforce a token limit. |
| `retention` | Map controlling what remains after a task ends. |
| `retention.stream` | Duration to keep stream events and raw transcripts. Omit to keep them indefinitely. **Applying a new value also covers tasks that have already ended** and can permanently delete their output shortly afterwards. This doesn’t expire process events. |
| `boards` | List of maps. Accepted but ignored with a warning. |
| `boards.connector` | Required connector name per item. |
| `boards.channel` | Channel name or ID as text. |

## Stages

Give each [stage](../learn/processes.md#tasks-and-stages) a unique name across the process, including inside loops. Start with an ASCII letter, then use ASCII letters, digits or `_`. Choose **exactly one** kind: `agent`, `run`, `approval`, `signal` or `loop`. Put other stage keys alongside it, not inside it.

| Stage key | On | Value and effect |
| --- | --- | --- |
| `description` | all | Plain text explaining the work or decision. |
| `needs` | all | One stage name or a list. Wait for all of them to pass or be skipped. Omit for no dependencies. |
| `when` | all | Boolean [condition](#conditions). False skips this entry. Omit to enter unconditionally. |
| `stops` | agent, run, approval, signal | Boolean condition. True stops for a decision even inside a loop. No stop by default. |
| `passes` | agent, run, approval, signal | Additional boolean condition for passing. By default only the stage kind decides. |
| `loop` | loop | Map grouping stages to [repeat together](../learn/processes.md#conditions-and-exceptions). A loop has no result. |
| `loop.stages` | loop | Required nonempty map of stages. Nesting loops is allowed. |
| `loop.max` | loop | Maximum rounds, an integer of at least 1. Default `3`. |

Order the stages after each start with `needs`, not file order. Don’t make cycles, join different starts or leave two stages free to run together. Inside a loop, name only stages in that loop. Outside it, depend on the loop itself. A top-level stage that doesn’t follow from the start runs in that task only if someone moves the task there. Validation can warn about it with `start_by_hand`.

The first stage that doesn’t pass ends the round. A new round starts at the beginning and checks each `when` again. If all stages pass or are skipped, the loop passes. Exhausting a loop, even a nested one, requires a decision. So does needing a sixth automatic entry to the same stage in a task.

### Gates

A [gate](../learn/processes.md#decisions-and-approvals) waits for one answer. The local account holds both roles. Naming a role doesn’t establish independent review. When a gate expires, the task needs a decision, not another round. **A false `when` on a gate skips the question**, and later stages run without an answer.

| Stage key | On | Value and effect |
| --- | --- | --- |
| `approval` | approval | Map asking a person to approve or reject. The result has booleans `approved` and `rejected`. |
| `approval.who` | approval | Choices: `approver`, `owner`. Required role. |
| `approval.subject` | approval | A result or one field: `task.results.<stage>` or `task.results.<stage>.<field>`. The gate must follow that stage. Not an expression. |
| `approval.files` | approval | Nonempty list of [path selectors](#files-and-artifacts). Bind at least one exact file version, alone or alongside an explicit subject. |
| `approval.files.path` | approval | Required path or pattern in a selector map. |
| `approval.files.optional` | approval | Required boolean in that map. True allows this selector to match nothing. |
| `approval.timeout` | approval | Duration, default `7d`. |
| `signal` | signal | Map. Use `{}` to wait for a person to supply any JSON value. Read it as `result.payload`. |
| `signal.who` | signal | Choices: `approver`, `owner`. Default `owner`. |
| `signal.timeout` | signal | Duration, default `7d`. |
| `signal.on` | signal | Event map. nigel warns that the gate still needs a manual answer. |
| `signal.on.connector` | signal | Required connector name in the event map. |
| `signal.on.event` | signal | Required event name in the event map. |

Without `subject` or `files`, an approval needs exactly one stage that has a result. Its entire result becomes the subject. In the [example](#complete-example), the explicit subject selects just the quote payload. A missing or null subject stops the task before the gate opens.

### Conditions

Write [conditions](../learn/processes.md#conditions-and-exceptions) as Common Expression Language (CEL) text and follow the [quoting rules](#project-file). Use comparisons, `!`, `&&`, `||` and `in` to produce a boolean. Plain text such as a prompt isn’t a template.

These are the common operations, not the full set:

- For lists, use `size`, `all`, `exists`, `exists_one`, `filter` and `map`. For example, `result.payload.lines.all(line, line.total > 0)` checks every line and `size(task.labels) == 0` finds a task without labels.
- For text, use `text.startsWith("rush")`, `text.endsWith("rush")`, `text.contains("rush")` or `matches(text, "^rush")`. The pattern in `matches` must be literal text.
- Calculate with `+`, `-`, `*`, `/` and `%`. `%` takes whole numbers only. Don’t mix whole numbers and fractions: validation can miss it, and the task then stops for a decision. Convert first, as in `double(result.payload.total) * 1.1`. Dividing whole numbers drops the remainder. Choose between two values with `condition ? first : second`.

An expression can read only some of the task, depending on its key:

- `when` and the values of `with` can read `task.labels` (list of text), `task.visits.<stage>` (entry count, initially zero) and `task.results.<stage>` (latest result, possibly from an earlier round). Loop visits count entries, not rounds.
- `stops`, `passes`, `url` and `document` can also read `result`, the current stage’s result. Only conditions return booleans here. Variables, links and documents must produce text.
- Guard a result that might be absent with `has(task.results.quote)` before reading it. For a missing field, `result.payload.?total.orValue(0)` supplies a fallback. Presence doesn’t rule out `null`: compare a nullable value with `null` before using it. An optional lookup doesn’t fix a wrong type.

nigel checks `stops` before `passes`. It checks `passes` only after a valid agent result, an action exit of zero, an approval or a received payload. A rejection cannot pass by changing `passes`. Outside a loop, not passing requires a decision.

**An evaluation error isn’t false.** In the example, a total of zero ends the round, but a missing `total` stops for a decision. A run that fails without a result also stops for a decision.

### Actions and agent stages

Use [actions](../learn/processes.md#people-agents-and-actions) for commands and agents for work that needs a model. **Only run trusted definitions and inputs locally.** Commands and agents run as your operating system user and can reach your files and credentials. Never put secret values in the definition.

**nigel can start an agent run again, for example after its runner stops or is lost, whatever the agent already did.** Put a payment or message in an action outside any loop and leave `repeatable` off. A retry, a move or a higher time limit can still run the action again. Make sure the receiving system can recognise and ignore duplicates.

| Stage key | On | Value and effect |
| --- | --- | --- |
| `run` | run | Shell command as text. See [Automate a stage](../guides/automate-a-stage.md). |
| `environment` | run | Required [environment](#environments) name. |
| `timeout` | run | Duration that replaces the [default action limit](./configuration.md#time-and-file-limits). The remaining task budget can shorten it. |
| `repeatable` | run | Boolean, default `false`. Set true only if repeating after losing the runner is safe. |
| `could_not_run` | run | One exit code from 1 to 255 meaning nothing changed. nigel tries again after a pause even if `repeatable` is false. After 30 minutes of this the task needs a decision. No code has this meaning by default. |
| `secrets` | run | List of secret names for this command. [Store each value privately](./configuration.md#protect-credentials). The command reads it from the environment variable of the same name. |
| `agent` | agent | [Agent file](#agents) name. That file supplies the environment and run budget. |
| `prompt` | agent | Required plain text instructions for this stage. |
| `skills` | agent | List of skills to add to the agent’s own. |
| `reads` | agent | List of agent, action or gate names whose work the agent receives. Omit for normal visibility. `[]` excludes earlier entries but keeps task inputs. This doesn’t order stages. |
| `env` | agent, run | Map of variable names to literal text. Stage values override environment values. Avoid names starting with `NIGEL_`. |
| `with` | agent, run | Map of variable names to [expressions](#conditions). Use `string()` for a count. Don’t repeat a name from this stage’s `env` or read results excluded by `reads`. |
| `result` | agent, run | Inline [result schema](#results) or the name of a shared schema. |
| `files` | agent, run | List of [file selectors](#files-and-artifacts). Omit to copy all visible files. `[]` copies none. |
| `files.path` | agent, run | Path or pattern. Supply with `optional` in a selector map. |
| `files.optional` | agent, run | Required boolean with `path`. True permits no matches. |
| `files.approved_by` | agent, run | Name of an earlier approval with files. Use instead of `path` and `optional` to copy the approved versions. |
| `artifacts` | agent, run | List of [outputs to keep](#files-and-artifacts). |

### Results

Write a JSON Schema (2020-12) with `type: object` inline or in `schemas/<name>.yaml`. Declare fields under `properties`. List fields you depend on under `required` or guard their absence. Without a schema, an agent must return `{}` and an action has no custom schema check.

An action returns `exit_code` and `ok` (true for exit zero). To add fields, write a JSON object to `NIGEL_RESULT_FILE`, not standard output. Don’t set or declare those two reserved fields. An empty file contributes `{}`. Only exit zero checks the object against the schema. A normal nonzero exit gives a result but doesn’t pass.

`format` doesn’t validate input. Use RE2 syntax for `pattern` with `maxLength` at most 1,000. For `patternProperties`, bound `propertyNames.maxLength` the same way. Pair `uniqueItems: true` with `maxItems`. See [results and artifacts](../learn/processes.md#results-and-artifacts) for the distinction between returning data and attaching it.

### Files and artifacts

Select a task path as text for a required match, or use a map with `path` and `optional`. `*` matches within a path component. A whole `**` component spans directories. Quote patterns starting with `*`. Use relative paths separated by `/`, without empty components, `.` or `..`. Selectors don’t take shell exclusions, variables or character classes.

Path selectors copy current versions. `approved_by` requires a passed approval in this round and selects its [exact versions](../guides/add-an-approval.md#give-the-publisher-the-approved-version). It doesn’t override `reads`. A missing required file, missing approval or two versions at the same path stop the handoff. The selected files go under `NIGEL_FILES`; selection doesn’t hide the file catalogue.

Choose one of `file`, `url` or `document` per [artifact](../learn/processes.md#results-and-artifacts).

| Artifact key | Value and effect |
| --- | --- |
| `file` | Literal workspace-relative path. Declare each path only once per stage. |
| `url` | Expression returning an HTTP or HTTPS address. |
| `document` | Expression returning the text to attach. |
| `title` | Literal text. Required for a document, optional for a link or file. |

## Environments

Write `environments/<name>.yaml` for the [actions or agents](../learn/processes.md#people-agents-and-actions) that use it. A valid file doesn’t prove a runner can execute it.

**`setup` and `start` commands can repeat even when the [action](#actions-and-agent-stages) isn’t `repeatable`.** Keep payments and other changes that must happen only once out of these commands.

| Environment key | Value and effect |
| --- | --- |
| `sandbox` | Required provider name. Use `local` for the local runner. It provides no isolation. |
| `image` | Image name as text. A tag instead of a digest produces a warning. This doesn’t turn a local folder into a container. |
| `setup` | List of commands to prepare the workspace before task files arrive. Each has its own [time limit](./configuration.md#time-and-file-limits) outside active time. |
| `secrets` | List of secret names for setup. Treat all work in this environment as able to read them. |
| `start` | List of commands after file handoff, before the action or agent starts. The limit is the same as for `setup`. |
| `env` | Map of variable names to literal text for runs in this environment. |
| `warm` | Duration to keep an idle agent session open while waiting for answers. Defaults to the provider’s setting. See the [local default](./configuration.md#time-and-file-limits). |

## Agents

Begin `agents/<name>.md` with YAML between two lines containing only `---`. Write the [agent’s](../learn/processes.md#people-agents-and-actions) standing instructions in the Markdown body. A skill supplies instructions for one kind of work. Store it at `skills/<name>/SKILL.md` with any supporting text files.

| Agent key | Value and effect |
| --- | --- |
| `harness` | Required map choosing the program that runs the agent. |
| `harness.type` | Required name. Locally, `fake` returns only a text field `summary` without a model, so its stage needs a [result schema](#results) that accepts that field. `claude-code` needs a compatible installation. |
| `harness.model` | Model name as text. |
| `harness.auth` | Name of the secret holding the model credential. Without it nigel supplies none. |
| `environment` | Required [environment](#environments) name. |
| `secrets` | List of additional secret names for the harness. |
| `skills` | List of local skill names. |
| `budget` | Limits for one run. |
| `budget.duration` | Active time that replaces the [default agent limit](./configuration.md#time-and-file-limits). The remaining task budget can shorten it. |
| `budget.tokens` | Integer. As in the [project file](#project-file), this limit isn’t enforced. |

### Tools and permissions

These settings request tools. They don’t establish isolation. Check `capabilities` in the validation report: unknown access is not proof of a restriction.

**Today’s local runner can’t honour `files`, `shell`, `web` or `enforcement`.** `enforcement: required` fails validation. Otherwise, a run whose agent sets one of them stays queued with no time limit.

With `claude-code`, leave out `capabilities` altogether: even an empty map makes the run fail after repeated tries. **Without the map, the agent can read, write and edit files and run shell commands** as your operating system user.

| Agent key | Value and effect |
| --- | --- |
| `capabilities` | Omit for the harness adapter’s baseline and automatic delegation policy. An explicit map, even `{}`, uses the defaults below. |
| `capabilities.files` | Choices: `none`, `read`, `write`. Default `none`. Read includes listing and search. Write includes read. |
| `capabilities.shell` | Boolean, default `false`. Request shell access. |
| `capabilities.web` | Choices: `none`, `search`, `fetch`, `both`. Default `none`. |
| `capabilities.enforcement` | Choices: `report`, `required`. Default `report` describes gaps. `required` fails without evidence that restrictions hold. |
| `capabilities.delegation` | Choices: `off`, `auto`, `required`. Default `off`. Locally `auto` still runs only the main agent and `required` fails validation. |
| `permissions` | Ordered list of rules for permission requests from the harness. First match wins. An unambiguous request with no match is allowed. |
| `permissions.kind` | Choices: `read`, `edit`, `delete`, `move`, `search`, `execute`, `think`, `fetch`, `other`, `*`. Required. Quote `"*"` to match all kinds. |
| `permissions.match` | Required text matching the whole subject. Only `*` is a wildcard. |
| `permissions.workspace` | Choices: `true`. Only for `edit` with one exact relative path, also matching its absolute spelling in this workspace. |
| `permissions.decision` | Choices: `allow`, `deny`, `ask`. Required. `ask` warns and acts as `deny`. |

## Signal files

Unlike a [signal gate](#gates), a file at `signals/<name>.yaml` does **not** make anything happen. nigel checks its form, warns with `signals_ignored` and starts no tasks from it.

| Signal key | Value |
| --- | --- |
| `connector` | Required connector name. |
| `event` | Required event name. |
| `filter` | Map of field names to lists of text values. |
| `start` | Name of a legal start. Omit for the project default. |

## Test cases

`nigel test` reads `tests/<name>.yaml` files. Use regular files, not links or subfolders. Each file describes one [task](../learn/processes.md#tasks-and-stages). The engine runs the process with simulated commands, agents and answers. Validation alone ignores cases.

Under `stages` and `gates`, put the stage name before its list of results or answers. For example, `gates.payload` in the table means the `payload` in each answer to `quote` in the [complete example](#complete-example).

| Case key | Value and effect |
| --- | --- |
| `task` | Required map. |
| `task.title` | Required text. |
| `task.body` | Text, empty by default. |
| `task.labels` | List of text labels. |
| `task.start` | Alternative top-level start. Omit for `process.start`. |
| `task.files` | Map of initial task paths to inline text, not host filenames. |
| `stages` | Map each stage name to a list, one value per entry: an agent result object, an action response or a failure name. Failure names: `no_result`, `result_invalid`, `secret_missing`, `command_killed`, `setup_failed`, `setup_timeout`, `harness_silent`, `interrupt_timeout`, `harness_version`, `tool_server`, `quota`, `owner_limit`, `login`, `provider_refused`, `model_refused`, `harness_limit`, `harness_error`, `harness_protocol`, `runner_lost`, `outcome_unknown`, `release_limit`, `budget_time`, `timeout`. |
| `stages.exit_code` | Required in each action response. Integer from 0 to 255, except the action’s `could_not_run` code. |
| `stages.result` | Optional result file object in an action response, without `exit_code` or `ok`. |
| `outputs` | Map by stage. For each stage declaring file artifacts, give one map of declared paths to inline text per scripted entry. |
| `gates` | Choices: `approve`, `reject` for approvals. Map gate names to one answer or a list in opening order. |
| `gates.payload` | Required in a signal gate answer. Any JSON value. |
| `expect` | Required map. |
| `expect.path` | Required list of stage entries in order. Include loops and gates, repeat stages for new entries and omit skipped stages. |
| `expect.state` | Choices: `finished`, `waiting`, `needs_decision`. Required. |
| `expect.stage` | Required only for `waiting` (open gate) and `needs_decision` (stage responsible for the stop). Omit otherwise. |
| `expect.reason` | Choices: `not_passed`, `stopped`, `max_visits`, `expression_error`, `file_fault`, `recovery_blocked`, `removed_content`, `prompt_too_large`, `gate_expired`, `budget_time`, `needed_task_cancelled`, `engine_fault`, `run_failed:<reason>`. Required for `needs_decision`. Omit otherwise. After `run_failed:` put a failure name from `stages`, such as `run_failed:timeout`. |

Missing results and unused answers or results fail the case. An unanswered gate leaves the task waiting. See [how to test a rejection](../guides/handle-rejection.md).

## Validation errors

Try adding `signal: {}` directly above `approval:` in `approve`, at the same indentation. Run validation again. Expect exit 1 and a `schema` error at `/process/stages/review/loop/stages/approve`. The path points to the whole stage because it now has two kinds. Remove the new line and check again.

Read `problems` in the JSON reply. Each problem has a level, stable code, path and message. Look for the file, line, column and hint when available. An `error` blocks validation. A `warning` flags a risk. `unchecked` means nigel couldn’t verify something, such as what a command does. `--strict` makes warnings and unchecked parts fail validation too.

These are common codes. For any other, follow its `message` and `hint`.

- `unknown_key`, `missing_key` or `later_milestone`: check spelling, nesting and which [stage kind](#stages) takes the key. Remove unsupported keys.
- `unknown_agent`, `unknown_environment` or `unknown_skill`: match the name to the file or skill folder, without the extension.
- `start_needs`, `needs_cycle` or `parallel_stages`: start with a stage that needs nothing and put the work in one order per start.
- `approval_needs` or `subject_not_needed`: check what the [gate](#gates) follows and what it asks about.
- `result_schema`, `field_not_required`, `field_can_be_null` or `skippable_result`: check the [declared result](#results) and guard missing or nullable values.
- `unknown_name`, `expression` or `type_mismatch`: check names, quoting and the value type expected by the [expression](#conditions).

Validate again after each correction. Then run the cases to check that the process still reaches the right gates in the right order.
