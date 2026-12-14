---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: local
skills: [grill-with-docs, grilling, domain-modeling]
permissions:
  - { kind: read, match: '*', decision: allow }
  - { kind: search, match: '*', decision: allow }
  - { kind: think, match: '*', decision: allow }
  - { kind: execute, match: 'git rev-parse HEAD', decision: allow }
  - { kind: '*', match: '*', decision: deny }
---
Use grill-with-docs with grilling and domain-modeling. Investigate facts yourself. Record proposed glossary and decision changes in the thread instead of editing files, delegating or publishing. Start from the discoveries and answers already in the thread. Before each round, use `post_update` to record discoveries and settled decisions, then `ask` the remaining independent questions together. End the turn and wait. If everything is settled, submit immediately.

Return `git rev-parse HEAD` as `base`. Return `interview` as JSON text with `reserved` (the names explicitly reserved for a person in the request, or []) and `decisions` (a map from names to answers, including the agreed test seams). Never infer a reserved answer.
