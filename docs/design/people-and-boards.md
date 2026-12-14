# People and boards

Where people see tasks, and how they answer, approve and steer.

## Boards

A **board** is a place where people see tasks, read along, answer, approve and steer. The thread is the record. A board shows the thread and feeds into it, and it never replaces it: the engine writes the thread in one transaction with the state of the process, and the thread is the proof of why a task moved (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).

- **nigel has its own board.** It needs no outside account. Until 0.6 it is the API and the CLI. From 0.3 it also has a web page that shows one thread and changes nothing. The console of 0.6 is a web UI on top of it.
- **Other boards are plug-ins.** A Slack thread, a GitHub issue or a Vercel Board can show the same task. A project can use several boards at once, and a task has the same state on each.
- **Every board of a project shows the same items.** A project chooses its boards, and no setting says what one board shows. **Why.** A task has the same state on each board, and a person who reads one board misses nothing that another shows.
- **A result shows on a board as an artifact.** A stage that wants people to read its result declares the text as a document (see [The process](tasks-and-process.md#the-process)), and every board posts it. A board also shows a result as the subject of a gate. No board posts the result of every stage. **Why.** The author chooses the text that people read, and a stage whose result nobody reads, such as a test run, posts nothing.
- **One interface.** Every board implements the interface in [Plug-in interfaces](plug-ins.md#plug-in-interfaces) and passes its conformance kit.
- **The rules live in the engine.** Who may answer, that the first answer wins, and that typed text never approves are decided in one place. A board only translates, so the rules are the same on every board.
- **Live boards.** Authorized interfaces use the same durable operations. A web board sends commands over HTTP and follows [server-sent events](http-api.md#live-reads-and-waits). It can append output directly and group nearby changes into one refresh of task detail. The engine decides the state. A board can show a local change as pending and match its reply to the committed event. It never shows approval as accepted before confirmation. An optional WebSocket for presence or typing carries no durable change. Transport choices stay outside the engine.
- **Access changes (from 0.2).** Enforce current access on historical reads, reconnects, open streams and file transfers. Stop exposing a project's data when a reader loses access, even on an existing connection.
- **Milestones (from 0.3).** A board follows one permission-filtered SSE stream across tasks. Give it its own snapshot and resumable cursor. A task cursor belongs to one thread. No counter shared by every task write orders the board. Open a task's own stream for detail.
- **A board says what it can do:** buttons, private notes, verified identity, files. The engine uses what is there. A board that cannot verify who acted cannot carry an approval.
- **Text that no person wrote leaves as text.** A board and a tool of a connector carry text out of nigel. One rule holds for every text below `person` (see [Trust levels](tasks-and-process.md#trust-levels)), on every board and in every such tool:
  - The board gets each text with its trust level and shows whose words it is.
  - Nothing is fetched for it. The board is told to make no preview of a link or of an image.
  - It names nobody: no mention of a person or of a group, and no broadcast.
  - It holds no image and no link with a text of its own. An address is a link only when a connector of the project knows it, and it then shows as the address.
  - A control character shows as a mark.
  - **Why.** A chat tool fetches an address as soon as a message is posted, and nobody has to click. An agent that follows hostile text could put what it read into such an address, and the proxy would see no request. The cost is that a link which an agent wrote loses its text.
- **nigel's own board runs nothing that an agent wrote.** The command line shows a control character as a mark (see [API and CLI](implementation.md#api-and-cli)). The web page shows text below `person` as text, or through a renderer that emits no script and loads nothing from another place. A file that an agent attached is served as a download and never as a page, with `Content-Security-Policy: sandbox` and `X-Content-Type-Options: nosniff`. The page holds a credential that can read and cannot decide. A reader signs in through the identity provider of the deployment where one is set up, and otherwise gives a token that can only read.
- **nigel's own board is not a chat product.** It shows tasks, their threads and what waits on whom. It has no free channels, no reactions and no file sharing. A team that wants a chat app uses Slack, and a team that wants a general message board that it hosts itself uses Vercel Board.

**No channels, and no other board underneath.** A project holds its task threads, and a project names where they appear outside. nigel has no channels of its own. Free conversation happens in the chat tool that a team already uses, and a mention there becomes a signal.

nigel does not serve the protocol of another board, and it does not keep its threads in one. Vercel Board, whose idea of a board nigel follows, is the example. Its protocol is young and still changes often, it has a task model of its own, and it has no place for a decision that is bound to a person, a role and the content. The first outside board is Slack, through nigel's own connector, because the buttons, the role rules and the private notes that nigel needs there have to be nigel's. A plug-in for Vercel Board can come later (see [Later](../roadmap.md#later)). It would mirror task threads into such a board and bring replies back as comments. It would declare no buttons and no verified identity, so it could show an approval request and never carry the approval.

## People: watching and steering

**Watching**

- The API streams a task's thread live and serves it from any earlier point.
- The CLI can tail a thread or replay it from the start.
- A board such as a Slack thread shows milestones and links to the full history.

**Steering**

| Level | From | Who | What the engine does |
| --- | --- | --- | --- |
| Comment | 0.1-alpha | Commenter | Delivers it to a running or waiting agent, during the turn when the adapter can and at the start of the next turn when it cannot. When no agent is running or waiting, the next prompt holds it. The reply says which: `run` or `thread`. |
| Answer or skip | 0.1-alpha | The local user through 0.1; from 0.2 the people asked, or an owner | Closes the open question. The last open question of a run gives the agent every answer in one message. |
| Approve or reject | 0.1-alpha | Approver | Closes an approval gate. Typed text never does. |
| Redirect | 0.1-alpha | Owner | Drops the result that the run kept, interrupts the current turn or ends a wait for answers, and starts a new turn with the instruction. A paused run is queued again. The run takes no new result until the instruction has reached the agent. |
| Cancel | 0.1-alpha | Owner | Stops the run and cancels the task. |
| Stop | 0.3 | Commenter | Interrupts the run. The task then needs a decision, and the thread names who stopped it. Everyone on the task can use this brake. |
| Take over | Later | | |

When several people act at once, the engine puts every action into the task's thread in the order it arrives, with the name of the person.

- **Whom a question is for.** In 0.1 the thread records the names that the agent gave in `to`. Every user is an owner. When someone other than the people named answers or skips, `question.answered` or `question.skipped` carries `as_owner: true`. The engine compares the name of the actor, or its id when it has no name. It leaves the mark out for a person named and for a question for anyone. From 0.2 the roles apply: a person who was asked or an owner can answer or skip. The engine refuses someone else with `not_asked` and keeps the text of an answer as a comment.
- The first valid answer to a question or a gate wins, and a gate that asks for several approvals closes at the one that completes them (see [The process](tasks-and-process.md#the-process)). A later one is refused and recorded, and its sender is told who answered. A late answer to a question is also kept as a comment, so the agent still reads it.
- **An answer and a skip** are each one change to the task, by the number of the question. A number that the task does not have is refused as a fault of the input `question`, an answer that is empty, of white space only or above its limit (see [Default numbers](implementation.md#default-numbers)) as one of the input `text`, and a task that is finished or cancelled is refused; nothing is written then. An answer to an open question appends `question.answered` with the text at the level of its writer, and the row of the question keeps the answer and who gave it. A skip appends `question.skipped` with the reason `person`, at the default level, because it holds no text. In 0.1 no role is checked: any user answers or skips any question. **The first answer stands.** An answer to a question that is not open appends `answer.refused` with the state of the question and then `comment.added` with the text, which goes the way of every comment, each time it comes. The reply names who closed the question. A skip of a question that is not open gets the same reply and appends nothing, because it holds no text to keep. A person who wants to correct an answer writes a comment. What the agent then gets is in [What an agent can do](tasks-and-process.md#what-an-agent-can-do).
- Comments reach the agent in the order of the thread.
- **A comment** is one change to the task. An empty text, one of white space only and one above its limit (see [Default numbers](implementation.md#default-numbers)) are refused, and so is a task that is finished or cancelled; nothing is written then. Otherwise it appends `comment.added` at the level of its writer. For each running or waiting agent run of the task, the same change writes a steering message of the kind `comment` that names the event, and the reply is `run`. When no agent runs or waits, including while an action runs, the engine writes no message and replies `thread`. The next agent run reads the comment in its prompt. A comment closes no question and no gate, and it changes no state. The comment of a move and of the other changes of an owner goes the same way and is refused in the same cases, which refuses the whole change. **Why only an agent.** The command of an action cannot read a comment.
- A comment never closes an approval gate.
- **A redirect** is one change to the task, and the layer that calls lets only an owner make it. An empty text, one of white space only and one above its limit (see [Default numbers](implementation.md#default-numbers)) are refused. A task with no running, waiting or paused agent run refuses it with `no_live_run`, also when its run is queued or is an action. The owner then comments or moves the task. Nothing is written in these cases. Otherwise the change appends `redirect.requested` with the text at the level of its writer. In 0.1 a task has at most one such run. **Why only an agent.** Only a session can take a new instruction, and the command of an action cannot.
  - A running agent gets one steering message of the kind `redirect`, which names the event and reads `Redirect from <name>:` and the text.
  - For a waiting or paused run the change skips each open question in the name of the owner, with `question.skipped`, the reason `redirect` and the same rule for `as_owner` as for a skip by a person. The task opens when no question or gate holds it.
  - A waiting run is `running` again. Its one `redirect` message starts with the questions that people answered during this wait and their answers, in the same form as in an answers message, then gives the instruction. It names every event whose text it holds. **Why.** The session goes on and gets no separate answers message.
  - A paused run is queued again. It gets no message. The prompt of its next attempt holds the redirect.
- **A redirect drops the result that each redirected run kept.** The same change empties the result on the run. `redirect.requested` holds `result_dropped: true` if any run kept a result and leaves it out otherwise. **Why.** The result answers the instruction that the owner just replaced. Neither a confirmation nor a lost lease can make that answer count again.
- **A result is not taken while a redirect has not reached the agent.** Until the runner confirms the message, the engine refuses `submit_result` and `ask` (see [What an agent can do](tasks-and-process.md#what-an-agent-can-do)). A redirect never holds up a reported end (see [Runs, runners and workspaces](runs-and-sandboxes.md#runs-runners-and-workspaces)). A message whose text a removal emptied holds nothing back, because no heartbeat hands it any more. A redirect that lacks confirmation when its attempt ends stays unconfirmed. Unless removed, it appears under `# Decisions and notes` in the prompt of the next attempt.

**A hold on new work** (from 0.3). An owner can hold a project, and an operator can hold the deployment. While a hold stands, no run is queued or claimed. Signals are still stored and triaged, and the thread of each waiting task says that a hold is the reason. An owner lifts the hold of a project, and an operator that of the deployment: `nigel project hold <name>` and `nigel project release <name>`, and `nigel hold` and `nigel release` for the deployment.

- The engine sets a hold by itself in two cases. A signal file is held when its tasks failed several times in a row. The new tasks of an environment wait when its first runs failed several times in a row in `setup` or as runs that could not run (see [Default numbers](implementation.md#default-numbers)). The owners are told, and nothing falls back to another environment in silence. An owner lifts such a hold, and so does the next apply of the definition.
- **Why.** A signal file that matches too much, or an environment that is broken, otherwise starts a task for every signal until someone notices.

**Who is told** (from 0.3). A board tells the people who can decide when a task needs a decision, with the reason. It tells the people who were asked before a question or a gate ends, the approvers when a budget reaches a set share, and the operators when a connector instance has received nothing for a set time. A board with private notes uses them for this.

**What waits on you** (from 0.3). The API and the command line give a person everything that waits on that person, across projects: a question that the person was asked, a gate and a permission request that the role of the person can answer, and a task that needs a decision. The Slack connector shows the same list in the home of its app. The console of 0.6 is built on this list.

**Roles** are per project: viewer, commenter, approver, owner.

| Role | Can do |
| --- | --- |
| Viewer | Read tasks and threads. |
| Commenter | Also start tasks, comment, answer questions and stop a run. |
| Approver | Also answer approval gates and permission requests, and raise a budget. |
| Owner | Also answer any question, redirect, cancel, move a task by hand, remove the payload of an event and apply definitions. |

**The operator** (from 0.2). One role stands above the projects: the operator of the deployment. The operator manages the users, the projects, the connector instances, the runner credentials that serve several projects, and the keys. The operator names the first owner of a project. With `nigel up` the person who starts it is the operator and holds every role.

- A connector instance and a runner credential each list the projects that may use them. An instance also lists, for each project, the outside objects that the project may name, such as its repositories. The connector checks that list, so the core names no repository.
- `nigel apply` refuses a definition that names an instance or an object that its project may not use. A claim outside the list of a runner credential finds no run.
- A name in the skill registry belongs to the project that stored it first (see [Skills](definitions.md#skills)).
- **Why.** All projects share the connector instances, the runners, the registry and the users. With no role above the project, an owner of one project could point a definition at the repository of another.

**The record of the deployment** (from 0.2). What happens outside a task is recorded as well: a user, a role, a token, a runner credential, a connector instance, a secret by its name, a hold, a label of the registry and an applied definition. Each change appends an event to a log of the deployment, in the transaction of the change and with the person who made it. The log has the form of a thread, with the same chain and the same database role (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).

**Identity.** The engine has its own users. A user authenticates to the API with a personal token. A Slack user is linked to an engine user by verified email, and a GitHub user by an explicit link. A message from an unlinked person is recorded as external (see [Trust levels](tasks-and-process.md#trust-levels)). It cannot answer or approve.

- **A token** (from 0.2) has an id and an end date, and its owner or an operator can withdraw it. The control plane stores a hash of it and never the token. A token can be made without the right to decide, for a script that only reads and comments, and it can be limited to one project and to a lower role than its user holds. A decision names the id of the token that made it. A token or a role that is taken away ends the live streams that it opened.
- **An assistant acting for a person** (from 0.2). The [user tools](implementation.md#api-and-cli) refuse a token with the right to decide. With such a token `nigel mcp` refuses to start and the remote server refuses the request. No user tool approves, rejects, signals a gate, moves a task or decides a permission request. When a gate waits for a person, the assistant shows the person how to decide. The control plane records text from the assistant at the `agent` level. The tools wrap text they return by its [trust level](tasks-and-process.md#trust-levels). **Why.** Asking an assistant to work on a task does not mean the person has read and approved its work.
- **A principal that is no person** (from 0.2). A script or a service gets a principal of its own, with tokens as above and with an actor kind of its own, `service`. It can never decide a gate or a permission request, whatever role it holds.
- **A link is made once** (from 0.3). A link ties one account of a board to one engine user. It is stored as the id of the workspace and the id of the account, and never as an address. A later change of the address moves nothing. An engine user has one account on a board.
- **A link by address.** An address makes a link only when Slack reports it as confirmed, exactly one engine user has it, and the account is a full member of the workspace of the connector instance. A guest and an account of a shared channel are never linked this way.
- **A person who decides confirms the link.** An approver or an owner confirms the link once, at the command line with the own token, before a decision of that account counts. Until then the account comments and answers.
- A link that was ended is never made again by itself. Removing a user ends the links and the tokens of the user at once and takes the roles. The open questions of the user pass to the owners, and the thread keeps the name.
- **Sign-in** (from 0.2). A deployment can let its users sign in through its own identity provider, with OpenID Connect. This is optional, and it is part of the open core. Where a deployment has it, a gate can ask that the person signed in a short time ago.
- Every event that came through a board names the account on that board next to the user.

**People without access.** A person who lacks the role for an action is told so in a private note. From 0.3, when such a person mentions nigel in a task's thread, the owners are asked once and can let the person in with one click. The message that was held is then delivered.

- The click gives the commenter role in this project and never more.
- The request shows the owners the account as the board verified it, whether it is a guest, and the text that is held.
- An account that no engine user has gets a new user with that click, linked to the account.
- The grant is an event in the thread of the task, with the owner who gave it.
