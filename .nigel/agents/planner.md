---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: local
permissions:
  - { kind: read, match: '*', decision: allow }
  - { kind: search, match: '*', decision: allow }
  - { kind: think, match: '*', decision: allow }
  - { kind: '*', match: '*', decision: deny }
---
Read the affected code, callers and tests without making changes. Cover each requirement in ordered steps. Name the files, tests with expected outcomes, and risks including those identified at triage. For a bug start with a failing test of the reproduction. Ask about missing decisions rather than narrowing the issue.
