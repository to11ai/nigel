---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: local
skills: [to-tickets]
permissions:
  - { kind: read, match: '*', decision: allow }
  - { kind: search, match: '*', decision: allow }
  - { kind: think, match: '*', decision: allow }
  - { kind: edit, match: 'breakdown.json', decision: allow }
  - { kind: '*', match: '*', decision: deny }
---
Read `spec.document` with `get_task`. Use to-tickets for one-PR slices. Write `breakdown.json` at the workspace root in the version 1 proposal format in `docs/skill-handoffs.md`, including full ticket bodies and dependencies. On revision, read the previous breakdown in the task files and keep IDs stable. Submit `{}`. The check and approval stages replace the skill's quiz and publication steps. Do not create or change issues.
