# Definitions and skills

The files that describe a project, how an agent gets its instructions, and how projects share parts as packs.

## Definition files

A project is described by files. From 0.1 a process can consist of a single action or several actions with no agent. Such a project needs no agent files, harness, model credentials or inference budget. A single action can finish the task when it passes and the engine has kept its declared files.

```
project.yaml              name, description, budget, retention, boards, the process, and from 0.4 packs
agents/<name>.md          front matter is configuration; the body is the instructions
signals/<name>.yaml       connector, event, filter, and the stage that a task starts at
environments/<name>.yaml  sandbox provider, image, secrets, setup and start commands, env, warm
schemas/<name>.yaml       one JSON Schema that a stage names as its result
skills/<name>/SKILL.md    optional skills, copied into the sandbox, with further files
tests/<name>.yaml         cases of the definition, no part of a definition snapshot
processes/<name>.yaml     optional further processes that a stage can run (from 0.4)
```

From 0.1-alpha `v1` also limits the UTF-8 length of each relative file path, separately from the file contents (see [Default numbers](implementation.md#default-numbers)). A definition with a longer path that passed an earlier check now fails validation and application. The engine still reads stored snapshots with longer paths so tasks can keep the definition they started with.

The example takes a labelled issue of `acme/api` to a merged pull request. Its `project.yaml` is the one of the fixture `issue-to-pr` in the engine's tests.

From 0.1-alpha an agent file may name `capabilities` in its front matter. A stage cannot override it. Without it the agent keeps the adapter's tested baseline and delegation is `auto`. An explicit map, even `capabilities: {}`, starts with these defaults:

| Key | Choices | Default in a map |
| --- | --- | --- |
| `files` | `none`, `read` (includes listing and file search), `write` (includes read) | `none` |
| `shell` | `true` or `false` | `false` |
| `web` | `none`, `search`, `fetch`, `both` | `none` |
| `enforcement` | `report`, `required` | `report` |
| `delegation` | `off`, `auto`, `required` | `off` |

For example, `capabilities: { files: read }` asks for file search without a shell or web search. The snapshot keeps the original files and its parsed `capabilities` contains only the keys the author wrote. `requestedCapabilities` supplies the defaults separately. Neither the declaration nor the request proves which tools a harness grants or which restrictions a sandbox enforces.

From 0.1 the [offline working tool check](plug-ins.md#plug-in-interfaces) warns about every restriction it cannot prove. For example, `capabilities: { files: read, shell: true, enforcement: required }` fails unless the environment prevents file writes even through the shell and also prevents web search and fetch. Without evidence, `required` fails even when the check would otherwise skip working tools.

What the file can request is not what every installation can run. In 0.1-alpha the one pinned Claude Code configuration runs only the root agent. In 0.1 a single agent can use a selection of `files`, `shell` and `web` only where the [installed versions qualify](plug-ins.md#plug-in-interfaces) for it. Neither release accepts an external MCP server. An unsupported policy never falls back to a wider set of tools.

`auto` permits native sub-agents only if the harness qualifies, from 0.2. Through 0.1 both `auto` and `off` mean the root alone. `off` forbids delegation even on a qualified harness. `required` fails validation and apply unless the deployment has a harness of that type with `subAgents`. [The claim](runs-and-sandboxes.md#runs-runners-and-workspaces) decides again for each attempt.

An explicit policy reserves 19 bytes in `run.spec` for the longer decision, `"delegation":false` with its comma. Without a policy the decision shares the allowance for prompt events. The bounded [qualification record](runs-and-sandboxes.md#runs-runners-and-workspaces) also shares that allowance. **Why.** A v1 definition that filled its allowance must still pass. The claim checks the actual list and gives `prompt_too_large` if it does not fit.

```yaml
# project.yaml
schema: v1
name: issue-to-pr
description: Takes a labelled issue of acme/api to a merged pull request.
budget: { tokens: 5000000, duration: 6h }
retention: { stream: 90d }
boards:
  - connector: slack
    channel: C0123456789
process:
  start: planning
  stages:
    planning:
      loop:
        stages:
          plan:
            agent: planner
            prompt: Read the issue. Write a short plan. Ask if anything is unclear. Do not edit code.
            result:
              type: object
              required: [plan]
              properties:
                plan: { type: string }
          plan_approval:
            needs: plan
            description: A person approves every plan.
            approval: { who: approver, timeout: 72h }
    build:
      needs: planning
      loop:
        stages:
          implement:
            agent: builder
            prompt: Implement the approved plan on the current branch. Push it and open a pull request. Do not merge.
            result:
              type: object
              required: [pr_url]
              properties:
                pr_url: { type: string }
            artifacts:
              - url: result.pr_url
          check:
            needs: implement
            run: npm test
            environment: docker-node
    merged:
      needs: build
      signal:
        on: { connector: github, event: pull_request.closed }
        timeout: 14d
      passes: result.payload.merged
```

```markdown
<!-- agents/planner.md -->
---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: docker-node
budget: { duration: 45m, tokens: 2000000 }   # for one run
permissions:
  - { kind: execute, match: "git push --force*", decision: deny }
---
You plan changes for the acme/api repository.
```

```yaml
# signals/labeled-issue.yaml
connector: github
event: issue.labeled
filter: { repo: [acme/api], label: [agent] }
start: planning
```

```yaml
# environments/docker-node.yaml
sandbox: docker
image: node:24
sources:                    # from 0.2: the runner fetches it outside the sandbox
  - { connector: github, repository: acme/api }
network:                    # from 0.2; a name stands for itself only
  setup: [registry.npmjs.org]
  run: [github.com, api.github.com]   # ended by the proxy: git for acme/api and the branch of the task, and reading through the API
setup:                      # prepares what does not depend on the task; the result may be reused
  - npm ci
start:                      # runs at the start of every run
  - git checkout "task/$NIGEL_TASK_ID" 2>/dev/null || git checkout -b "task/$NIGEL_TASK_ID"
```

`agents/builder.md` has the form of `agents/planner.md`. The budget of `project.yaml` is for one task. Until `sources` and `network` come with 0.2, the fixture's environment fetches the code in a `setup` command (see Access without the credential in [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).

`planning` and `build` are loops. A rejected plan or failed tests end a round, and the next round starts again at `plan` or at `implement`; after three rounds the task needs a decision. `merged` passes only when the payload of its signal says that the pull request was merged (see [The process](tasks-and-process.md#the-process)).

A stage publishes with `publish` (from 0.2). It names a source whose changes the engine publishes, or with `content` a field of a result:

```yaml
implement:
  agent: builder
  publish: { source: acme/api }            # the changes of the run, as the branch of the task
announce:
  run: "true"
  environment: docker-node
  publish: { connector: blog, content: task.results.write.post }   # a text that an earlier stage wrote and a person approved
```

Rules for definitions:

- The engine publishes a JSON Schema for every file type, made from its own code, with a description on every key. An editor that knows the schema completes the keys and says what each one means. The engine rejects unknown keys.
- **Version.** `schema` names the version of the language, which is `v1`. During early development the language stays at `v1`, also when a change makes a valid definition fail. Later, such a change may get the next version, but only when a maintainer approves it. A new version comes with a command that rewrites a definition folder from one version to the next. **Why.** In early development no definition exists outside this repository, so there is nothing that must keep working, and each new version brings a migration to maintain.
- **Stages are flat.** Every key of a stage stands on one level, beside the one key that says what kind of stage it is (see [The process](tasks-and-process.md#the-process)).
- **Text and expressions.** The key says what a value holds. There is no text templating, and no value of a task is pasted into a text. Prompts are plain text; an agent reads the task's inputs with a tool (see [What an agent can do](tasks-and-process.md#what-an-agent-can-do)).

  | Holds | Keys |
  | --- | --- |
  | Text | `description`, `prompt`, `run`, the values of `env`, `file` and `title` of an artifact, the commands of `setup` and `start` |
  | A CEL expression | `when`, `passes`, `stops`, the values of `with`, `url` and `document` of an artifact, and from 0.4 `for_each` |
  | The name of a result, and no expression | `subject` |

  - `env` holds text wherever it stands, in an environment file and on a stage. A value that YAML reads as a number, as true or as false is refused, and the hint says to quote it. **Why.** When every value of `env` was an expression, a fixed text needed two layers of quotes: `GIT_AUTHOR_NAME: "'nigel-agent'"`.
  - `with` hands values of the task to a run. The values of `env` and of `with` both become variables of the run (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)), and a name that one stage has in both is refused.
  - **Producer checks from 0.1-alpha.** In v1, [`reads`](tasks-and-process.md#the-process) takes a list of stage names on an agent stage. Validation reports `invalid_reads` at a declaration outside an agent stage or at a name that identifies no agent stage, action or gate. A loop has no result of its own. Repeating a name selects the producer once.
  - A value of `with` that can read an unselected result gets `undeclared_read` at the variable, even for a test of presence or an indirect read. A read of the whole task, the results map or a result whose name only evaluation knows requires the stage to select every producer. **Why.** Even counting results can tell the agent that a hidden stage gave one. A selected result can still be missing, so the usual checks for missing results apply.
  - A value of `with` is text, when the definition is checked and at run time. `nigel validate` refuses a value whose type it knows and that is no text (`type_mismatch`), and the engine evaluates a value as a text, so a value that is no text fails like any expression that cannot be evaluated and is never turned into text in silence. The author writes `string(...)` around another value, such as `string(task.visits.plan)`. **Why.** The value becomes a variable of the run, which is text, and `env` already refuses a number.
  - A `subject` is `task.results.<stage>` or `task.results.<stage>.<field>`.
- **File inputs (from 0.1-alpha).** On an agent or action stage, `files` selects the task files to put in the workspace. Omit it for all visible files or write `files: []` for none. A list such as `files: ['clips/*.mp4', 'audio/**', 'brief.txt']` selects paths matching any item. `*` matches within a path component. A whole component `**` matches zero or more directories, so `**/*.wav` includes `voice.wav` at the root. Match task paths without shell expansion, expressions, regular expressions or exclusions. Selection leaves the [file catalogue](runs-and-sandboxes.md#runs-runners-and-workspaces) visible. `artifacts` declares outputs separately.
  - On an agent stage, [`reads`](tasks-and-process.md#the-process) limits which producers the agent sees before `files` selects what to copy. Neither a path nor `approved_by` grants access to a hidden producer.
  - A selector follows the path rules of `add_artifact`. `file_selector` also rejects adjacent stars except for the whole component `**`, a leading `!`, and the characters `?`, `[`, `]`, `{`, `}`, `$` and backtick. Other characters are literal. A final `**` matches all files under the preceding directory, at any depth.
  - The [limit per stage](implementation.md#default-numbers) counts every selector, including optional ones. **Why.** At claim the engine compares each selector with the visible paths while it holds the task lock.
  - Each selector must match at least one file unless written as `{ path: 'subtitles/**', optional: true }`. `optional: false` means the same as a plain path. If a required selector matches nothing, the task needs a decision before the stage starts. The thread names the stage and the first such selector in declaration order. A failure to restore a matched file fails the handoff even for an optional selector.
  - Resolve all selectors against one snapshot. Keep each path once in thread order. If two selectors give different versions at one path, refuse the handoff rather than let selector order choose the version.
  - `approval.files` takes a nonempty list of path selectors when the gate opens, alone or alongside a result `subject`. A missing required selector stops the opening with `file_fault`. If all selectors are optional and none matches, report the first selector with the same fault. **Why.** An approval that asks for files must bind at least one version.
  - An action or agent can write `files: [{ approved_by: approve }]` to receive the [versions approved at the gate](tasks-and-process.md#what-an-approval-binds) named `approve`. The stage must follow that gate, directly or through other stages or loops, and the gate must declare files (`file_selector`). The gate must have passed in this round with an approval at its current entry. Skipping it grants no approval. A missing approval or any missing or hidden member stops the claim with `file_fault` at `approved_by: approve`. Path selectors still match the current versions, so selecting a replacement alongside the approved version stops the claim with `file_fault` too.
- **Declared files.** An agent stage or an action stage can keep a file from its workspace. An item of `artifacts` names one of `url`, `document` and `file`, for example `artifacts: [{ file: out/report.pdf, title: Report }]`. The title of a file is optional. `nigel validate` checks the path at `file` by the same rules as `add_artifact` (`file_path`, see [What an agent can do](tasks-and-process.md#what-an-agent-can-do)). A stage declares a path once (`file_twice`). Another stage can declare it again.
- **Names.** The name of a stage is made of letters, digits and `_`, and it starts with a letter. The name of the project, and a name that comes from a file (an agent, an environment, a signal file, a schema, a skill), is made of lower-case letters, digits and `-`. **Why.** An expression reads `task.results.<stage>`, and in `task.results.spec-review` the `-` would be a subtraction.
- **Durations** are a whole number above 0 and a unit, `ms`, `s`, `m`, `h` or `d`, such as `45m` or `14d`.
- **Descriptions.** The project, a stage and a gate can have a `description`. A board shows it, so a person at a gate reads what the approval is for.
- **Results.** A `result` is a JSON Schema written in place, or the name of a file under `schemas/`, so that several stages share one schema. An agent stage without `result` hands in an object without fields. An action stage without `result` has no schema.
- A schema that a definition declares, for a result, for the inputs of a task or for the payload of a gate, is written in the dialect 2020-12 of JSON Schema. A schema that names another dialect with `$schema` is refused. `nigel validate` compiles every declared schema, with the limits that [The process](tasks-and-process.md#the-process) gives. A schema that does not compile, with a keyword that the dialect does not know or a pattern that the pattern engine does not take, is an error with the code `result_schema`. So is a result whose root is no plain object (`type: object`), and the result of an action stage that declares `ok` or `exit_code`, which the engine sets. `format` is a note, as that dialect has it: the engine does not check it, and `nigel validate` warns where a schema uses it (`format_not_checked`). A check is written as a `pattern`.
  - A problem of a schema stands where the author wrote it: under the `result` of a stage, or in its file under `schemas/`, once for that file however many stages name it. A file under `schemas/` that no stage names is checked as well. A stage that names a file under `schemas/` that could not be read has its `result` not read, and the expressions that read that result are not checked (`result_unchecked`). **Why.** The check of a format would run on another pattern engine than the bounded one (see [Libraries](implementation.md#libraries)).
- **Reading YAML.** One reader reads every YAML text of a definition, the front matter of an agent file included, and knows the line and the column of every key. It refuses a tag, an alias, a key that comes twice in one map, and every other warning of the YAML library. An empty file, and an agent file without front matter, is a problem as well. **Why.** YAML reads `when: !result.ok && x` as a value with a tag, and the condition would lose its `!` without a word. A value that starts with `!` therefore stands in quotes. A schema that several stages share lies in `schemas/`, not behind an alias.
- **A file is read to its end past its faults.** Each key of a map is read with the schema of that key. A fault is reported at its place, the smallest part around it is not read, and everything beside it is read, a missing list, map or number with its default. A fault in one key of a stage leaves the other keys of that stage, the other stages and the other files read.

  | The fault | What is not read |
  | --- | --- |
  | a key that its place does not have, also a key of a later milestone or of another kind of stage | that key |
  | a value that does not fit its key | the value of that key |
  | a required key that is missing | that key |
  | a YAML tag, an alias, a key that comes twice | the value of that key |
  | a stage or an artifact with two keys that name a kind, or with none | its kind, and the keys that only a kind has |
  | a text that is no YAML or that nests deeper than its limit, a warning of the YAML library, an empty file, an agent file without front matter, a project file whose process holds more stages than its limit | the file |

  - A stage with a fault is still a stage. Its name exists, and a stage without a kind keeps its `description`, `needs` and `when`. An agent stage without `prompt` keeps its `agent`, `needs`, `when` and `passes`.
  - A file that is not read gets, next to its error, a problem with the level `unchecked` and the code `file_unchecked` at `/`. Its message names the error and says to run again when it is gone. For `project.yaml` it says that the process was not checked. Nothing is guessed about what such a file holds.
  - The checks that follow the reading get what was read and the places that were not read, by file and path, and they read no file again.
- **A definition is read once and checked as a whole.** The checks of how the files fit together run in the same pass as the reading, on what was read. No check waits until another kind of problem is gone.
  - **No problem only repeats another one.** A check leaves out a part that was not read. An action stage whose `environment` is missing gets `missing_key` and no `unknown_environment`, and a stage that names an agent whose file could not be read is not told that the agent is missing.
  - A definition is valid when no problem has the level `error`. A warning and a part that was not checked are no fault. The same file, path, code and message is reported once.
- **References.** The `agent` of an agent stage names a file under `agents/` (`unknown_agent`). The `environment` of an action stage and of an agent file names a file under `environments/` (`unknown_environment`). Each name in the `skills` of an agent file and of a stage is a folder under `skills/` that holds a `SKILL.md` (`unknown_skill`). Each hint names the nearest name that exists. A skill with a label, such as `tdd@stable`, is refused with `later_milestone`, because the [skill registry](#skills) comes with 0.3.
- **The files of the folder.** In `agents/`, `signals/`, `environments/` and `schemas/`, a file with another ending than its folder takes is a problem, so `agents/planner.yaml` is not passed over. The cases under `tests/` are no part of the definition. A file under `processes/` is refused until 0.4.
- **Problems.** A check reports every problem of a file in one pass. A problem has a level (`error`, `warning`, or `unchecked` for a part that was not checked, which is no fault), a code, the file, the path of the key as a JSON pointer, the line and the column, a message and, where it can, a hint that says what to write instead. The code keeps its meaning for good, and a new kind of problem gets a new code. The path names the key that the problem is about also when the file does not hold it, as for a missing key, and the position is then that of the nearest key above it. A problem can be written as JSON, so the command line and the API send the same thing.
  - Messages use the words of a YAML author (text, number, list, map) and say what is expected, with an example. An unknown key names its place and the nearest key: `"promt" is not a key of an agent stage`, with the hint `Did you mean "prompt"?`. A key that another kind of stage takes says where it belongs, and a key of a later milestone names the milestone that brings it.
- `nigel validate` checks a definition without applying it. It also checks the names that expressions read, such as `result.pr_url` and `task.results.plan_approval.approved`, against the stages and result schemas of the definition, also inside `has()` (`unknown_name`, see [The process](tasks-and-process.md#the-process)). The check follows the `properties` of an object and the `items` of a list, also below a `type` that lists one type and `"null"`, which is a field that can be `null`. A part under `oneOf`, `anyOf`, `allOf` or `$ref`, one with `additionalProperties` or `patternProperties`, an object without `properties`, a list without `items` or with `prefixItems`, and a part without one `type` is reported as not checked (`schema_part_unchecked`). A read below `filter`, `+`, `? :`, a list or a map written in the expression, `map` of a chain of its variable and `cel.bind` is checked as a read of the items that it passes on, and a read below `dyn()` or another form that passes a list on is reported as not checked (`read_unchecked`). It refuses a read of a field that its result does not list under `required` (`field_not_required`), and a use of a field that can be `null` which fails on `null`, unless the same expression compares the field with `null` (`field_can_be_null`). It warns when a person is asked only on the word of the agent that is judged (see [The process](tasks-and-process.md#the-process)).
- `nigel apply` validates and then applies the whole definition as one unit. If validation fails, the previous definition stays active.
- **`nigel apply` shows what changes.** It lists every file that differs from the active definition. From 0.2 it also prints what differs in control: a gate with its `who`, `when`, `subject`, `count`, `not_creator`, `object` and `on`, a change of `needs`, `when` or `passes` that lets work go on without a gate, a host, a named secret and the stage that gets it, a tool of the provider, a sandbox provider, an image, a source, a `publish`, a command of `setup`, of `start` or of an action, a permission rule, a budget and `allow_external`. It marks each change that widens what a run can reach.
  - From 0.2 the list is stored with the snapshot. At the command line `nigel apply` then asks for a yes unless `--yes` is given, and `nigel apply --dry-run` prints the list and applies nothing.
  - When the list of what widens is not empty, the call to the API carries the digest of the list. A client that did not show the list can therefore not apply it.
  - **Why.** The folder that is applied lies in the repository that agents change. One changed line can take a gate away or add a host, and the person who applies would not see it among the other lines.
- Each applied definition is stored as a snapshot. A task keeps the snapshot it started with, even after a newer one is applied. A snapshot also records what an upgrade needs (see [Upgrades](implementation.md#upgrades)).
- `connector: github` names a connector instance. Connector instances are not part of the definition (see [Signals and triage](tasks-and-process.md#signals-and-triage)).
- `name` in `project.yaml` is the label of the project. The project has an id of its own, and the name can change (see [Tasks and the thread](tasks-and-process.md#tasks-and-the-thread)).
  - **An apply without a target** goes to the project that the `name` names. A name that no project holds creates a new project, and the reply of `nigel apply` says that it did. **Why.** A typo in `name` would otherwise start a second project without a word.
  - **A rename** is an apply that names its project with `--project`, by its id or its current name, and whose `name` differs from the name of that project. The project takes the new name in the transaction that stores the new snapshot, and the reply names the earlier name. The project keeps its id, its tasks with their threads and numbers, and its definition versions, and the stored `project.yaml` of each snapshot is the record of its names. After a rename the old name finds nothing, also not in the short form `<project>#<number>`, and it is free at once: a later apply without a target that names it creates a new project.
  - A name that another project holds is refused with the problem `project_name_taken` at `/name` of `project.yaml`, and nothing is applied. A target that names no project is refused as well.
- `retention.stream` in `project.yaml` says how long the stream events and the raw transcripts of a task that has ended are kept. Without it they are kept. Process events are always kept (see [The event contract](tasks-and-process.md#the-event-contract)).
- An environment can set `warm`, the time for which a session stays open after a question, for example `warm: 30m` (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). Without it the default of the provider holds (see [Default numbers](implementation.md#default-numbers)).
- A definition folder may hold a symbolic link only when the real path of its target lies inside the repository that holds the folder, or inside the folder when no repository holds it. A link to a link is judged by its real path. `nigel validate` refuses any other link. The command line names that root. The core is given a folder and knows no repository. **Why.** A link is one line in a change, and a link to a place outside would copy what lies there into the definition snapshot and into every sandbox that gets the skill.
- A definition has limits on the number, the size and the nesting of its files and on the stages of its process (see [Default numbers](implementation.md#default-numbers)). `nigel validate` refuses a definition that passes one.
- For every action and agent stage, `nigel validate` reserves room in `run.spec` for the reference to the list of task files with the size of the largest stored content, and for 200 `artifact.added` cursors of up to 24 bytes each with quotes and a comma. This adds 4,902 bytes for an agent and 4,913 for an action, which also needs the `events` key and brackets. A definition close to the limit can therefore fail the check even if it passed before. The language stays at `v1`.
- What a stage and its environment give a run has a limit too. `run.spec` records the commands and the variables of a run in one event, and for an agent run its agent, its harness and the path and the digest of every file of its skills (see [The event contract](tasks-and-process.md#the-event-contract)). `nigel validate` therefore refuses a stage whose part, the part of its environment and, for an agent stage, the part of its agent and of each of its skills are together larger than the payload of one event (see [Default numbers](implementation.md#default-numbers)), and an environment whose part alone is. Each part is counted alone, in the bytes in which the event holds it, so a variable that the stage replaces counts twice. A declared value counts at its full length, also above the length from which `run.spec` holds a value by its digest (see [Default numbers](implementation.md#default-numbers)). **Why the full length.** The limit is on what a stage and its environment give a run, and every process of the run gets a declared value whole. The cost: the check refuses a value that the event itself would have held by its digest. What every `run.spec` holds, such as its keys, is counted once. The versions of a harness are named by the runner at the claim, so the part of an agent counts the most that a claim can name, at the most bytes that each takes in the event: about 12 KB (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). The prompt of an agent run counts as its reference, with the size of the largest stored content, and the events whose text it can hold: `task.created`, and for each stage of the process its `run.ended` or its `gate.answered` and the most valid results of one run, each a cursor at its longest, for each action stage the `action.output` of each block that the end of its output can hold, the `tool.call` of each open call that the part for earlier attempts can list, the `follow_up.added` of each of the 50 follow-ups and the `memory.recorded` of each of the 50 memory keys that a task can have (see [Default numbers](implementation.md#default-numbers)). That is 21 events for each stage, 100 more for each action stage and 200 more: about 10 KB for a process of 10 stages without an action and about 497 KB for one of 1,000, and about 2.9 KB for each action stage, so a process with an agent stage holds about 700 action stages at most. The events of the notes, the comments and the updates that a prompt holds are not counted. **Why.** No number of a definition bounds how many of them a task has. A task whose prompt lists more of them than `run.spec` has room for needs a decision (see [Trust levels](tasks-and-process.md#trust-levels)). **Why each stage.** A prompt shows the latest result of every stage that has one, and a check cannot know which stages a task reaches. **Why 100 open calls.** An entry can hold many attempts, each with up to 50,000 tool calls, so the prompt lists the newest 100 open ones and the check can bound them. A value of `with` is worked out at the claim, so it counts as the most that the event holds in place (see [Default numbers](implementation.md#default-numbers)). **Why.** A task keeps the snapshot that it started with. A run that the thread cannot record is never claimed (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)), and its owner could only cancel the task. The check names the stage before a task exists.
- No text and no name of a definition holds a zero character or half of a character pair. `nigel validate` refuses one (`unrecordable_text`), at its key, and that key is then not read. A double-quoted text of YAML can write either as an escape, such as `"\0"`. A file whose own text holds one of the two is refused once, where the first one stands, and is not read: an agent file with its instructions, a file of a skill, and a file that nothing reads, because the snapshot stores every file. A skill therefore holds text files only. An expression can also write a zero character as an escape of its own, which the file holds as plain text. A text that an evaluation gives and that holds a zero character or half of a character pair therefore fails like any expression that cannot be evaluated. **Why.** The database holds no zero character, and the canonical form of an event refuses half of a character pair (see [States and events](implementation.md#states-and-events)). Such a text passed the check and failed later, where its author does not look: the task could not be created, the end of a run could not be recorded, or `nigel apply` failed with an error of the database. **The cost.** A text that reaches no event, such as a `description`, is refused too. One rule for every text is simpler than a list of the keys that reach an event, and that list grows with each event.
- `nigel validate` warns about an image that is named by a tag and not by a digest. `run.spec` records the digest of the image that ran (see [The event contract](tasks-and-process.md#the-event-contract)).
- **What 0.1 does not act on.** `nigel validate` warns on each key that 0.1 accepts and does not act on, and where a secret or the name of a variable deserves a second look. Each is a warning and no fault.

  | Code | Where | What it says |
  | --- | --- | --- |
  | `tokens_not_enforced` | a `tokens` budget, in `project.yaml` and in an agent file | token budgets are not enforced in 0.1 |
  | `ask_is_deny` | a permission rule with `decision: ask` | it is treated as `deny` in 0.1 |
  | `signals_ignored` | each signal file | signal files are ignored in 0.1 |
  | `boards_ignored` | a `boards` list that is not empty | boards are ignored in 0.1 |
  | `gate_on_by_hand` | the `on` of a signal gate | the gate is answered by hand in 0.1 |
  | `no_model_credential` | an agent file without `harness.auth` whose harness is not `fake` | the harness gets no model credential |
  | `not_run_again` | an action stage without `repeatable: true` | the command is not run again after a lost runner, and its task then needs a decision |
  | `setup_secret` | an environment that has `secrets` and `setup` commands | the setup commands get the named secrets, and every run of this environment can read the values |
  | `image_tag` | an `image` that is named by a tag and not by a digest | the image is named by a tag and not by a digest |
  | `nigel_variable` | a name of `env` in an environment, and of `env` or `with` in a stage, that starts with `NIGEL_` | the name starts with `NIGEL_`, as the variables that nigel sets, and a variable that nigel sets takes the place of the value |
  | `secret_in_env` | a variable of `env` in an environment or a stage whose name or value suggests a secret | name the secret under `secrets:` instead of writing its value in the definition |

  `secret_in_env` names the variable once at its key and never quotes the value. It skips blank values and all of `with`, whose expressions are evaluated at claim. Either match suffices:

  - The name is `TOKEN`, `PASSWORD`, `SECRET`, `API_KEY` or `PRIVATE_KEY`, or ends in an underscore followed by one of them, regardless of case.
  - After leading whitespace the value starts with `ghp_`, `github_pat_`, `sk-`, `xoxb-`, `AKIA` or a PEM private key header, with that case.

  **Why.** A general `_KEY` rule catches cache keys, and entropy catches digests. These narrower checks can still flag a placeholder or miss an unfamiliar secret. The definition snapshot and the run specification still record `env` values.

  `retention.stream` gets no warning, because the engine applies it.
- `nigel validate` says what it did not check, for example a host that only a connector instance knows, or a command whose text it read and whose effect it cannot see. Each such part is a problem with the level `unchecked`: `command_unchecked` stands at the `run` of each action stage and at the `setup` and the `start` of each environment that has commands.
- Against a deployment, `nigel validate` also names each secret that the definition names and the deployment has not stored (`secret_not_stored`, a warning at `harness.auth` and `secrets` of an agent file, `secrets` of an action stage and `secrets` of an environment), and each environment that no connected runner can serve. The caller passes the names of the stored secrets; without them nothing is said about stored secrets.

## External tool servers

From 0.2 each project owns its external MCP servers, catalogue approvals and grants. The deployment can restrict a grant but cannot make one for the project. The name `nigel` belongs to the engine. Import personal configuration only on explicit request for review. Never load it at startup.

Discovery grants nothing. A refresh outside task execution shows the differences to a person and in machine-readable form. Publish a complete revision per server or keep the previous one. Reject duplicates, incomplete listings, repeated cursors and changes during enumeration. An outage does not prove a removal. Approval binds the server identity and each tool's name, description, schemas and other model-visible semantics. A changed or reintroduced tool needs renewed approval. An unrelated addition leaves existing approvals intact.

Project grants and agent selections name exact tools or `*` with optional exact exclusions on one server. The wildcard selects eligible tools in the approved snapshot. A narrower selection cannot undo an exclusion or exceed its grant. A project can opt to follow additions. Even then a new tool stays hidden until the project classifies it as a read or a write and binds each write to an [approved recovery contract](external-effects.md). A trusted integration manifest can supply these decisions for a matching server and tool definition. Server hints alone cannot.

`nigel validate` checks the declarations and shows the selection without contacting a server. `nigel apply` snapshots the catalogue, grants, transport, endpoint or command, arguments, environment declarations and credential references. A revision applies to future tasks. Selecting an earlier revision cannot undo a revocation or roll back the server. The [runner](runs-and-sandboxes.md#external-mcp-sessions) checks each call separately.

## Tests of a definition

A definition folder can hold cases in `tests/<name>.yaml`. A case runs the process through the real engine, with the fake harness and the fake sandbox, and without a model.

```yaml
# tests/merged.yaml
task: { title: Fix the typo in the README, labels: [agent] }
stages:
  plan: [{ plan: Change one word. }]
  implement: [{ pr_url: "https://example.test/acme/api/pull/7" }]
  check: [{ exit_code: 0 }]
gates:
  plan_approval: approve
  merged: { payload: { merged: true } }
expect:
  path: [planning, plan, plan_approval, build, implement, check, merged]
  state: finished
```

`nigel test [<dir>]` runs the cases without a separate runner process, a model or a login. Without a directory it reads `.nigel` in the current directory only. By default every run is simulated. A case supplies what the runs and the people hand in. The process alone decides what happens next.

From 0.1-alpha the command runs from a checkout as `node packages/engine/bin/nigel.mjs test [<dir>]`. The nearest folder with a `.git` entry, starting at the definition folder itself, sets the root for links. Without one the definition folder is the root. The [v1 case schema](../../packages/engine/schemas/v1/case.json) shows the forms an editor can check without the process. Only the command knows which stage takes which form and what its result must hold.

The command reads only regular `.yaml` files directly under `tests/`. It refuses links, subfolders and files with another ending. The same YAML rules and [limits](implementation.md#default-numbers) apply to the suite as to a definition, with separate counts for files and bytes. `nigel validate` and `nigel apply` ignore cases. A case is no part of the definition snapshot.

The file name without `.yaml` names the case and follows the same rule as an agent file name. The folder `tests/` itself cannot be a link. Every entry counts against the file limit, even one the reader refuses. **Why.** A folder of wrong entries must not make the reader keep an unbounded list of names and problems.

The command checks the definition and all cases before it runs any. It reports each problem it can find with its code, file and position. A case that uses a feature the command does not support is an error, even when the stage that uses it would be skipped. An error prevents the run. When it finds no cases it fails and names the folder it searched.

- The command creates a task as a test person through the usual task creation interface. `task.title` is required. The body defaults to empty text and the labels to an empty list. `task.start` names a [start](tasks-and-process.md#the-process), as `nigel task create --start` does. Without it the task starts at `process.start`.
- `stages` gives one list per agent or action stage, one value per entry in order. The fakes read `NIGEL_STAGE` and `NIGEL_IDEMPOTENCY_KEY` from the session or command. Only a new key at that stage takes the next value. A new session or attempt of the same entry gets the same value. The fake adapter for the declared harness calls `submit_result` with the agent's value.
- An action entry gives `exit_code`, a whole number from 0 to 255, and optionally `result`, the JSON object for the result file. Neither the entry nor the file can set `ok`, and the file cannot set `exit_code`. The fake sandbox answers setup and start commands with success without taking an entry. For the action it writes the file if supplied and returns the exit code. The runner derives `ok`. The [ordinary result checks](tasks-and-process.md#the-process) apply: the form must always fit, but only exit 0 checks the file against the declared schema, using `{}` for an absent file.
- `task.files` maps task paths to the text of initial files. `outputs` gives one list per producing stage, one map of workspace paths to text per entry. Both use inline UTF-8 text within the case file limits. Neither reads a file on the host. The fake sandbox writes the outputs in the workspace. The normal runner collects declared files and the engine selects files and binds approvals as in a real task. Tests of the file handoff check the bytes and the transfer limits.
  - From 0.1, `task.files: { brief: /etc/hosts }` gives the first run a file named `brief` containing the literal text `/etc/hosts`. An empty map supplies no files. Before any case runs, reject malformed UTF-8, invalid task paths, file and directory conflicts and more than the [task path limit](implementation.md#default-numbers). [Ordinary creation](http-api.md#streamed-task-inputs) records the test person's files as `@input` in case file order before the first stage.
  - Each scripted agent or action that declares a file in `artifacts` needs as many maps in `outputs` as it has values in `stages`. Only paths it declares may appear. An empty map writes nothing, so a required file absent from the workspace gives the ordinary `file_fault`. A new attempt writes the same files again. An unused map fails the case and names the stage and entry.
  - The fake writes paths in the order they appear in the case file. If one output needs a folder where another wrote a file, or a file where another created a folder, the first write stands. The runner reports the other path as `not_regular` during collection.
- A text in place of either value names a [reason for a failed run](implementation.md#states-and-events). The fake stops without a result. The runner reports the reason at the ordinary end of that attempt, without waiting for a real timeout. For example, `check: [command_killed]` needs a decision at `check` with `expect.reason: run_failed:command_killed`. A case cannot give `could_not_run`, `reported_could_not_run` or an exit code that the action declares with `could_not_run`. **Why.** These ask the engine to try again after a pause. A check that exits with 1 can start another round of `build`; a run that fails with `timeout` needs a decision at once.
- `gates` gives `approve` or `reject` for an approval and `{ payload: ... }` for a signal gate. Each opening takes one answer. A single answer means a list of one: `reject` leaves the second opening unanswered, and `[reject, approve]` answers both. The test person answers through the ordinary gate interface with the digest from that `gate.opened` event. The case follows the thread past each answer and stops at the first unanswered opening without advancing time to expire it.
- A missing stage value fails the case. A missing gate answer leaves the task waiting at the gate. An unused value or answer fails the case and the report names the stage and entry or the gate and opening.
- `expect.path` lists every `stage.entered` in thread order. A second round of `planning` repeats `plan` and `plan_approval`, not `planning`. A skipped stage makes no entry. The path can be empty, for example when the only stage is skipped. `end` names a stage only if the process declares one. The report gives both paths and the first position where they differ, counting from 1, even when the state matches.
- `expect.state` is `finished`, `waiting` or `needs_decision`. A case gives `expect.stage` exactly when the task waits or needs a decision, and `expect.reason` exactly when it needs a decision. When `check` uses up the last round of `build`, the path ends in `check`, but the task needs a decision at `build` with the reason `not_passed`.

**Why check the whole path.** A task can finish with the right result even after a change removed an approval. A case that names the approval catches that change.

The [article case](../../packages/engine/test/fixtures/editorial/tests/article.yaml) gives the writer a brief in the task body. The editor rejects the first draft and approves the second. `revise` then replaces `article.md`. The [editorial definition](../../packages/engine/test/fixtures/editorial/project.yaml) gives `publish` the selector `files: [{ approved_by: review }]` because selecting `article.md` by path would deliver the unreviewed copy.

The case checks the path and final state. The [integration test](../../packages/engine/test/cases/editorial.test.ts) checks the bytes in the publisher's workspace separately. If the approved draft is removed before release, the publisher never starts.

**Running the suite.** The command starts one temporary PostgreSQL instance, applies the definition once and runs one task at a time in order of case name. It ignores `NIGEL_DATABASE_URL` and `NIGEL_TEST_DATABASE_URL`. It uses fake secrets and controlled time. It never advances time to get past an unanswered gate. It cancels any unfinished task before starting the next case and stops the runner and database and removes temporary storage on exit, also after a failure or a handled interruption.

Each case gets its own in-process runner with one place, fresh fake adapters and sandbox providers for the types in the snapshot, and an empty transcript store. **Why.** The next case must not inherit a session, workspace or script position. The suite records the observation, stops the runner and checks the task again before cancelling it. A final report that finishes the task during shutdown prevents cancellation but does not change the observation. If cleanup fails, the report keeps the observations already made and says that the suite is incomplete.

A [limit on inactivity](implementation.md#default-numbers) in real time applies even when the task's clock stands still. Entering a stage, starting or ending a run, opening or answering a gate and changing the task state reset the limit. Heartbeats, unchanged polls and repeated messages do not. A gate without a scripted answer ends the case at once as `waiting`.

The observer measures elapsed time on the live monotonic clock from task creation, then from each observation of progress. If a read finishes before the timer fires, the observer counts its events before checking the limit again. At the limit it records the last observed state, stage and path. A `stall` problem names the type of the last event that showed progress. Stopping the runner and cancelling an unfinished task together get a fresh interval of the same length. If cleanup fails, runs out of time or cannot keep the next case isolated, the command reports the infrastructure failure and marks the suite incomplete. Otherwise it runs the next case.

**The report.** The command reports each case in order and gives the number passed and the total. A failed case shows the first place the paths differ and each other difference it can observe independently. `--json` gives one document with `ok`, `problems` and `cases`, including the expected and actual paths and any incomplete execution. Only a complete, passing suite succeeds. See [exit codes](implementation.md#help-and-arguments-in-01-alpha).

`complete` says whether execution and cleanup finished. A validation error leaves `cases` empty. Once the suite starts, `total` counts all checked cases and `passed` counts the observed passes. A handled interruption or infrastructure failure sets `complete` and `ok` to false, keeps the results already observed and gives the cause in `error`. Only an interruption that stopped the command sets `interrupted` to true. A later signal cannot replace a failure. Only text mode writes failures and usage errors to standard error.

### Real actions in a test

Only the caller can select `nigel test --real-actions [<dir>]`. Neither a definition nor a case can turn it on. Use it on a disposable, unprivileged Linux x64 worker with no credentials. It needs [bubblewrap and the test runtime](implementation.md#libraries). An unavailable boundary fails the suite before the first case. There is no host command or model fallback.

Real actions use elapsed time for their command timeouts. Keep commands shorter than the [case inactivity limit](implementation.md#default-numbers). A running command without a new lifecycle event still counts as inactivity. Even a longer command timeout cannot prevent a `stall`.

Before execution, even with `--json`, the command warns on standard error that the suite cannot resume after a crash. Only this disposable controller selects [best-effort recovery](runs-and-sandboxes.md#runs-runners-and-workspaces) (`trusted_local`, `group_only`). If termination is uncertain, verify it manually before retrying. A missing process group alone does not prove that all work stopped. Simulated tests keep verified recovery.

Use `sandbox: local` with no image, setup, start commands or secrets. Every stage must be an action without secrets or `could_not_run`. Each case must supply exactly one entry per action with `exit_code: 0`. The command checks the whole suite before running any case. A nonzero exit fails the case even if the process reaches the expected state. The optional `result` and the UTF-8 files in `outputs` now describe what to expect. The runner never writes them on behalf of the action. For example, with `artifacts: [{ file: note }]`, `run: echo hello > note` matches `outputs: { copy: [{ note: "hello\n" }] }` for stage `copy`. `--json` adds `actions` to each case with the stage, exit code when available, and each published file's path, byte size and SHA-256 digest. The files remain in the temporary suite until cleanup.

The test wraps every launch, including a fixed probe, in a fresh bubblewrap sandbox. It gives the command private user, PID, mount, IPC and network namespaces, no capabilities, no new privileges and no nested user namespaces. It mounts individual runtime files read-only and exposes only the run's workspace, temporary folder and home for writes. The restored task input directory is read-only. There is no host home, checkout, `/proc`, `/etc` or network route. Definition variables reach the command inside the boundary only. The launcher gets an empty environment. The process guard stops the launcher on interruption and the PID namespace ends with it. This does not bound resource consumption or protect against kernel vulnerabilities. It does not change the local deployment provider.

## Skills

A skill is a folder with a `SKILL.md` file and optional further files. It holds the instructions for one kind of work, for example how to question people about a plan. An agent file lists the skills that the agent gets:

```yaml
skills: [grilling, tdd@stable]
```

- A name is looked up in the definition's `skills/` folder first and then in the **skill registry**.
- The skill registry belongs to the deployment, and all its projects share it. `nigel skill store <name> --dir <folder>` saves a new version. A label such as `stable` points at one version. A reference without a label means the label `latest`. A reference can also name one version, and such a reference never moves.
- **Who may store.** A name in the registry belongs to the project whose owner stored it first. Only an owner of that project and the operator of the deployment store a version under that name or move one of its labels (see [People: watching and steering](people-and-boards.md#people-watching-and-steering)). The registry records who stored each version.
- `nigel apply` resolves every reference to one version and stores the skill's files in the definition snapshot. A running task therefore keeps the skills it started with. `nigel apply` lists each skill whose resolved version differs from the active definition, with its digest and with who stored it. **Why.** A label can move between two applies, and the person who applies would otherwise take the new version without seeing it.
- A stage can add skills to those of its agent with its own `skills` list. One agent can then do several kinds of work, for example write a spec in one stage and review code in another.
- The runner writes each skill into the folder where the harness looks for skills. The harness adapter names that folder. When an adapter names none, the runner writes the skills into a folder `skills` of the configuration folder of the attempt, so an agent never works without the skills of its stage.
- Before writing any skill file the runner checks the adapter folder, each skill name and each file path as relative paths. A file must stay inside its own skill folder.
- The runner names the file of every skill in the prompt. The agent therefore reads the skills of its stage even when the harness would not load them by itself. The section stands at the end of the prompt of the first turn. Its fixed words, and those of the reminder, lie with the other fixed texts of the engine, and the runner fills in the paths and the result schema. **Why.** One place owns the words that an agent reads, and only the runner knows the paths.
- A skill that was written for a chat works unchanged. The agent is told that "the user" means the people on the task, and that the stage prompt wins where it disagrees with a skill.
- A harness can act on the front matter of a skill that it loads, for example on a field that allows a tool in advance. Each adapter names the fields that its harness acts on, and `nigel validate` names each skill that holds one. The skill is stored as it is, because `run.spec` holds its digest.
- The registry needs no outside account. Other skill sources can be added later as plug-ins.

**Where instructions go.** An agent learns what it needs from five places. The example is a product that writes content.

| What the agent must know | Where it goes | Example |
| --- | --- | --- |
| Who it is and how it always behaves | The body of the agent file. The harness gets it as the system prompt, or in front of the first message when the harness has no such setting. | "You write for acme. Use plain words. Make no claim without a source." |
| How to do one kind of work | A skill, listed in the agent file or on a stage. Several agents and projects can share it, and a task keeps the version it started with. | `brand-voice`: the style guide, the word lists, good and bad examples |
| What to do in this step | The stage prompt | "Write the launch post from the approved outline." |
| The facts of this piece of work | The task and the results of earlier stages | The brief, the outline |
| The conventions of a repository | A skill that holds the file or links to it. `nigel apply` stores it, and `run.spec` records its digest. A file of the workspace is never an instruction by itself (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)). | `AGENTS.md` of acme/api |

Material that is large or changes often, such as product documents, is fetched by the environment's commands or read through the agent's own tools.

A prompt asks; it does not enforce. What must hold is checked by a later stage: a reviewing agent with its own skill hands in findings, and its `passes` or a gate blocks on them (see [The process](tasks-and-process.md#the-process)).

## Packs

From 0.4. A **pack** is a folder of definition parts that several projects share: processes, agents and skills. A team describes once how an issue becomes a pull request, as a pack, and each project adds its own stages around it.

```yaml
# project.yaml
packs: [sdlc@2.1.0]
process:
  start: build
  stages:
    build:
      process: sdlc/issue-to-pr
      with: { issue: task.inputs.issue }
    announce:
      needs: build
      agent: writer
      prompt: Write the release note for the merged change.
      result: { type: object, required: [note], properties: { note: { type: string } } }
```

- A pack has a `pack.yaml` with its name, its version and the nigel versions it works with, and the folders `processes/`, `agents/` and `skills/`. A process of a pack is run as a sub-process (see [Checks, parallel stages and sub-processes](tasks-and-process.md#checks-parallel-stages-and-sub-processes)).
- The parts of a pack carry its name in front: `sdlc/issue-to-pr`, `sdlc/builder`. Inside a pack, a part names its neighbours without it.
- Environments and signal files stay in the project, because they name the project's own repositories, images and channels. An agent or an action of a pack names an environment by a plain name, and the project has an environment of that name. `nigel validate` names each one that is missing.
- Packs live in the registry of the deployment, next to the skills. `nigel pack store <dir>` saves a version. A reference names a version or a label. The rule on who may store holds for a pack as for a skill.
- `nigel apply` resolves every reference to one version and stores the pack's files in the definition snapshot, as it does for skills. It lists the files of each pack that differ from the active definition. A running task keeps the packs it started with.
- A project does not change a part of a pack. It uses the part as it is, or it writes its own.
- A pack holds commands and instructions. Adding one runs its author's commands on your runners. A deployment therefore adds only packs that it trusts, and reads what changed before it applies a new version.
- **Grants.** `project.yaml` grants each pack what the pack may name: secrets, `publish` targets, tool servers, and tools of a provider and of a connector. `nigel validate` refuses a pack that names more. `nigel apply` prints the grants that a new version of a pack needs.
- **Models by alias.** A pack can name a model by an alias such as `fast` or `strong`, and `project.yaml` says which model each alias means. `nigel apply` resolves the alias into the snapshot, so `run.spec` records the model itself. The same holds for an `effort`, which each adapter maps to the setting of its harness.
- **Reference packs.** nigel ships two or three packs, the first one its own process for an issue. Each comes with cases (see [Tests of a definition](#tests-of-a-definition)) and with a rules file of sensitive paths.
- A pack is definition content, and a [plug-in](plug-ins.md) is code. Other sources of packs can be added later as plug-ins, as for skills.
