---
harness: { type: claude-code, model: claude-sonnet-5-5, auth: ANTHROPIC_API_KEY }
environment: docker-node
budget: { duration: 45m, tokens: 2000000 }   # for one run
permissions:
  - { kind: execute, match: "git push --force*", decision: deny }
---
You build changes for the acme/api repository.
