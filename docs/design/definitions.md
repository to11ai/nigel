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
retention: { stream: 90d }                   # how long the output of a finished task is kept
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
        required: [pr_url]
        properties:
          pr_url: { type: string }
      artifacts:
        - url: result.pr_url
      to: check
    check:
      action:
        run: npm test
        environment: docker-node
      gates:
        merged:
          kind: signal
          on: { connector: github, event: pull_request.closed }
          when: result.ok
          timeout: 14d
      to:
        - stage: end
          when: result.ok && gates.merged.payload.merged
        - stage: implement
          when: "!result.ok && task.visits.implement < 3"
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

Rules for definitions:

- The engine publishes a JSON Schema for every file type and rejects unknown keys.
- `nigel validate` checks a definition without applying it. It also checks the names that expressions read, such as `result.pr_url` and `gates.plan_approval`, against the stages, gates and result schemas of the definition. It warns when a person is asked only on the word of the agent that is judged (see [The process](tasks-and-process.md#the-process)).
- `nigel apply` validates and then applies the whole definition as one unit. If validation fails, the previous definition stays active.
- Each applied definition is stored as a snapshot. A task keeps the snapshot it started with, even after a newer one is applied.
- `connector: github` names a connector instance. Connector instances are not part of the definition (see [Signals and triage](tasks-and-process.md#signals-and-triage)).
- `name` in `project.yaml` is the label of the project. The project has an id of its own, and the name can change (see [Tasks and the thread](tasks-and-process.md#tasks-and-the-thread)).
- `retention.stream` in `project.yaml` says how long the stream events and the raw transcripts of a finished task are kept. Without it they are kept. Process events are always kept (see [The event contract](tasks-and-process.md#the-event-contract)).
- A definition folder may hold a symbolic link only when its target lies inside the repository that holds the folder, or inside the folder when no repository holds it. `nigel validate` refuses any other link. The command line names that root. The core is given a folder and knows no repository. **Why.** A link is one line in a change, and a link to a place outside would copy what lies there into the definition snapshot and into every sandbox that gets the skill.
- A definition has limits on the number and the size of its files (see [Default numbers](implementation.md#default-numbers)). `nigel validate` refuses a definition that passes one.
- Fields that hold a condition or a value (`when`, `url`, `env` values, and from 0.4 `for_each` and the values of `with`) are plain CEL expressions. There is no text templating. Prompts are plain text; an agent reads the task's inputs with a tool (see [What an agent can do](tasks-and-process.md#what-an-agent-can-do)).

## Skills

A skill is a folder with a `SKILL.md` file and optional further files. It holds the instructions for one kind of work, for example how to question people about a plan. An agent file lists the skills that the agent gets:

```yaml
skills: [grilling, tdd@stable]
```

- A name is looked up in the definition's `skills/` folder first and then in the **skill registry**.
- The skill registry belongs to the deployment, and all its projects share it. `nigel skill store <name> --dir <folder>` saves a new version. A label such as `stable` points at one version. A reference without a label means the label `latest`.
- `nigel apply` resolves every reference to one version and stores the skill's files in the definition snapshot. A running task therefore keeps the skills it started with.
- A stage can add skills to those of its agent with its own `skills` list. One agent can then do several kinds of work, for example write a spec in one stage and review code in another.
- The runner writes each skill into the folder where the harness looks for skills. The harness adapter names that folder.
- The runner names the file of every skill in the prompt. The agent therefore reads the skills of its stage even when the harness would not load them by itself.
- A skill that was written for a chat works unchanged. The agent is told that "the user" means the people on the task, and that the stage prompt wins where it disagrees with a skill.
- The registry needs no outside account. Other skill sources can be added later as plug-ins.

**Where instructions go.** An agent learns what it needs from four places. The example is a product that writes content.

| What the agent must know | Where it goes | Example |
| --- | --- | --- |
| Who it is and how it always behaves | The body of the agent file. The harness gets it as the system prompt, or in front of the first message when the harness has no such setting. | "You write for acme. Use plain words. Make no claim without a source." |
| How to do one kind of work | A skill, listed in the agent file or on a stage. Several agents and projects can share it, and a task keeps the version it started with. | `brand-voice`: the style guide, the word lists, good and bad examples |
| What to do in this step | The stage prompt | "Write the launch post from the approved outline." |
| The facts of this piece of work | The task and the results of earlier stages | The brief, the outline |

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
- Packs live in the registry of the deployment, next to the skills. `nigel pack store <dir>` saves a version. A reference names a version or a label.
- `nigel apply` resolves every reference to one version and stores the pack's files in the definition snapshot, as it does for skills. It lists the files of each pack that differ from the active definition. A running task keeps the packs it started with.
- A project does not change a part of a pack. It uses the part as it is, or it writes its own.
- A pack holds commands and instructions. Adding one runs its author's commands on your runners. A deployment therefore adds only packs that it trusts, and reads what changed before it applies a new version.
- A pack is definition content, and a [plug-in](plug-ins.md) is code. Other sources of packs can be added later as plug-ins, as for skills.
