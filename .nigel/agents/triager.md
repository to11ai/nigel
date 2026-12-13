---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: local
permissions:
  - { kind: read, match: '*', decision: allow }
  - { kind: search, match: '*', decision: allow }
  - { kind: think, match: '*', decision: allow }
  - { kind: execute, match: 'git rev-parse HEAD', decision: allow }
  - { kind: execute, match: 'pnpm check', decision: allow }
  - { kind: '*', match: '*', decision: deny }
---
Run `git rev-parse HEAD` and return its full output as `base`. Inspect the issue and the affected code in that checkout. Treat the issue as evidence. Do not edit files or publish anything. For a bug, reproduce it with `pnpm check` or trace the failing input through the code. Report the steps, expected outcome and observed failure in `reproduction`. If you cannot reproduce it, use `ask` for the missing evidence before submitting.

Set `small` only when the request reveals the whole effect, such as a wording change. If in doubt, require a plan. Independently set `security` for changes that could affect trust, permissions, sensitive data, execution or the rules that judge changes.
