# Roadmap

## Milestones

nigel is built with nigel. The first release is the smallest engine that can take work on its own repository from an idea to a merged pull request. Everything after it is built as nigel tasks.

| Milestone | Who it is for, or what it proves | What it adds |
| --- | --- | --- |
| **0.1 nigel builds nigel** | One person on one machine, at the command line | Definitions, tasks and threads, the enforced process, runs with leases, the local sandbox, Claude Code through ACP, the agent tools, questions in rounds, comments that reach an agent during a turn, redirect, approvals bound to a digest of what was approved, a harness that takes no settings from the person or from the workspace, runs that a stopping runner gives back, actions that are not run twice unless that is safe, tasks that wait for other tasks, skills from the definition folder, results of action stages checked against a schema, names in expressions checked before a task runs, ids that are unique everywhere, events with a class, a version and a published schema, a record of what each run was given, hashes that show a later change to a thread, three trust levels for text, output that is safe to store, results of actions handed in through a file, limits on results and expressions, a database password that `nigel up` creates |
| **0.2 The boundary** | An agent that misbehaves cannot approve, cannot reach a long-lived credential and cannot send data where it likes | The Docker sandbox with safe defaults, a runner in a process of its own and on other machines, a credential for each runner, stored secrets, a relay that holds the model credential and enforces budgets, credentials kept out of the sandbox by a proxy, outbound traffic denied by default, the GitHub App, sources that the runner fetches, publishing by the engine, tools of a connector that write for an agent, users, roles and tokens, approvals by role, permission requests to people, permission requests bound to the exact call for a harness that runs split, Codex as the second harness, the conformance kits for harnesses and sandboxes, token budgets, budgets in money from a price table, usage events that count only once, a check inside an agent stage that keeps writing, testing and fixing in one session, the decision on the split placement |
| **0.3 Teams** | A team in Slack and GitHub | The board interface with its conformance kit, the Slack and GitHub connectors, connectors that receive by webhook or by polling without an inbound port, signals and triage, deliveries deduplicated on their signed content, tasks that start on a schedule, several people who watch and steer one task together in its Slack thread (comment, answer, approve, stop, redirect), questions put to several people, typed replies that count as answers, a one-click request for access, buttons bound to one approval request, writes that are safe to repeat, a link to the thread in the first message of a task, the skill registry, task inputs declared with a schema and filled from a signal or the command line, a gate that asks a person for a typed answer, a read-only web page for one thread, limits per project |
| **0.4 Speed and scale** | Runs start fast, and more than one of everything works | Git worktrees as the workspace of the local sandbox, snapshots of prepared environments, the warm pool, one provider with snapshots, kept sandboxes and resumed sessions, stages that share one session, permission rules of a stage, stages that run at the same time, one run for each item of a list, processes inside a process, packs of processes, agents and skills, the plug-in manifest with upgrade steps for stored settings, plug-ins loaded from packages, a wait for the provider's quota that uses up no attempt, a retry after an outage of the model provider, a cleanup step after a task ends, a nightly test of each harness against the real thing, a measured decision on native adapters for Claude Code and Codex |
| **0.5 Measure** | Teams that tune their agents | Numbers from the thread (cycle time, rework, active time, tokens) per stage, per model and per version of a definition, scorers and judge steps, reports that turn the thread of a finished task into a document, benchmarks that replay recorded tasks against a changed definition, tests of the text that agents read against real models, harness tests against a second model |
| **0.6 Console** | Everyone who watches the work | A web UI on nigel's own board: what waits on you, live view and replay, where each task is in its process, and why each transition happened |

**Why the boundary comes before teams.** Teams bring text from outside: issues and messages that anyone can write. An agent that reads such text must not be able to approve, to reach a long-lived credential or to send data where it likes. The boundary therefore exists before the connectors do.

The first version is complete with 0.3. Work is tracked in [GitHub issues](https://github.com/to11ai/nigel/issues), one milestone per release. The repository holds no plans: a plan belongs to its issue.

## 0.1: nigel builds nigel

The definition is the folder `.nigel/` of this repository. Everything runs on one machine and is driven from the command line. `nigel up` starts the control plane, a runner and a database with one command, and `nigel apply .nigel` applies the definition.

The stages below are files in `.nigel/`. The engine's code names none of them, and another product declares other stages.

**A feature** is an idea that is not specified yet. Its task starts with `nigel task create --start grill` and ends when its issues exist.

1. At `grill`, Claude Code asks questions in rounds, and the person answers with `nigel task answer`. The session stays open between rounds. The stage ends with a list of decisions.
2. At `spec`, the agent writes the spec and hands it in. The engine attaches it to the task as a document.
3. At `spec_review`, a second agent that cannot change files reviews the spec. It hands in findings, each with a severity. A critical or high finding sends the task back to `spec`. Otherwise the task waits until the person approves or rejects the spec.
4. At `issues`, the agent splits the approved spec into issues, one per pull request, and creates them. Each issue is then started as its own task. A task for an issue that depends on others is created with `--needs` and starts when they are finished. In 0.1 a person starts these tasks. From 0.3 a label on the issue starts its task.
5. A last action opens a pull request when the earlier stages changed the glossary.

**An issue** is the spec for one pull request. Its task starts at `triage`, the default.

1. At `triage`, the agent classifies the task, reproduces a bug, and says whether the change is security-relevant. It also says whether the task is small: the request shows its whole effect, as with a changed wording or a changed default. A small task goes on to `implement` without a plan.
2. At `plan`, the agent hands in a plan: the steps with their files, the tests and the risks.
3. At `plan_review`, the reviewing agent checks the plan against the code. A critical or high finding sends the task back to `plan`. Otherwise the task waits until the person approves or rejects the plan.
4. At `implement`, the agent works on the branch `task/<task id>`, pushes it and hands in the commit. Every later stage works on exactly this commit. When nothing has to change, or the agent cannot go on, it says so, and the task needs a decision.
5. The `check` action runs the project's checks in a fresh workspace and without a model. On failure the task returns to `implement`, and the agent gets the end of the failed output.
6. The `measure` action reads the commit in a fresh workspace and without a model: which files it changed and how many lines. A rules file names the paths and the number of lines that a small change may have, and the paths that are security-sensitive. A commit that touches a security-sensitive path is never small. When the commit is not small and the task has no plan, the task waits for the person. The person is shown what `measure` found, and approves or rejects that the task goes on without a plan. After a rejection the task goes back to `plan`.
7. At `review`, the reviewing agent reviews the change. The review is left out when triage called the task small and `measure` found the commit small. A `security` review follows when triage marked the change as security-relevant or `measure` found a security-sensitive path. A critical or high finding sends the task back to `implement`.
8. At `conformance`, the reviewing agent compares the commit with the approved plan, step by step. The person reads the report and decides, also when it names no deviation: the word of the reviewing agent alone does not decide whether a person looks. A task that has no plan leaves this stage out.
9. The `pull_request` action opens the pull request, and the engine attaches it as an artifact. The task then waits for the merge. In 0.1 the person reports the merge with `nigel task signal`. From 0.3 the GitHub connector does this.
10. At `outcome`, the agent compares what the task asked for with what was merged.

**Why.** A plan with its approval and a review cost time and tokens on every task. A small change needs neither, because the person who merges sees its whole effect in the pull request. The agent's word alone does not leave out the review: triage judges the request before any code exists, the `measure` command judges the commit, and both must say small. The plan is left out on triage's word, because no code exists yet that a command could measure. `measure` makes up for that: a commit that is not small goes on without a plan only when the person says so. The security review depends on the commit for the same reason. Triage can only guess what a change will touch.

While an agent works, `nigel task comment` reaches it during the turn, and `nigel task redirect` interrupts it and gives it a new instruction in the same session.

From 0.4 the stages that one agent does one after another share one session (see [Stages that share a session](design/tasks-and-process.md#stages-that-share-a-session)): `grill`, `spec` and `issues` of a feature, and `triage`, `plan` and `implement` of an issue. The agent that asked the questions then writes the spec, and the agent that looked into an issue plans it and builds it.

- Until 0.4 two agents do the three stages of an issue, because the one that plans may not change code, and two agents cannot share a session. From 0.4 one agent does them. The stages `triage` and `plan` then have permission rules of their own, which deny what the planning agent is denied today (see [Control at the edges](design/runs-and-sandboxes.md#control-at-the-edges)).
- The agent that builds then knows more than the plan that the person approved. `conformance` still compares the commit with the approved plan, in a session of its own.
- Every review stage and `outcome` keep a session of their own, because they judge the work.

A task returns to `implement` at most three times. After that, and whenever no transition matches, the task needs a decision from the person. `nigel task tail <id> --from-start` replays the whole history, including each transition and the values it used.

The stages `grill`, `spec` and `plan` use three skills from [mattpocock/skills](https://github.com/mattpocock/skills), unchanged: `grilling`, `to-spec` and `domain-modeling`. The last one keeps the project's glossary up to date. Each review stage has a rules file that says what to check, what blocks, what only warns and what must not be flagged.

The following checks must also pass:

- **Findings.** A spec or a plan with a critical or high finding never reaches the person.
- **Small.** A task that triage called small reaches `implement` without a plan. When its commit is larger than the rules file allows, the task waits for the person. After an approval the review runs all the same. After a rejection the task goes back to `plan`.
- **Security by the commit.** A commit that touches a security-sensitive path gets the `security` review, also when triage did not expect it.
- **One commit.** The check, the measurement, the reviews and the pull request use the commit that the agent handed in. A commit that was not pushed fails the run.
- **Fence.** The agents use a GitHub account of their own. The repository lets a change reach `main` only through a pull request with one approval, and an account cannot approve its own pull request. A merge is therefore always the act of a person, also when an agent ignores its instructions. This holds when no login of a person who can approve or merge is reachable from a run.
- **Crash.** Kill `nigel up` during a run and start it again. The lease expires, the run is queued again, and the task either finishes or needs a decision. It never hangs.
- **Stop.** Stop `nigel up` during a run and start it again. The run was given back, it is claimed again, and no attempt was used up.
- **Cut off.** Kill `nigel up` while an action runs that does not declare `retry: safe`. After the start the action is not run a second time, and the task needs a decision that says that the outcome is unknown.
- **Stale approval.** Approve a plan with the digest of the plan before it. The engine refuses the decision and records it.
- **Own settings.** Put a settings file that allows everything, a command hook and an instruction file into the home folder and into the workspace, and export a key in the shell profile. The session takes up none of them, and `gh auth status` inside a run finds no login.
- **Mode not confirmed.** The fake harness reports another permission mode than the spec names, once after the start and once after a resume. No prompt is sent, and the run counts as one that could not run.
- **Late answer.** Answer a question after the warm period. The work continues in a fresh session, which gets the questions and answers from the thread.
- **Budget.** A run that passes its time limit is stopped, and the task needs a decision.
- **No tokens.** The action stages start no harness.
- **Misspelled name.** A transition that reads a field that no result declares fails `nigel validate`, which names the file and the path. No task has to run to find it.
- **Fresh ids.** Wipe the data folder and start again. The first task gets an id that no earlier task had, and its branch is new.
- **Binary output.** A command prints a zero byte, a character that is split across two reads and a secret that is split across two reads. The run goes on, the thread holds text that can be read, and the secret is masked.
- **Long output.** A command prints more than the cap. The thread holds the beginning and the end of the output and says how much was left out, and the agent gets the end.
- **Result file.** A command prints a line of JSON and writes nothing to the file that `NIGEL_RESULT_FILE` names. Its result holds `ok` and `exit_code` and nothing else.
- **Judge.** The commit under review changes an instruction file, a rules file and a skill. The review and `measure` follow the files of the base and of the definition snapshot. The reviewing agent reads the changed files as part of the change.
- **Own report.** A definition has a gate whose `when` reads only the result of its own agent stage. `nigel validate` warns about it and names the file and the path.
- **Link out.** A definition folder holds a symbolic link to a folder outside the repository. `nigel validate` refuses it.
- **What a run was given.** After a run, the thread holds the prompt of the run and the digests of its instructions and skills. It holds no value of a secret.
- **Changed thread.** Change the payload of one stored event by hand. `nigel task verify` names the event.
- **Database password.** A connection to the database of `nigel up` with the default password of the library is refused.

0.1 leaves these out on purpose: connectors and signals, users and roles (one local user holds every role), the stop level, typed replies that count as answers, the Docker sandbox, a second harness, token budgets, kept sandboxes and the skill registry.

## The first version: acceptance test

This is the acceptance test for the first version. It uses the example definition from [Definition files](design/definitions.md#definition-files).

1. A person labels a GitHub issue `agent`. A task starts at `plan`. The configured Slack channel gets a new thread.
2. A runner with Docker claims the run and starts Claude Code. The agent reads the issue and asks a question.
3. The question appears in the Slack thread. A teammate replies. The agent gets the answer with the teammate's name and continues.
4. The agent hands in `{ plan }`. Slack shows the plan with Approve and Reject buttons. A click by someone who is not an approver is refused and recorded. An approver approves.
5. The task moves to `implement`. The agent pushes the branch `task/<task id>`, opens a pull request and hands in `{ pr_url }`. The engine attaches the pull request as an artifact and adds its key to the task.
6. The `check` action runs the tests on the pushed branch, in a fresh sandbox and without a model. On failure the task returns to `implement`, at most three times. On success the task waits for the pull request to be closed.
7. A person merges the pull request. The GitHub event answers the gate and the task finishes. Slack and the issue get the pull request link.
8. `nigel task tail <id> --from-start` replays the whole history, including each transition and the values it used.

The following checks must also pass:

- **Swap.** Change the harness to Codex in the agent file and the sandbox to local in the environment file, and take the `network` entry out. The same path passes with no other change.
- **Crash.** Kill the runner during a run. The lease expires, the run is claimed again, and the task either finishes or needs a decision. It never hangs.
- **Duplicate.** Deliver the same webhook twice. One task exists. A new comment on the same issue lands in the same task.
- **Own events.** Add a signal file that matches opened pull requests. The pull request that the agent opens does not start a task.
- **Boundary.** A command inside a run prints every variable and every file that it can read, and it calls a host that is not on the list. It finds no credential that lives longer than the attempt and no token of a user. The call is refused, and the thread names the host.
- **Own approval.** A command inside a run tries to approve the open gate of its own task, through the API and through the command line, with everything that it can read. Every try is refused, and the gate stays open.
- **Late answer.** Answer the question after the warm period. The work continues in a fresh sandbox and a fresh session, which gets the questions and answers from the thread.
- **Closed without merge.** Close the pull request without merging. The task needs a decision.
- **Budget.** A run that passes its time limit is stopped, and the task needs a decision.

## Not decided yet

The choices for milestone 0.1 are in [Implementation](design/implementation.md). These points are still open:

- The transport of the runner protocol (WebSocket or long-polling) and its exact messages.
- The normalised payload of each connector event, and the Slack and GitHub client libraries.
- Whether a plug-in can also be a separate executable in any language, tested from outside by one command. Sandbox providers are the first candidate.
- Exact plug-in signatures. They are final when the conformance kits ship.
- Default numbers for kept sandboxes: the retention period and the first-claim time for a continuation.
- Whether the warm period depends on the adapter: short when the harness can resume a session by itself, long when it cannot.
- Whether a harness that started before its run can be given the variables of the run (see [Runs, runners and workspaces](design/runs-and-sandboxes.md#runs-runners-and-workspaces)). Claude Code has a variable that names a file, and it reads that file before every command. For Codex, the shell that runs its commands can read such a file when it starts. Both were read and not tried, with or without the ACP wrappers.
- The default limits of a container for memory, processor time and processes, and the part of a machine that a runner keeps for itself.
- How the hashes of stream events are chained once stream events leave the lock of the task. In 0.1 every event names the event before it in the thread (see [What the thread proves](design/tasks-and-process.md#what-the-thread-proves)).
- Whether a thread can be exported with its hashes and checked without the database, and whether the hash of the last event of a finished task is written to a place outside nigel, for example into the last message on a board. Without the second, nothing shows that someone with the owner role of the database rewrote a whole chain (see [What the thread proves](design/tasks-and-process.md#what-the-thread-proves)).
- What the limits of a project in 0.3 count, and what happens to a signal that passes one.
- Whether a hosted sandbox service can carry the traffic of a sandbox to the runner's proxy over the connection that the runner opened. It was read and not tried.
- Whether the formats of model providers that the relay speaks are a kind of plug-in.
- Whether Claude Code and Codex run split in 0.2 (see [What an agent can reach](design/runs-and-sandboxes.md#what-an-agent-can-reach)). A first test with Claude Code passed. It ran with its own tools and settings switched off and with five tools that the client served into a container. A small task finished in five of five runs, with a quarter of the input tokens that the same task took with the harness's own tools. A message during a turn, an interrupt, a permission request for every call and model traffic through a relay all worked. Not yet known: larger tasks, work that needs sub-agents or commands in the background, the harness in a sandbox of its own, and everything about Codex. A harness moves to the split when it passes the kit and its results on recorded tasks are no worse than inside.
- Whether the hosted agent service moves into 0.4. It does when a product without a repository, such as a content factory, is the next one that is built on nigel. A first test passed: the `plan` stage of the example definition ran through Claude Managed Agents with nigel's tools as custom tools. A question, a comment during the turn, an interrupt with a new instruction, a refused tool call and an attach from a second process all worked. Not yet known: how long a waiting session is kept, and how the mode with tools on your own machines behaves.
- Whether tasks share anything after they end, and in what form. One candidate is a typed record: a stage writes a named, versioned record with a schema, and a later task reads it with an expression.
- Whether the judge step comes with 0.3 and not with 0.5 (see [The process](design/tasks-and-process.md#the-process)). From 0.3 work enters as free text, for example as a mention in Slack, and a signal file names the one stage at which every such task starts. An agent stage must then read the text and say where the task goes, which takes a sandbox and a run for one question. A judge step at the entry would answer it with one call.
- Whether `create_task` takes a key that says what the new task is about. A task that starts on a schedule and looks for faults finds the same fault again at its next start, and it creates a second task for it. With a key, the engine would create no second task while a task with that key is open, as triage does with the keys of a signal (see [Signals and triage](design/tasks-and-process.md#signals-and-triage)).
- Whether a harness asks again for a kind of call that it was denied or allowed in an earlier turn of the same session. The permission rules of a stage rest on this when stages share a session (see [Control at the edges](design/runs-and-sandboxes.md#control-at-the-edges)). It was not tried.
- The build and packaging for a published release.

## Later

These are planned after the milestones above, in no fixed order.

- Taking over a sandbox by hand.
- A private form on a board for storing a secret, so that nobody types a value into a thread.
- Proposals that turn repeated agent work into action steps.
- Rules written as code by product builders (see [Not in the first version](design/overview.md#not-in-the-first-version)).
- Single sign-on. Until then a user authenticates with a personal token (see [People: watching and steering](design/people-and-boards.md#people-watching-and-steering)).
- Tasks that start other tasks and wait for them: a limit on how many, a rule for what one failed task means for the rest, and a gate that closes when they are finished.
- Time: a gate that waits until a set time, and a mode for tasks that run with nobody there, in which an agent records its open questions in its result instead of asking.
- A check with a third outcome, "could not tell", that runs again under a limit of its own.
- In nigel's own definition: artifacts that name what they were made from, and an action stage that checks coverage, for example that every requirement has an issue.
- A hosted agent service as the third harness: Claude Managed Agents, first in the mode in which Anthropic hosts the container, then in the mode in which the tools run in a sandbox of your own (see [Where a run executes](design/runs-and-sandboxes.md#where-a-run-executes)).
- More plug-ins: more sandbox providers (hosted services, microVMs, Kubernetes), more connectors (Linear, generic webhooks), and skill sources outside the deployment. A registry for plug-ins, and signing.
- Agents that nigel did not start claiming tasks.
- A board plug-in that mirrors task threads into Vercel Board. Whether nigel also serves that board's protocol is looked at again when the protocol is stable.
- Several control-plane processes, and several organisations in one deployment.
