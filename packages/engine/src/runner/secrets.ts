import { Context, Effect } from 'effect'

export class Secrets extends Context.Service<
  Secrets,
  {
    get(
      name: string,
    ): Effect.Effect<string | undefined, 'invalid' | 'unreadable'>
  }
>()('@nigel/engine/runner/Secrets') {
  static fromList(entries: ReadonlyArray<readonly [string, string]>) {
    const values = new Map(entries)
    return Secrets.of({ get: (name) => Effect.succeed(values.get(name)) })
  }
}
