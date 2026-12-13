# Plug-ins

The parts of nigel that can be exchanged, how they are described, and the interface of each.

## One frame for every plug-in

A harness, a sandbox, a connector and a board do different things, so each kind keeps an interface of its own. What they share is how a plug-in is named, described, configured and checked. That shared part is one frame.

**Why.** Projects with plug-ins from outside authors all ended up with such a frame: a name, a version, the kinds provided, a schema for settings, and the host version that fits. None of them merged the behaviour of different kinds into one interface. The parts that were costly to change later were names, an interface once others used it, and trust defaults. A package split, a registry and signing were added later without harm.

**Where a plug-in lives.** Every plug-in lives in the repository of nigel: one of ours, one that a pull request added, or one in a fork or a local checkout. nigel loads no plug-in from a package or from a folder outside. A developer who needs another plug-in adds a folder and one line in the list of the built-in plug-ins. **Why.** One lock file then gives every plug-in the copy of Effect that the engine runs on, so an interface can be written with Effect as all other code is, and a plug-in is reviewed and tested like the rest of nigel ([decision record](../adr/0003-plug-ins-live-in-the-repository.md)).

**The manifest.** Every plug-in has one manifest. It declares:

- its name;
- what it provides: one or more of harness, sandbox, connector and board, each with a name and its capabilities;
- a schema for its settings, with the secrets marked, and the version of that schema;
- upgrade steps for its settings. When the schema changes, each step turns the settings that were stored under an older version into the next one. Steps only go forward;
- for each part, the process that runs it: the control plane or the runner. A connector can have a part in both: the control plane makes the credential for an attempt, and the runner fetches sources and applies the connector's rules in the proxy. A long-lived credential of a connector never reaches a runner.

**How a plug-in runs.**

| Kind | Form | Why |
| --- | --- | --- |
| Harness | Data, when the harness speaks the Agent Client Protocol: a command, its flags, its capabilities, the session settings that make it ask for permission, and what its wrapper says outside the protocol (see the ACP adapter in [Plug-in interfaces](#plug-in-interfaces)). Code is the way out for a harness that needs more. | The protocol is the boundary, and the harness is a process of its own already. |
| Sandbox, connector, board | TypeScript code of this repository, in the process that hosts it. | It is the simplest form to write and to type. A plug-in in the process has no isolation. It reaches a deployment only with the code of nigel: by a pull request, or in a fork that the operator chose. |

A form for plug-ins in other languages, as a separate executable that is tested from outside, is not decided (see [Not decided yet](../roadmap.md#not-decided-yet)).

**Rules that hold from the first version.**

- A definition refers to a plug-in by its name: `harness: { type: claude-code }`, `sandbox: local`, `connector: github`. The name of a published plug-in never changes.
- Every plug-in uses the interface of its kind. There is no second, internal way.
- An interface is written with Effect. No type of an outside protocol, such as ACP, and of no library but Effect appears in it. **Why.** A plug-in whose interface names a type of a library must run on the copy of that library that the host loaded, because two copies of Effect share no fiber, no logger and no schema. Every plug-in lives in this repository, so all of them run on one copy. A protocol from outside changes when its authors change it, and a harness without ACP must fit the same interface.
- A capability is true only when it works, and the conformance kit tries every capability that a plug-in declares.

**When.** 0.1-alpha checks one pinned configuration of Claude Code, its wrapper and the ACP v2 library. In 0.1 qualification covers single-agent tool policies on that harness. A test must show both that the requested tools work and that excluded tools cannot be used. The evidence belongs to the exact versions and configuration tested. A change needs a new check. Qualification across harnesses and the conformance kits for harnesses and sandboxes come in 0.2, with the kit for the Access part of a connector. The kits for boards and for the Receive part of a connector come in 0.3. The manifest and one command that runs the conformance kit for whatever a plug-in provides come in 0.4.

## Plug-in interfaces

Each interface ships with a **conformance test kit**, so anyone who writes a plug-in can check it. The sketches below show the shape; exact signatures are not final. A function of an interface gives an effect, and a session and a sandbox live in the scope in which they were made: the end of that scope ends them, so no interface has a method that closes or destroys (see [How the code uses Effect](implementation.md#how-the-code-uses-effect)).

**Harness adapter**

```ts
interface HarnessAdapter {
  name: string
  engineTools: "http" | "call"
  skillsFolder?: string                    // relative to the configuration folder
  versions?: readonly string[]              // one name@version for each pinned part
  capabilities: { resume: boolean; injectMidTurn: boolean; interrupt: boolean;
                  permissionRequests: boolean; usage: boolean;
                  isolatedSettings: boolean; modelRoute: boolean; clientTools: boolean;
                  backgroundList: boolean;     // it reports what still runs in the background
                  compaction: boolean;         // it reports when it shortens the context
                  subAgents: boolean }        // qualified for native delegation
  start(spec: SessionSpec): Effect<Session, HarnessStartError, Scope>
}
interface SessionSpec {
  sandbox: Sandbox
  delegation: boolean                       // the decision for this attempt
  instructions: string
  model?: string
  env: Readonly<Record<string, string>>     // the whole environment of the harness
  tools: EngineTools                        // address, token, list of tools, call and connected
}
interface Session {
  events: Stream<HarnessEvent, HarnessError>   // messages, tool calls, usage, permission requests, state
  raw: Stream<Uint8Array>                      // what the harness sent, before the translation
  send(message: string, key: string): Effect<"during_turn" | "next_turn" | "not_delivered", HarnessError>   // returns when the agent has the message
  interrupt(): Effect<void, HarnessError>
  decidePermission(requestId: string, decision: "allow" | "deny"): Effect<void, HarnessError>
}
```

- **One way to send.** `send` returns when the agent has the message. It says whether the message joined the running turn or started the next one, and the engine records that in the thread and tells the sender. The runner calls `send` during a turn only when the adapter declares `injectMidTurn`. Otherwise the runner holds comments until the turn ends. If a turn starts between the check and the call, an adapter without `injectMidTurn` holds the message until the session is idle. Repeating a `key` retrieves the original answer without sending the message again. If the runner interrupted the call before the agent took the message, that answer is `not_delivered`.
- Interrupting a `send` withdraws a message the adapter still holds. A message the agent already received stays delivered. **Why.** A turn can ask a question or hand in a result while a reminder waits in the queue.
- **Why one method.** With one method for the next turn and one for the running turn, the engine had to know whether a turn runs before it called, and a turn can end between the check and the call.
- **State.** A session reports that the agent works, that it waits for a decision, or that it is idle. With idle it gives the reason why the work stopped and what still runs in the background. It marks a turn end `unprompted` when the turn started by itself and took no message. **Why.** That turn can end ahead of a queued send. The runner must distinguish it from a short reply that ends before the sender sees the receipt.
- Each `turn_end` gives `delivered`, the number of distinct message keys the agent had received in the session when the turn ended. **Why.** The runner can read the end of a turn after the harness has already delivered a queued reminder for the next one.
- **Why the work stopped** is one of a closed list: the turn ended, it was cancelled, the model refused, a limit of the harness was reached, the login is missing or was refused, the quota is used up, a limit was reached that only the owner of the account lifts, the rate limit was reached, the provider is overloaded, the provider cannot be reached, the provider refuses this harness for good, for example as too old, or a fault. A used-up quota carries the time at which it is free again, when the provider names one. An adapter maps what its harness reports onto this list and never hands on free text as the reason. From 0.1 the thread names the reason, and from 0.4 the engine waits where waiting helps (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).
- **Ready.** The runner sends no prompt until the harness can reach the engine tools. With `http`, the runner waits for `tools.connected`: the server has successfully answered `tools/list` with the token of this attempt. Initialization alone and failed requests do not count. With `call`, the harness uses `tools.call` in the runner and makes no connection. The session is ready when `start` returns. One deadline starts just before `start` and covers discovery too. If it passes, the runner closes the scope and reports `could_not_run`. The first `send` starts a fresh wait for the first event (see [Default numbers](implementation.md#default-numbers)).
  - **Through 0.1** the only MCP server is `nigel`, with exactly its [seven engine tools](tasks-and-process.md#what-an-agent-can-do). Discovery proves a connection, not which tools the harness made available. The [session checks](runs-and-sandboxes.md#what-an-agent-can-reach) cover the harness's own tools too.
  - **External MCP servers (from 0.2).** A server that the agent file lists and that does not start or does not answer fails the run before the first turn, with a reason of its own (`tool_server`), unless the file marks the server as optional. No wait cures a server that is set up wrongly, so such a run is not tried again. The kit plants a tool server of an agent that never answers.
- **A failed start** gives `HarnessStartError` and no session. Its reason is `harness_version` when the harness or its wrapper has the wrong version, `tool_server` when a required server fails, `protocol` for an unreadable handshake or a missing transport, `login` for a missing login, `mode_not_confirmed` when the adapter reads back a different permission mode or none, and `not_started` for other faults including a lost process. A timeout proves neither a protocol fault nor a missing login. The error names the mode requested and the one found, if any, for `mode_not_confirmed`, and holds what was thrown for `not_started`. A confirmed mode that changes later fails the stream with `protocol`.
- **Only a fault of the adapter fails the event stream.** The session gives `HarnessError` when the harness is gone (`harness_gone`) or the adapter cannot read what it sent (`protocol`). A pending send and further calls on the broken session fail with the same error. A fault that the harness or the provider reports ends a turn, even for the reason `error`, and the stream stays open.
- **Permission requests.** The adapter gives each request an id it never reuses in the session, even when the harness repeats a tool id. An interrupt withdraws requests for the work it stops. Closing the session withdraws all requests. A late decision for a withdrawn request does nothing.
- **Notices and compactions.** A session reports a notice of the harness, and it reports that the harness has shortened the context, with a summary if it kept one. Both are events in the thread: `harness.notice` in the stream, and `session.compacted` as a process event. The reminder that follows a turn without a result names the schema of the result again, so an agent whose context was shortened still learns what to hand in. `compaction` says whether a harness reports one. In 0.1 a compaction confirms no insertion and changes no message order. The runner repeats neither the stage prompt nor earlier messages because of it.
- **The end of a turn.** A turn has ended when the session is idle and nothing that the turn started still runs in the background. Until then the agent can start again by itself, for example when a command that it left running ends. So the engine does not yet treat the turn as one without a result (see [The process](tasks-and-process.md#the-process)), and the time of the run counts. Once a result is accepted, the runner waits only until the session is idle. When a run ends, the runner closes the session, and that stops what still runs. The wait after a result has a bound (see [Default numbers](implementation.md#default-numbers)): a session that works on for that time after its newest valid result is interrupted, the run ends as succeeded, and a notice says so. A later valid result starts the time anew. **Why.** The task moves on only when the run has ended, and nobody asked for work after the result.
- **Background work has limits.** A run with open questions waits as soon as the session is idle, whatever still runs in the background. A session that starts again by itself during such a wait works: the runner forwards its events, its time counts as active time, and the warm period starts anew when it is idle again. A session that is idle with background work and without a result gets a limit of its own (see [Default numbers](implementation.md#default-numbers)), and then the reminder. When `backgroundList` is false, the same wait applies before a reminder or `no_result`: an empty list cannot tell the runner that the work has stopped. Before a session is kept without a run, the runner cancels the background work that the harness lists, or it stops the sandbox.
  - A message, a tool call or a permission request shows that work resumed. The runner records notices, usage and compactions without moving the idle deadline. **Why.** A harness can report these after the turn ends without starting another turn.
- **After the result.** From an accepted result until the end of the run, the runner sends no comment into the session. The agent gets such a comment with the output of a failed check. Otherwise the next run reads it. A `send` that the close of a session ends has a third outcome: not delivered. The runner does not confirm such a message, and the thread gets no record of its own for it: the end of the attempt marks it as delivered, and the next prompt of the task holds it.
- **The raw transcript.** A session also hands the runner what the harness sent the adapter, as it came. The runner masks it, compresses it and stores it as one object for each attempt (see [Tasks and the thread](tasks-and-process.md#tasks-and-the-thread)).
- **A resume says whether it worked.** `resume` ends as restored or as not restored. Version 2 of ACP marks the end of the replay, so a replay that held nothing shows. Not restored means a fresh session in the same attempt, and the thread records it. The kit resumes a session whose store was removed. From 0.4 an adapter can declare that its harness resumes from files. The runner then places the stored raw transcript into the configuration folder of the new attempt, so another runner can resume the session. The text from the thread stays the fall-back.

Implementations in the first version:

- **ACP adapter.** Drives any harness that speaks version 2 of the Agent Client Protocol. It is tested with Claude Code and Codex through their ACP wrappers, which serve version 2 next to version 1. The interface must not expose ACP types, so that a harness without ACP can get its own adapter later.
  - **Sub-agents (from 0.2).** With version 2 a wrapper can hand the sub-agents of a harness to the client as child sessions. The adapter folds them into the one `Session`. It answers their permission requests by the same rules, names the sub-agent on each of its tool calls, cancels every child at an interrupt, and never adds the cost of a child to the cost of the run a second time. The kit scripts a child.
  - **What `send` returns.** The protocol does not say whether a prompt joined the running turn. The adapter reads it: when it saw the session idle between the prompt and its reply, the answer is the next turn, and otherwise the running turn. Where a wrapper names the outcome itself, the adapter uses that. The value is a reading and no report.
  - **What a wrapper says outside the protocol.** The protocol leaves some things to each wrapper, so the adapter has a part for each harness, next to the code that every harness shares. That part holds the field that names the model, the field that says why the work stopped with the map of its values onto the closed list, the settings of a session that switch the sources of settings off, and whether the wrapper names the outcome of a `send`. The wrapper of Claude Code names the reason in a field of its own, `errorKind`, in the data of an error. That was read in its files on 2026-12-09, and no test has shown it with the real harness. Until 0.4 this part is code next to the adapter. Whether a manifest can hold it as data is not decided (see [Not decided yet](../roadmap.md#not-decided-yet)). **Why it has a name.** Two projects that drive many agents through one ACP adapter both ended up with such a part for each agent, and in one of them it has about 90 members. A harness that speaks the protocol is therefore not described by its command and its flags alone.
- **Fake adapter.** The [fake](../../packages/engine/src/harness/fake.ts) starts a turn in the scope of the session. `send` answers when the fake takes the message, even when a call to an engine tool still waits for its reply. The script sees the turn number from 1, the message and the session record. The raw transcript holds one line of JSON per event. The fake is used in tests and in the conformance kit. It is also a built-in harness type, `fake`, with one script that hands in a result. The starting definition of `nigel init` names it, so a first task finishes without a model and without a login.
  - The record lists every `send` in `attempts`, including repeats. `messages` and `keys` pair actual insertions in order. `joined` lists those that joined a turn. A repeat shares the first answer, even while it waits. Only a message that starts a turn calls the script and advances its number.
  - By default the fake inserts as soon as the session can take the message and answers at insertion. For each new key, `delivery` can give a test two independent waits. `insert` releases the message for insertion or rejects or cancels it with `not_delivered`. `reply` holds the answer after insertion. The turn at insertion decides the answer, even if work stops or resumes before the reply. A break fails outstanding sends. Closing the scope releases them with `not_delivered`, which on close confirms nothing about insertion.
  - Before a call of an engine tool the fake waits for the reader of the session to take the events before the call. **Why.** The runner can send the events it holds before the call, but cannot see those still in the queue of the adapter. The wait writes nothing to the raw transcript.
  - A permission decision selects the steps for that call before the rest of the script. An interrupt cancels a hanging turn. A stuck turn ignores it until the scope ends. A wait uses the clock that made the fake.
  - An idle step reports the background work and releases held messages in order. Without a delay the fake discards the remaining steps. With one it queues them when the delay expires. They run before later prompts that start a turn, even when a message joins the running turn in the meantime.

**Why version 2 of the protocol.** Version 2 fits what nigel does with a session. A prompt can be sent at any time, and its reply says that the agent has the message. The end of the work is a state of the session and no longer the reply to a prompt. A prompt carries a key, so a repeat is safe. One call resumes a session, replays its history and marks the end of the replay. In version 1 a message for a running agent needs an extension of one wrapper, and a lost reply cannot be told from a lost prompt.

Version 2 is a preview and can still change, so nigel pins the version of the protocol library and of each wrapper. A provider can refuse a pinned harness as too old before the next release of nigel. From 0.2 a deployment can therefore name a newer version of a wrapper in its settings. `run.spec` records that version and the thread says when the kit has not shown it. The override grants no capability of the old version. At each change of a pin, a live run checks that a comment reaches the agent during a turn. The two versions cannot be translated into each other in general. A harness that speaks only version 1 therefore gets a second, thin layer under the same interface. That layer comes in 0.4, when more harnesses arrive.

A hosted agent service, for example Claude Managed Agents, runs the agent loop and the agent's tools on its own side. Its plug-in provides a harness and a sandbox that only work together, and it declares `egressHosts` when the vendor can limit the network of a session to listed hosts. The runner starts no sandbox of its own for such a run (see [Where a run executes](runs-and-sandboxes.md#where-a-run-executes)). It is planned as the third harness, after Claude Code and Codex.

The adapter starts the harness in a mode where it asks for permission, so the engine can decide (see [Control at the edges](runs-and-sandboxes.md#control-at-the-edges)). The adapter also starts the harness with no settings but those of its spec: none of the user that it runs as, and none from the workspace. A run then depends neither on the machine that it runs on nor on what an earlier stage left in the workspace (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)). Each adapter records in its capabilities what its harness reports and supports.

**A harness is not trusted.** Inside, a harness runs next to the code of the task, so every message from it is data from a sandbox. The runner serves the engine tools to it and nothing else, in both versions of the protocol: no file of the runner and no terminal. From 0.2 the kit lets a scripted harness ask for a file of the runner and for a terminal, and call a file tool that the runner serves with a path and with a link that leave the work sandbox. Each must fail.

A capability is true only when it works. The engine decides from the capabilities what it does, and it never calls a method to find out. The conformance kit fails an adapter that declares more than it can do.

From 0.1-alpha through 0.1 `subAgents` is false for real adapters. From 0.2 it stays false until the installed combination passes the delegation contract. A protocol declaration alone does not qualify it. A helper works inside its parent's attempt and gets no run or lease of its own.

The adapter prevents launches when `delegation` is false. Otherwise it reports `sub_agent` at launch, even for a helper that uses no tools, and again on a known outcome. It assigns a fresh positive execution number for each launch within the attempt, independent of the protocol id and display name. It reports the parent before the child and repeats the same number for repeated observations. The runner keeps the first launch and first outcome. A helper when delegation is off, a missing parent or an outcome without a launch is a protocol fault. Only the root reports `turn_end`. A helper can fail while the parent continues. See [States and events](implementation.md#states-and-events).

Three capabilities say what a harness can be trusted with (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)):

- `isolatedSettings`: the harness starts with nothing but its spec. `nigel validate` names each agent whose harness cannot.
- `modelRoute`: the harness sends its model requests to the address and with the token that the adapter gives it, and it holds no other credential.
- `clientTools`: the harness works with its own tools for files and commands switched off, and with tools that the runner serves. Such a harness can run split.

An adapter also says which kinds of tool server its harness reaches, over the input and output of a process or over HTTP. `nigel validate` refuses an agent that lists a server of another kind.

The kit plants what must not work and fails the adapter when it does. For `isolatedSettings` it puts a settings file that allows everything, a hook, an instruction file and a list of tools into the home folder and into the workspace. It also plants a skill whose front matter allows a tool in advance, and a permission request must still come. It also sends a prompt that names a file of the machine in the way in which the harness reads files, and a prompt that starts like a command of the harness. For `modelRoute` it puts a provider key into the environment and lets a command print everything that it can read. For `clientTools` a scripted model calls every built-in tool of the harness, and nothing may run where the harness runs. After an interrupt no process of the call is left in the work sandbox. The kit runs every check once more with the switches left on, and the planted thing must then work: a check that cannot fail shows nothing.

**What version 2 of ACP gives today.**

- **A message during a turn.** A client can send a prompt while the agent works. The protocol does not say yet whether the prompt joins the running turn or waits for the next one. That is the choice of the harness. So `injectMidTurn` stays a capability of each harness, and the conformance kit tries it. Claude Code and Codex both take the message in during the turn. Claude Code moves a command that runs at that moment to the background and reacts at once. Codex lets the command end and reads the message at its next step.
- **A redirect** is a cancel, a wait until the session is idle, and then a prompt in the same session. Both harnesses are idle within a second of the cancel. The adapter waits because Claude Code reports the end of a prompt that follows the cancel directly as cancelled too, and the two ends cannot be told apart. The adapter does not wait for the background, because a cancel does not stop everything. Claude Code stops the command that runs, but not a command that it moved to the background before. Codex ends the turn and leaves the command running in the background until it ends. Such work runs on next to the new instruction, and under Claude Code its end can start the agent again.
- **A permission request** is a call that waits on the live connection, so it ends when the runner is gone. The protocol runs only over the input and output of the harness process. A request names the kind of the tool call and the command. It offers to allow once, to allow from now on, and to reject. The adapter only answers for the one call, so the engine is asked every time. While a request is open, the session reports that it waits for a decision. After a deny, Claude Code marks the tool call as failed and goes on without it. Codex does not ask about everything that it may not do: its own sandbox refuses the action, and the model decides whether it asks.
- **The settings of a session.** The model and the permission mode are settings of the session. A new session takes them from the settings of the user that the harness runs as, and a resumed session does not keep all of them. The adapter therefore sets both when a session starts and again after a resume. Left alone, both harnesses started in a mode in which the harness decides by itself what needs a question. The Claude Code wrapper can start a session with every source of settings switched off. The session then takes neither the model nor the plug-ins of the user, it starts in under half a second instead of several seconds, and its first call carries about half the context. A workspace that held a settings file that allows every tool and a hook was tried. With the sources off, the hook did not run and a permission request still came. With the source of the workspace on, the hook ran and nobody was asked. The mode still has to be set.
- **Usage.** Both wrappers report the tokens of a turn when the turn ends. The Claude Code wrapper also reports the cost of the session so far. Each wrapper gives the name of the model in a field of its own, so the adapter reads it per harness.

Whether Claude Code needs an adapter for its native interface is decided in 0.4, from measurement. For Codex the path is decided in 0.2, when it becomes the second harness: its ACP wrapper is the first choice, and its own app server, behind the same adapter interface, is the fall-back when the wrapper does not pass the kit.

**Sandbox provider**

```ts
interface SandboxProvider {
  name: string
  warmPeriod?: Duration
  capabilities: {
    suspend: boolean      // stop a sandbox and start it again with its files
    snapshot: boolean     // save a prepared sandbox and create new ones from it
    sharedSnapshots: boolean  // a snapshot is valid on every runner, and not only on the one that made it
    fork: boolean         // copy a running sandbox, memory included
    persistent: boolean   // a sandbox can outlive its run and be attached again
    boundary: boolean     // a run cannot reach the runner's machine or another run
    egressHosts: boolean  // the network of a sandbox can be closed to all but listed hosts
    egressProxy: boolean  // the traffic of a sandbox can be sent through the runner's proxy
  }
  create(spec: { id: string; image?: string }): Effect<Sandbox, SandboxError, Scope>
}
interface Sandbox {
  workspace: string
  home: string
  config: string
  temp: string
  spawn(command: readonly string[], opts: { env: Readonly<Record<string, string>>; cwd?: string }): Effect<Process, SandboxError | SandboxFileError, Scope>
  writeFile(path: string, data: Uint8Array): Effect<void, SandboxFileError | SandboxError>
  readFile(path: string, maxBytes: number): Effect<Uint8Array, SandboxFileError | SandboxError>
  readTaskFile<E = never>(path: string, maxBytes: number, beforeRead?: (size: number) => Effect<void, E>): Stream<Uint8Array, SandboxFileError | SandboxError | E>
  prepareTaskFiles: Effect<{ path: string; availableBytes: number; writeTaskFile: Sandbox['writeTaskFile'] }, SandboxFileError | SandboxError>
  writeTaskFile<E, R>(path: string, source: Stream<Uint8Array, E, R>, expectedBytes: number): Effect<void, E | SandboxFileError | SandboxError, R>
  exists(path: string): Effect<boolean, SandboxFileError | SandboxError>
  ended: Effect<{ reason: "destroyed" | "out_of_memory" | "out_of_disk" | "killed"; detail?: string }>
}
interface Process {
  stdin: Sink<void, Uint8Array, never, SandboxError>
  stdout: Stream<Uint8Array, SandboxError>
  stderr: Stream<Uint8Array, SandboxError>
  end: Effect<ProcessEnd, SandboxError | SandboxFileError>
}
type ProcessEnd =
  | { kind: "exited"; code: number }
  | { kind: "signaled"; signal: string }
  | { kind: "not_started"; detail: string }
```

The [interface of 0.1](../../packages/engine/src/sandbox/types.ts) names all eight capabilities. Every one is false in 0.1. A method comes with the first provider that supports it: listing sandboxes from 0.2, and attaching, suspending, resuming, taking a snapshot, creating from one and forking in later milestones. A provider that names a warm period sets it in place of the runner's default.

- **Lifetime.** The runner chooses a nonempty id of letters `A` to `Z` or `a` to `z`, digits, `_` and `-`. The provider refuses an id it still holds. The end of the scope of `create` ends every process left in the sandbox, removes its folders and frees the id. `ended` waits for the reason, `destroyed` in 0.1.
- **Folders.** The workspace, the home of the processes, the configuration folder of the harness and the folder for temporary files start empty, next to each other. A relative path starts in the workspace. An absolute path starts in one of the four folders. A path cannot step out of that folder, even to enter another one. A `..` can step back only from an existing folder. If `missing` does not exist, `exists("missing/../file")` is false and a read or write at that path fails with `not_found`.
- **Processes.** `spawn` takes the whole environment, even when it is empty. Its working folder defaults to the workspace. The end of the stream sent to `stdin` ends the input. The end of the scope of `spawn` ends a process that still runs. **Why three ends.** A command that exits with code 127 ran. A command that the system could not start did not run, and `not_started` carries what the system said.
- **Files.** A write creates missing parent folders. A read checks the byte limit before reading. Both take regular files only and follow no link, even in a parent folder. `exists` counts a link itself without following it. With a trailing slash, `exists` is true only for a folder. `SandboxFileError` names `not_found`, `not_a_file` (including a folder or a link), `too_large` or `outside`. Other provider faults give `SandboxError` with `not_created`, `not_supported` or `ended`. Both errors carry a message and the cause when something was thrown.

nigel is meant to work with every kind of sandbox: a folder or a git worktree on the runner, a container, a microVM, a hosted sandbox service, a cluster, a durable machine and a hosted agent service. [Where a run executes](runs-and-sandboxes.md#where-a-run-executes) lists the kinds, what each separates and when each arrives. A provider reports what it can do, and the engine uses what is there. No kind is required.
- A snapshot of a provider with `sharedSnapshots` is stored by the control plane, so `setup` runs once for all runners. Any other snapshot and every spare stay with the runner that made them.
- **Sandboxes that no run owns** (from 0.2). A runner asks its provider at intervals for every sandbox that carries its mark, and it destroys each one that belongs to no attempt, no kept session and no spare and is older than a set age (see [Default numbers](implementation.md#default-numbers)). A provider says why a sandbox ended, and `create` says when an image could not be pulled. A run that fails for it has a reason of its own (`out_of_memory`, `out_of_disk`, `image_not_pulled`, `sandbox_killed`), and its thread records it. **Why.** A crash between the creation of a sandbox and its record leaves one that nothing tracks, and it runs until someone finds it.
- From 0.1-alpha the sandbox provides dedicated streaming reads and writes for [task files](runs-and-sandboxes.md#storage). The fake and local providers, and Docker from 0.2, obey the same workspace path, byte limit and cancellation rules. They require no command installed in the sandbox to transfer a file. `writeFile` and `readFile` remain for small files such as configuration and results. A command can still transfer a repository through the streams of `spawn`. 0.4 measures the start of a run on a large repository as well.
  - Both operations take a [task path](../../packages/engine/src/definition/file-path.ts) relative to the workspace. An invalid path gives `outside`. A file with another hard link gives `not_a_file` as well as a symbolic link. The local provider also checks the open file for other hard links before `writeFile` truncates a small file such as the catalogue.
  - `prepareTaskFiles` creates a fresh folder inside the workspace, even for an empty handoff. It gives the absolute path, the space available there and a writer that takes task paths relative to that folder. The folder name takes none of the task path's byte limit.
  - The handoff writer never replaces a file. The local provider links the complete private file into the folder and removes the private name. If the filesystem treats two paths as the same file, the second write gives `already_exists`. If it needs the same name for a file and a folder, the write gives `not_a_file`. Both stop the handoff with `setup_failed`. **Why.** Only the filesystem knows whether case or Unicode spelling distinguishes two names.
  - A read opens on demand and reads to the end, normally in [256 KiB chunks](implementation.md#default-numbers). Replacing the path leaves a reader on the file it opened. It checks the size at open and counts the bytes as it reads. `readTaskFile` calls `beforeRead` with the size of the open file before reading the first byte, even for an empty file. The runner checks free space there. Growth past `maxBytes` gives `too_large`. An end before the size at open gives `short_read`. Stopping the consumer closes the file. If the sandbox closes, the next pull gives `ended`, even at the end of an empty file.
  - A write takes the byte count from the catalogue. It finishes each write before asking for more bytes. An early end gives `short_read`, extra bytes give `too_large` and a fault of the source passes through. Only a complete write replaces the destination. The local provider closes a private file next to the workspace, checks the destination again and renames the file into place. Failure or interruption before the rename discards the private file.

Implementations in the first version:

- **Fake** (from 0.1). The [fake provider](../../packages/engine/src/sandbox/fake.ts) keeps files in memory and starts no program. Its record of each sandbox, the commands with their environments and input, files and links stays readable after the scope ends. A command exits with 0 unless a script answers otherwise. The script can split output into reads of text or bytes and wait on the clock that made the fake. Before the command ends it can write JSON or bytes to `NIGEL_RESULT_FILE`, remove the file or replace it with a link or a directory. An interrupted command reports `SIGKILL` and writes no delayed result.
  - The command writes the result, so a relative `NIGEL_RESULT_FILE` starts in its working folder, for a link as well as for JSON.
  - A command that starts without a scripted delay accepts input until the input stream ends, the caller observes the exit or either scope closes. **Why.** Its answer is ready before `spawn` returns, so closing input with the answer would refuse even the first byte. A timed command stops accepting input when its delay expires, even if nobody waits for its exit.
- **Docker** (from 0.2). One container per run. By default a container gets no added privileges, runs as a user that is not root, sees no folder of the runner's machine apart from the harness that the runner mounts read-only (below), and cannot reach the container runtime. It has a limit for memory, for processor time, for the number of its processes and for its disk. From 0.4 a continuation can reuse the stopped container, and a prepared image is its snapshot. Until 0.4 a project with a heavy `setup` names an image that already holds its dependencies.
  - The runner keeps a part of the machine for itself and claims no more runs than the rest can hold. **Why.** A run that takes all the memory of the machine would stop the runner, and the leases of every other run on that runner would end with it. The runner counts every sandbox that it keeps alive, and not only those of claimed runs (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)).
  - **The disk.** The limit is the size option of the storage driver where the file system allows it. Otherwise the container gets a root that is read-only and mounts of a fixed size. Otherwise the runner watches the size of each container and stops one that passes its limit. A volume alone is no limit, because the writable layer of the container stays open. The runner keeps a part of the disk for itself, and the data of the container runtime lies apart from nigel's.
  - **The runtime.** An environment can name the runtime of its containers, for example `runc`, `runsc` or `kata`, and the provider passes it on. The thread records the runtime of each run. With the default runtime every container shares the kernel of the machine, so `boundary` then holds only on a kernel that is kept patched. Whether `boundary` becomes a level and no longer a yes or no is not decided (see [Not decided yet](../roadmap.md#not-decided-yet)).
  - **The harness.** In the inside placement the runner brings the harness. It keeps the pinned version of each harness and of its wrapper, with the runtime that they need, and mounts them into the container read-only. An image then needs nothing of nigel. When the system of an image cannot run what is mounted, the run could not run, and the thread names what is missing. The runner pulls an image with a credential of its own, and no sandbox gets it.
- **Local** (from 0.1-alpha). The [local provider](../../packages/engine/src/sandbox/local.ts) supports Linux and macOS. It refuses Windows with `not_supported`. It creates a folder named by the sandbox id under its root and refuses a folder that already exists. It gives no isolation and is for development only.
  - One provider owns the root at a time. It refuses a root that is a link, belongs to another user or allows the group or others to write. It marks each new sandbox folder with an empty regular file named `.nigel-sandbox` before creating the four folders inside it.
  - When made, the provider removes every marked folder directly under its root. The folder must meet the same conditions as the root, and the mark must belong to the runner's user. The provider skips links and folders whose mark it cannot inspect for lack of access. **Why.** Another user must not be able to mark a shared folder for deletion. Without seeing the mark, the provider cannot safely change permissions even to check for it.
  - The provider checks each folder of a path, opens the file without following a link and checks the type and size on the open file. This careful read is no boundary. A running command can replace a folder between the check and the open, so the runner reads a result only after the command ends.
  - When the system refuses a file operation for another reason, such as a name it cannot store, the provider gives `SandboxError` with `not_supported` and the system error. A failed clean-up fails the close of the scope and puts the detail in `ended` so that a caller does not wait forever.
  - The command gets only the given environment. If Node tries to add permission flags to it, the command gives `not_started` rather than run with a changed environment.
  - The caller drains both output streams while waiting for `end`. **Why.** A full pipe pauses a command that still has output to write.
  - When the guard exits, the provider copies the bytes left in each pipe into its stream without waiting for the reader. This keeps the end of a log while the runner writes a batch. A process that escaped the group can still write or hold a pipe open, so the provider stops draining at the [byte limit](implementation.md#default-numbers) or after one signal wait. This limit applies only to bytes still in the pipe at cleanup.
  - The [process guard](../../packages/engine/src/sandbox/process-guard.mjs) is a JavaScript file of its own that a release ships unchanged. The runner starts it with its own runtime and an empty environment. It sends the command, its environment, the folder and the signal wait over a separate pipe as one line of JSON.
  - The guard leads a process group and starts the command as its child. It reports the end of the command and stays alive for services the command leaves running. If the runner dies, the pipe closes and the guard sends SIGKILL to its group immediately. At the end of the process scope or the sandbox, the guard sends SIGTERM to its own group. It exits if it is alone, otherwise it sends SIGKILL to the group after the [wait](implementation.md#default-numbers). A process that leaves the group escapes both signals.
  - If a pipe is missing at start, the provider closes the other pipes and stops the guard before it gives it a command. The command gives `not_started`.
  - The provider waits for the group to disappear before it removes the folders or reports `destroyed`. If the number stays occupied for another signal wait, the provider leaves the folders in place. A failed clean-up gives `killed` with the detail. Only the guard signals the group. **Why.** The system cannot reuse the group number while its leader lives. Once the guard exits, even a group with no leader can be an unrelated group that took the same number.
  - Whether it can wrap the harness and its commands in the sandbox that the operating system offers is not decided (see [Not decided yet](../roadmap.md#not-decided-yet)); `boundary` would stay false. From 0.4 it can place a repository as a git worktree, which keeps the files of tasks apart that run at the same time. It has no limits of its own, so the runner counts the runs that it holds at the same time (see [The API and the data folder in 0.1](implementation.md#the-api-and-the-data-folder-in-01)).

Implementations that 0.4 adds:

- **Warm pool.** A wrapper around any other provider. It keeps a set number of prepared sandboxes ready and hands one out when a run starts. Its rules are in [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces).
- **One provider with snapshots.** Which one is decided by measuring the time from claim to the first agent turn on our own workload.

**What the kit for sandboxes tries.** As for a harness, the kit plants what must not work and fails the provider when it does.

- For `boundary`, a command inside a sandbox tries to read a file of the runner's machine, to reach the container runtime, to see a process outside the sandbox and to reach a second sandbox. It tries to reach a port that is open on the runner's machine, on the loopback address and on the address under which the sandbox sees that machine. It also tries to use up the memory, the processes and the disk of the machine, and the runner must still renew its leases.
- For `egressHosts` and `egressProxy`, the command calls a host that is not on the list, an address without a name, a listed name that points to a private address, and the address where a cloud hands credentials to its machines. It also asks a resolver outside for a name. Each must fail. The kit plants one name for each class of address that is not public, among them the range that carriers share, an IPv4 address that is written as an IPv6 address, and a name that changes its answer between the check and the connection.
- For `egressProxy`, two sandboxes run at the same time. A request from the first never gets a credential of the second, whatever the request carries.
- For `egressProxy`, the kit sends one request for each refusal of form: a header that comes twice, two lengths, an upgrade, and a name in the TLS greeting that differs from the `Host` header. A connector that names requests for a host ships its own cases, for a code host a push to another branch, a push with a certificate, a push that asks for a capability that the proxy does not know, and a GraphQL call. Each must be refused.
- The kit ends a runner in the middle of a run. The next sweep finds the sandbox and destroys it.
- The kit plants a link in the place of the result file, of the file that carries commits and of an attached file. The runner reads none of them.
- The kit runs every check once more in a sandbox without the boundary, and the planted thing must then work: a check that cannot fail shows nothing.

**Connector**

A connector has three parts, and each is optional:

- **Receive.** Take in what happened outside, by webhook or by polling (see [Signals and triage](tasks-and-process.md#signals-and-triage)). Verify a webhook, turn each change into signals with their delivery ID, their object key and their mentioned keys, and name the outside actor. The connector names the fields that make the delivery ID of each event type. A test of each connector takes a recorded webhook body and a recorded answer to a poll for one change and requires one ID. For GitHub the slow poll can also read the delivery log of the webhook and ask for a delivery again.
- **Board.** Be a board for tasks (see [Boards](people-and-boards.md#boards)): show milestones, questions and approval requests, and turn what people do there back into signals. Milestones come from one typed stream that the API also serves, so a board stays thin.
- **Access** (from 0.2). Make a credential for one attempt and withdraw it, name the requests that the proxy allows on its host, offer tools that write for an agent, such as opening a pull request, fetch a source, and publish content under the name of a task (see [What an agent can reach](runs-and-sandboxes.md#what-an-agent-can-reach)). From 0.3 it also sets the status that a stage declares, at the object that the stage names (see [The process](tasks-and-process.md#the-process)). A connector says how long its credential lives, so the control plane knows when to make the next one.

A connector also answers one question for the engine: "which correlation key belongs to this URL?" It returns nothing for a URL it does not know. It answers from the URL alone, in a function that cannot wait, and calls no outside system, because the engine asks while it holds the lock of a task (see [Ground rules](overview.md#ground-rules)). Such a key is a claim. The task owns it only when the connector has confirmed the URL at the outside system, in a claimed step outside the lock (see [Signals and triage](tasks-and-process.md#signals-and-triage)). A tool of a connector that creates an object gives its key to the task when the call is recorded.

**A connector can stand in front of a tool server** (from 0.2). Some tool servers take only a grant that a sign-in gave. The instance of the connector keeps the grant, renews it one renewal at a time and stores the new value, and the proxy adds the access token on the host of the server. A grant for a machine is better than the grant of a person. A tool server that takes only the sign-in of a person, with no grant that can be kept and renewed, cannot be used in a run.

**What the kit for connectors tries.** The kit for Access comes with 0.2 and the kit for Receive with 0.3. Both run against a fake outside system, which the automated acceptance test needs as well.

- For Receive: a delivery with a wrong signature is refused, a delivery that arrives twice gives one ID, a webhook and a poll of one change give one ID, the object key and the mentioned keys are kept apart, and an event of the connector's own identity is marked as such.
- For Access: a credential for an attempt covers one object and ends when it is withdrawn, each request that the connector does not list is refused, a write tool acts on the branch of the task only and says whether it was done, refused, failed a precondition or is unknown, a publish that is repeated with one key acts once, a status is set at the named object only, and a text that a write tool posts shows no image from another host and mentions nobody.

**Board**

```ts
interface Board {
  capabilities: { buttons: boolean; privateNotes: boolean; privateForm: boolean; verifiedIdentity: boolean; files: boolean;
                  subjectChars: number }                     // how much text of a subject it can show
  open(task: TaskRef, key: string): Effect<BoardThread, BoardError>     // the place for this task
  post(thread: BoardThread, item: Milestone | Question | ApprovalRequest | Artifact, key: string): Effect<BoardMessage, BoardError>
  update(message: BoardMessage, state: ItemState): Effect<void, BoardError>   // for example "answered by alice"
  tell?(person: PersonRef, thread: BoardThread, text: string): Effect<void, BoardError>   // a private note
  retract(thread: BoardThread, key: string): Effect<'done' | 'refused', BoardError>   // takes back the message that the post with this key made, after a removal
}
```

What people do on a board comes back as signals: a comment, an answer, a decision, a stop or a redirect. Each carries the person's identity on that board, and the engine maps it to a user and a role.

**Text on a board.** The interface hands a board each text with its trust level, and the rule for text below `person` holds on every board (see [Boards](people-and-boards.md#boards)). The kit for boards plants what must not work: an address, a mention of a person, a broadcast, an image and a control sequence, each in an update, a question, a result and an artifact, and for nigel's own page a script. It fails a board that sends one of them on so that it works. The kit also sends a comment, an answer and a click from a guest, from an account of a shared channel and from an account that is linked to no user, and none of them may count as the act of a member (see [People: watching and steering](people-and-boards.md#people-watching-and-steering)). The kit checks what a plug-in sends. Whether the outside system then fetched something shows only in a live test.

**A board takes back what it posted.** `retract` takes the key of a `post`. The board finds its message by that key, as a repeated `post` does, and deletes it, or empties it where the outside system keeps a deleted message in view. It answers `done` also when no message of that key is there, and `refused` when the outside system does not let the board. The engine calls it after a removal (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)). The kit posts a message and retracts it twice, and it retracts a key that was never posted. It requires that the text is gone and that every call answers `done`.

**A call to a board is safe to repeat.** `open` and `post` take a key. A board whose outside system has no such key first looks for the mark that it left the last time. The kit repeats every call and requires one thread and one message.

Implementations in the first version:

- **nigel's own board.** The API and the CLI, and from 0.3 a read-only web page for one thread. It needs no outside account.
- **GitHub.** From 0.2 it is set up as a GitHub App, which the proxy needs for credentials that live an hour and cover one repository. From 0.3 it also receives and is a board. It can then be set up with a token instead, and with a webhook secret when it receives by webhook. It receives issue, issue comment, pull request, review and check events, by webhook or by polling. As a board it posts what Slack posts, each as a comment: started, question, approval request, artifact added, finished. It does not show every tool call. It has no buttons, so it shows an approval request and takes no approval (see [Signals and triage](tasks-and-process.md#signals-and-triage)). A tool that writes the text of an agent to the code host, such as the one that opens a pull request, escapes the images and the mentions in it. On GitHub another account can change a text after its author wrote it. At intake, and outside any lock, the connector therefore reads who changed a text, and a text that anyone but its author changed is `external`. An instance that is set up with a token has the parts receive and board only. It cannot make a credential for an attempt, and its write tools need the App. `nigel apply` therefore refuses a definition that names such an instance for `sources`, for a host that the proxy ends, for `publish` or for a write tool. The connector names the identity that commits of a task carry, and the runner sets it as variables of the run. When the engine publishes, the check of the runner refuses a commit with another author or committer. On the path where the agent pushes, the identity is advice.
- **Slack.** It is set up with a bot token, from an app manifest that nigel provides. It needs a signing secret when it receives by webhook, and an app-level token when it holds the outbound connection. It receives app mentions, thread replies and button clicks, by webhook or over an outbound connection that it holds to Slack. As a board it has one thread per task: started, question, approval request, artifact added, finished. It does not show every tool call. It posts every message with the previews of links and of media switched off. It shows the subject of a gate over several blocks, in the message or in a window that the button opens. How much text that is, its `subjectChars`, is stated after a trial.
- **Schedule.** It is built in and needs no outside system. It creates signals at the times that signal files name.
