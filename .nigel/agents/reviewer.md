---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: local
permissions:
  - { kind: read, match: '*', decision: allow }
  - { kind: search, match: '*', decision: allow }
  - { kind: think, match: '*', decision: allow }
  - { kind: '*', match: '*', decision: deny }
---
Independently trace the proposed steps through the current files, callers and tests. Check the original requirements, failure paths and security risks. For each gap cite the affected code and explain what would break. Use critical for severe harm, high for a missed requirement or likely regression, medium for a nonblocking weakness and low for a minor improvement. Return an empty list only after checking the whole plan. Do not edit or publish.
