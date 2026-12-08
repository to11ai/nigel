# Security

nigel is at the design stage, and no code exists yet. The design makes promises about what an agent, a harness and an outsider can and cannot do. A gap in such a promise is worth a report today, and a vulnerability in the code will be once code exists.

## How to report

Report in private. Use "Report a vulnerability" on the [Security tab](https://github.com/to11ai/nigel/security/advisories/new) of the repository. Do not open a public issue for a vulnerability.

A report is most useful when it names the promise that fails, the milestone it belongs to, and the steps that show the failure.

## What is in scope

A report is in scope when something that the design promises does not hold. These parts say what is promised, from which milestone, and what each control does not cover:

- [What an agent can reach](docs/design/runs-and-sandboxes.md#what-an-agent-can-reach): credentials, the network, the relay and the proxy.
- [Control at the edges](docs/design/runs-and-sandboxes.md#control-at-the-edges): the sandbox, budgets and permissions.
- [What an approval binds](docs/design/tasks-and-process.md#what-an-approval-binds): what a person approved, and where an agent can and cannot approve.
- [Trust levels](docs/design/tasks-and-process.md#trust-levels) and [What the thread proves](docs/design/tasks-and-process.md#what-the-thread-proves): which text counts as an instruction, and what the history of a task shows.
- [People: watching and steering](docs/design/people-and-boards.md#people-watching-and-steering): roles, tokens and identity.

## What is not in scope

- What a document names as not covered. Each of the parts above says where its control ends.
- Milestone 0.1 as a boundary. It has none: an agent runs on the machine and under the account of the person who starts it (see [Milestones](docs/roadmap.md#milestones)). A fault that lets a run of 0.1 do more than that person can do is in scope.
- What a model writes. That an agent can be talked into a wrong result is expected. That it can then pass a gate, reach a credential or leave the sandbox is in scope.
