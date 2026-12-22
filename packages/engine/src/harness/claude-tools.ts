import { isDeepStrictEqual } from 'node:util'
import { policyFor, type QualifiedTools } from '../definition/working-tools.ts'
import type { InstalledCombination, SessionSpec } from './types.ts'

// Why separate from the installation pins: a new release has no evidence
// until the scripted endpoint observes its menus and the probes succeed.
const tested = {
  harness: 'claude-code',
  versions: [
    'selection@shipped',
    '@agentclientprotocol/sdk@2.15.0',
    '@agentclientprotocol/claude-agent-acp@0.117.1',
    'wrapper:@agentclientprotocol/sdk@2.14.0',
    '@anthropic-ai/claude-agent-sdk@0.3.341',
    '@anthropic-ai/claude-agent-sdk-linux-x64@0.3.341',
    'claude-code@2.1.341',
  ],
  model: 'sonnet',
  provider: 'local',
  placement: 'inside',
  services: [],
} as const satisfies InstalledCombination

const qualification = 'a8edcce0693a09a1f8be98187ecae7e3'
const reviewed = [
  ['Read', 'file read'],
  ['Glob', 'file listing'],
  ['Grep', 'file search'],
  ['Write', 'file write'],
  ['Edit', 'file write'],
  ['Bash', 'shell'],
] as const

export function claudeWorkingTools(environment: string) {
  return {
    ...structuredClone(tested),
    environment,
    qualification,
    baseline: { files: 'write', shell: true, web: 'none' },
    prevented: [],
    demonstrated: reviewed.map(([, operation]) => [operation]),
  } satisfies Omit<QualifiedTools, 'project' | 'version' | 'agent' | 'runner'>
}

export function testedCombination(
  versions: readonly string[] | undefined,
  model: string | undefined,
) {
  if (model === tested.model && isDeepStrictEqual(versions, tested.versions))
    return structuredClone(tested)
}

export function claudeSelection({
  inventory,
  policy,
  delegation,
  model,
  env,
}: SessionSpec):
  | { builtins: string[]; inventory?: NonNullable<SessionSpec['inventory']> }
  | undefined {
  if (delegation) return
  if (!inventory)
    return policy ? undefined : { builtins: ['Read', 'Write', 'Edit', 'Bash'] }
  if (
    Object.keys(env).some(
      (key) =>
        key === 'MAX_THINKING_TOKENS' ||
        (/^(CLAUDE_|ANTHROPIC_)/.test(key) &&
          key !== 'ANTHROPIC_API_KEY' &&
          key !== 'ANTHROPIC_BASE_URL'),
    )
  )
    return
  if (inventory.qualification === null) {
    if (policy || inventory.slots.length) return
    return { builtins: [], inventory: { qualification: null, slots: [] } }
  }
  if (
    !policy ||
    model !== tested.model ||
    policy.defaults.delegation === 'required'
  )
    return
  // Why: a stale mapping can give a shell the position of a reader while
  // keeping a known qualification id. Reproduce the choice from the request.
  const selected = policyFor(
    policy.request === 'baseline' ? {} : { capabilities: policy.request },
    claudeWorkingTools(tested.provider),
  )
  if (!selected || !isDeepStrictEqual(selected, { policy, inventory })) return
  const builtins = reviewed
    .filter((_, slot) => selected.inventory.slots.includes(slot))
    .map(([name]) => name)
  return { builtins, inventory: selected.inventory }
}
