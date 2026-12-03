# People and boards

Where people see tasks, and how they answer, approve and steer.

## Boards

A **board** is a place where people see tasks, read along, answer, approve and steer. The thread is the record. A board shows the thread and feeds into it, and it never replaces it: the engine writes the thread in one transaction with the state of the process, and the thread is the proof of why a task moved (see [What the thread proves](tasks-and-process.md#what-the-thread-proves)).

- **nigel has its own board.** It needs no outside account. Until 0.6 it is the API and the CLI. From 0.3 it also has a web page that shows one thread and changes nothing. The console of 0.6 is a web UI on top of it.
- **Other boards are plug-ins.** A Slack thread, a GitHub issue or a Vercel Board can show the same task. A project can use several boards at once, and a task has the same state on each.
- **One interface.** Every board implements the interface in [Plug-in interfaces](plug-ins.md#plug-in-interfaces) and passes its conformance kit.
- **The rules live in the engine.** Who may answer, that the first answer wins, and that typed text never approves are decided in one place. A board only translates, so the rules are the same on every board.
- **A board says what it can do:** buttons, private notes, verified identity, files. The engine uses what is there. A board that cannot verify who acted cannot carry an approval.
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
| Comment | 0.1 | Commenter | Delivers it to the running agent: during the turn when the adapter can, otherwise at the start of the next turn. The sender is told which. |
| Answer | 0.1 | The people asked, or an owner | Closes the open question. |
| Approve or reject | 0.1 | Approver | Closes an approval gate. Typed text never does. |
| Redirect | 0.1 | Owner | Interrupts the current turn and starts a new one in the same session with the instruction. |
| Cancel | 0.1 | Owner | Stops the run and cancels the task. |
| Stop | 0.3 | Commenter | Interrupts the run. The task then needs a decision, and the thread names who stopped it. Everyone on the task can use this brake. |
| Take over | Later | | |

When several people act at once, the engine puts every action into the task's thread in the order it arrives, with the name of the person.

- The first valid answer to a question or a gate wins. A later one is refused and recorded, and its sender is told who answered. A late answer to a question is also kept as a comment, so the agent still reads it.
- Comments reach the agent in the order of the thread.
- A comment never closes an approval gate.

**Roles** are per project: viewer, commenter, approver, owner.

| Role | Can do |
| --- | --- |
| Viewer | Read tasks and threads. |
| Commenter | Also start tasks, comment, answer questions and stop a run. |
| Approver | Also answer approval gates and permission requests, and raise a budget. |
| Owner | Also answer any question, redirect, cancel, move a task by hand, remove the payload of an event and apply definitions. |

**Identity.** The engine has its own users. A user authenticates to the API with a personal token. A Slack user is linked to an engine user by verified email, and a GitHub user by an explicit link. A message from an unlinked person is recorded as external (see [Trust levels](tasks-and-process.md#trust-levels)). It cannot answer or approve.

**People without access.** A person who lacks the role for an action is told so in a private note. From 0.3, when such a person mentions nigel in a task's thread, the owners are asked once and can let the person in with one click. The message that was held is then delivered.
