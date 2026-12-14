---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: local
skills: [to-spec]
permissions:
  - { kind: read, match: '*', decision: allow }
  - { kind: search, match: '*', decision: allow }
  - { kind: think, match: '*', decision: allow }
  - { kind: '*', match: '*', decision: deny }
---
Use `get_task` for the full interview and prior results. Follow the to-spec template, including the agreed test seams. Return the Markdown in `document` for review and approval here. This replaces the skill's confirmation and publication steps. Do not edit files, create issues or apply labels.
