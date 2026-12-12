import { quoted } from '../words.ts'
import type { CrossCheck } from './check.ts'

export const delegation: CrossCheck = ({ read, subAgents }) =>
  Object.entries(read.agents).flatMap(([name, agent]) => {
    const type = agent.harness?.type
    if (
      agent.capabilities?.delegation !== 'required' ||
      typeof type !== 'string' ||
      subAgents?.has(type)
    )
      return []
    return [
      {
        level: 'error' as const,
        code: 'delegation_unavailable',
        file: `agents/${name}.md`,
        path: '/capabilities/delegation',
        message: `the agent ${quoted(name)} requires delegation, but the harness ${quoted(type)} lacks subAgents`,
      },
    ]
  })
