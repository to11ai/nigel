# Definitions and skills

The files that describe a project, how an agent gets its instructions, and how projects share parts as packs.

## Definition files

A project is described by files.

```
project.yaml              name, budget, retention, boards, packs, the process
agents/<name>.md          front matter is configuration; the body is the instructions
signals/<name>.yaml       which signals start work, and where
environments/<name>.yaml  sandbox provider, image, setup and start commands
skills/<name>/SKILL.md    optional skills, copied into the sandbox
processes/<name>.yaml     optional further processes that a stage can run (from 0.4)
```

Example, shortened:

```yaml
# project.yaml
schema: v0
name: issue-to-pr
budget: { tokens: 5000000, duration: 6h }    # for one task
retention: { stream: 90d }                   # how long the output of a task that has ended is kept
boards:                                      # where people see the tasks, besides nigel's own board
  - connector: slack
    channel: C0123456789
process:
  start: plan
  stages:
    plan:
      agent: planner
      prompt: Read the issue. Write a short plan. Ask if anything is unclear. Do not edit code.
      result:
        type: object
        required: [plan]
        properties:
          plan: { type: string }
      gates:
        plan_approval:                         # no `when`: a person approves every plan
          kind: approval
          who: approver
          timeout: 72h
      to:
        - stage: implement
          when: gates.plan_approval.approved
        - stage: plan
          when: gates.plan_approval.rejected
    implement:
      agent: builder
      prompt: Implement the approved plan on the current branch. Push it and open a pull request. Do not merge.
      result:
        type: object
        required: [pr_url, commit]
        properties:
          pr_url: { type: string }
          commit: { type: string }
      artifacts:
        - url: result.pr_url
      to: check
    check:
      action:
        run: npm test
        environment: docker-node-check         # the sources, and no way to write to the code host
      env: { COMMIT: task.results.implement.commit }
      status: { connector: github, commit: task.results.implement.commit }   # from 0.3: the verdict, where the merge happens
      gates:
        merged:
          kind: signal
          object: task.results.implement.pr_url    # only an event about this pull request answers
          on:                                      # the first of these events answers
            - { connector: github, event: pull_request.closed }
            - { connector: github, event: review.submitted, filter: { state: [changes_requested] } }
            - { connector: github, event: check.completed, filter: { conclusion: [failure] } }
          when: result.ok
          timeout: 14d
      to:
        - stage: end                               # merged, and at the commit that was tested
          when: >-
            result.ok && gates.merged.event == "pull_request.closed" && gates.merged.payload.merged
            && gates.merged.payload.head == task.results.implement.commit
        - stage: implement                         # the tests failed, a reviewer asked for changes, or a check of the code host failed
          when: >-
            (!result.ok || gates.merged.event != "pull_request.closed") && task.visits.implement < 3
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
start: plan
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

```yaml
# environments/docker-node-check.yaml
sandbox: docker
image: node:24
sources:
  - { connector: github, repository: acme/api }
network:
  setup: [registry.npmjs.org]
  run: [registry.npmjs.org]   # read-only; no code host, so the code under test cannot push
setup:
  - npm ci
start:
  - git checkout --detach "$COMMIT"   # the commit that `implement` handed in, and no branch
  - npm ci
```

`task.visits.implement` is 1 after the first entry. With `< 3` the stage `implement` runs at most three times: a task returns to it twice, and after the third failed check no transition matches.

A stage publishes with `publish` (from 0.2). It names a source whose changes the engine publishes, or with `content` a field of a result:

```yaml
implement:
  agent: builder
  publish: { source: acme/api }            # the changes of the run, as the branch of the task
announce:
  action: { run: "true" }
  publish: { connector: blog, content: task.results.write.post }   # a text that an earlier stage wrote and a person approved
```

Rules for definitions:

- The engine publishes a JSON Schema for every file type and rejects unknown keys.
- A schema that a definition declares, for a result, for the inputs of a task or for the payload of a gate, is written in the dialect 2020-12 of JSON Schema. A schema that names another dialect with `$schema` is refused. The root of a result is a plain object. `format` is a note, as that dialect has it: the engine does not check it, and `nigel validate` warns where a schema uses it. A check is written as a `pattern`. **Why.** The check of a format would run on another pattern engine than the bounded one (see [Libraries](implementation.md#libraries)).
- `nigel validate` checks a definition without applying it. It also checks the names that expressions read, such as `result.pr_url` and `gates.plan_approval`, against the stages, gates and result schemas of the definition. The check follows the `properties` of an object and the `items` of a list. A part under `oneOf`, `anyOf` or `$ref`, and one with `additionalProperties`, is reported as not checked. It warns when a person is asked only on the word of the agent that is judged (see [The process](tasks-and-process.md#the-process)).
- `nigel apply` validates and then applies the whole definition as one unit. If validation fails, the previous definition stays active.
- **`nigel apply` shows what changes.** It lists every file that differs from the active definition. From 0.2 it also prints what differs in control: a gate with its `who`, `when`, `subject`, `count`, `not_creator`, `object` and `on`, a transition that passes a gate, a host, a named secret and the stage that gets it, a tool of the provider, a sandbox provider, an image, a source, a `publish`, a command of `setup`, of `start` or of an action, a permission rule, a budget and `allow_external`. It marks each change that widens what a run can reach.
  - From 0.2 the list is stored with the snapshot. At the command line `nigel apply` then asks for a yes unless `--yes` is given, and `nigel apply --dry-run` prints the list and applies nothing.
  - When the list of what widens is not empty, the call to the API carries the digest of the list. A client that did not show the list can therefore not apply it.
  - **Why.** The folder that is applied lies in the repository that agents change. One changed line can take a gate away or add a host, and the person who applies would not see it among the other lines.
- Each applied definition is stored as a snapshot. A task keeps the snapshot it started with, even after a newer one is applied. A snapshot also records what an upgrade needs (see [Upgrades](implementation.md#upgrades)).
- `connector: github` names a connector instance. Connector instances are not part of the definition (see [Signals and triage](tasks-and-process.md#signals-and-triage)).
- `name` in `project.yaml` is the label of the project. The project has an id of its own, and the name can change (see [Tasks and the thread](tasks-and-process.md#tasks-and-the-thread)).
- `retention.stream` in `project.yaml` says how long the stream events and the raw transcripts of a task that has ended are kept. Without it they are kept. Process events are always kept (see [The event contract](tasks-and-process.md#the-event-contract)).
- An environment can set `warm`, the time for which a session stays open after a question, for example `warm: 30m` (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). Without it the default of the provider holds (see [Default numbers](implementation.md#default-numbers)).
- A definition folder may hold a symbolic link only when its target lies inside the repository that holds the folder, or inside the folder when no repository holds it. `nigel validate` refuses any other link. The command line names that root. The core is given a folder and knows no repository. **Why.** A link is one line in a change, and a link to a place outside would copy what lies there into the definition snapshot and into every sandbox that gets the skill.
- A definition has limits on the number and the size of its files (see [Default numbers](implementation.md#default-numbers)). `nigel validate` refuses a definition that passes one.
- `nigel validate` warns about an image that is named by a tag and not by a digest. `run.spec` records the digest of the image that ran (see [The event contract](tasks-and-process.md#the-event-contract)).
- `nigel validate` says what it did not check, for example a host that only a connector instance knows, or a command whose text it read and whose effect it cannot see.
- Against a deployment, `nigel validate` also names each secret that the definition names and the deployment has not stored, and each environment that no connected runner can serve.
- Fields that hold a condition or a value (`when`, `url`, `env` values, and from 0.4 `for_each` and the values of `with`) are plain CEL expressions. There is no text templating. Prompts are plain text; an agent reads the task's inputs with a tool (see [What an agent can do](tasks-and-process.md#what-an-agent-can-do)).

## Tests of a definition

A definition folder can hold cases in `tests/<name>.yaml`. A case runs the process through the real engine, with the fake harness and the fake sandbox, and without a model.

```yaml
# tests/merged.yaml
task: { title: Fix the typo in the README, labels: [agent] }
stages:                       # what each stage hands in, one value for each entry
  plan: [{ plan: Change one word. }]
  implement: [{ pr_url: "https://example.test/acme/api/pull/7", commit: 4f2a9c1 }]
  check: [{ ok: true, exit_code: 0 }]
gates:
  plan_approval: approve
  merged: { event: pull_request.closed, payload: { merged: true, head: 4f2a9c1 } }
expect:
  path: [plan, implement, check, end]
  state: finished
```

- `nigel test <dir>` runs every case and names each one that ends in another way than it expects. It needs no runner, no model and no login.
- A case gives a result for each entry of a stage and a decision for each gate. In the place of a result it can give the reason of a failed run. It expects the path of the stages and the end state, and it can expect the reason of a decision. The task of a case starts at the start of the process, unless `task.start` names another stage, as `nigel task create --start` does.
- A case is no part of the definition snapshot.
- **Why.** `nigel validate` shows that the names fit. Only a run shows that a rejected plan goes back to `plan`, and that the last failed check ends at a person. Without such a test a change to a process is tried on a real task.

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
- The runner writes each skill into the folder where the harness looks for skills. The harness adapter names that folder.
- The runner names the file of every skill in the prompt. The agent therefore reads the skills of its stage even when the harness would not load them by itself.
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

A prompt asks; it does not enforce. What must hold is checked by a later stage: a reviewing agent with its own skill hands in findings, and a transition or a gate blocks on them (see [The process](tasks-and-process.md#the-process)).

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
      to: announce
    announce:
      agent: writer
      prompt: Write the release note for the merged change.
      result: { type: object, required: [note], properties: { note: { type: string } } }
      to: end
```

- A pack has a `pack.yaml` with its name, its version and the nigel versions it works with, and the folders `processes/`, `agents/` and `skills/`. A process of a pack is run as a sub-process (see [Loops, parallel stages and sub-processes](tasks-and-process.md#loops-parallel-stages-and-sub-processes)).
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
