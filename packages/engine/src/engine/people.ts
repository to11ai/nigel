// The people whom a question of `ask` can name (see What an agent can do in
// docs/design/tasks-and-process.md#what-an-agent-can-do).

import { Context, Effect, Layer } from 'effect'

/**
 * The names of the people who can be asked on a task. The layer that starts
 * the engine provides it: in 0.1 the users of the deployment, by the name of
 * their actor. A call of `ask` reads it before it takes the lock of the
 * task. Why a service: from 0.2 the names are the people who can comment on
 * the task, which the engine reads from outside the lock.
 */
export class AskablePeople extends Context.Service<
  AskablePeople,
  {
    /** The names of the people who can be asked on the task. */
    names(task: string): Effect.Effect<ReadonlyArray<string>>
  }
>()('@nigel/engine/engine/AskablePeople') {
  // Why no function that makes it: in 0.1 the service is a plain list, and
  // nothing is acquired that would have to be released.
  static readonly layer = (names: ReadonlyArray<string>) =>
    Layer.succeed(
      AskablePeople,
      AskablePeople.of({ names: () => Effect.succeed(names) }),
    )
}
