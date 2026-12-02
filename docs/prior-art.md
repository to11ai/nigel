# Prior art

nigel's design borrows ideas from several projects:

- [Vercel's board](https://github.com/vercel/board): claims that expire, waits with a timeout, conformance kits for plug-ins, and a board as a surface of its own with an open protocol.
- [Warp Factories](https://docs.warp.dev/factories/): a product defined as a tree of files.
- [swamp](https://github.com/swamp-club/swamp): typed step results, conditions as expressions, and gates that the engine enforces.
- [OpenHands](https://github.com/OpenHands/OpenHands) and the [Agent Client Protocol](https://agentclientprotocol.com): driving different harnesses through one protocol.
- The ["grill me" skill](https://www.aihero.dev/skills-grill-me) by Matt Pocock: an agent that questions people in rounds until no question is left.
- [OpenComputer](https://github.com/diggerhq/opencomputer): credentials that stay outside the sandbox, warm spares, a message that joins a running turn, and a brake for everyone on the task.
- [beads](https://github.com/gastownhall/beads) and Gas City, which is built on it: tasks that say what blocks them, a cheap way for an agent to record work it found, a check that can say it could not run, and a limit on how long a claimed run may stay silent.
- [T3 Code](https://github.com/pingdotgg/t3code): adapter tests that replay recorded sessions, stored replies for repeated commands, and capability records that say only what works.

No code from these projects is used.
