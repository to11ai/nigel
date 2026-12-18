import { Effect } from 'effect'
import { localSandboxProvider } from '../sandbox/local.ts'
import {
  type Sandbox,
  SandboxError,
  type SandboxProvider,
} from '../sandbox/types.ts'

// Mount individual trusted runtime files, never a host tree or the suite root.
const runtime = [
  '/bin/cat',
  '/bin/sleep',
  '/lib/x86_64-linux-gnu/libc.so.6',
  '/lib64/ld-linux-x86-64.so.2',
]

export const actionSandbox = Effect.fnUntraced(function* (root: string) {
  const unavailable = (cause?: unknown) =>
    new SandboxError({
      reason: 'not_supported',
      message:
        'Isolation probe failed. Check /usr/bin/bwrap, unprivileged namespaces and the Linux x64 test runtime before using --real-actions.',
      cause,
    })
  if (
    process.platform !== 'linux' ||
    process.arch !== 'x64' ||
    process.getuid?.() === 0
  )
    return yield* unavailable()
  const local = yield* localSandboxProvider({ root })
  const create: SandboxProvider['create'] = Effect.fnUntraced(function* (spec) {
    const sandbox = yield* local.create(spec)
    const { workspace, temp, home } = sandbox
    const inputs: string[] = []
    return {
      ...sandbox,
      // Only the runner's freshly created directory may become a mount source.
      prepareTaskFiles: Effect.tap(sandbox.prepareTaskFiles, ({ path }) =>
        Effect.sync(() => {
          inputs.push('--ro-bind', path, path)
        }),
      ),
      // Why an empty launcher environment: even the dynamic loader of bwrap
      // must never see a variable from the definition.
      spawn: (command, { env }) =>
        sandbox.spawn(
          [
            '/usr/bin/bwrap',
            '--unshare-all',
            '--unshare-user',
            '--disable-userns',
            '--new-session',
            '--die-with-parent',
            '--cap-drop',
            'ALL',
            '--clearenv',
            '--ro-bind',
            '/bin/dash',
            '/bin/sh',
            ...runtime.flatMap((path) => ['--ro-bind', path, path]),
            ...[workspace, temp, home].flatMap((path) => [
              '--bind',
              path,
              path,
            ]),
            ...inputs,
            '--remount-ro',
            '/',
            '--chdir',
            workspace,
            ...Object.entries(env).flatMap(([name, value]) => [
              '--setenv',
              name,
              value,
            ]),
            '--',
            ...command,
          ],
          { env: {} },
        ),
    } satisfies Sandbox
  })
  yield* Effect.scoped(
    Effect.gen(function* () {
      const sandbox = yield* create({ id: 'probe' })
      const probe = yield* sandbox.spawn(
        [
          '/bin/sh',
          '-c',
          'test ! -e /etc/passwd && test ! -e /proc/self && echo isolated > check && /bin/cat check > copy',
        ],
        { env: {} },
      )
      const end = yield* probe.end
      if (
        end.kind !== 'exited' ||
        end.code !== 0 ||
        new TextDecoder().decode(yield* sandbox.readFile('copy', 9)) !==
          'isolated\n'
      )
        return yield* unavailable(end)
    }),
  )
  return { ...local, create }
})
