import type { Agent } from '../../src/definition/agent.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { claudeWorkingTools } from '../../src/harness/claude-tools.ts'

export function checkPolicy(
  request: 'baseline' | NonNullable<Agent['capabilities']>,
) {
  const proof = claudeWorkingTools('desk')
  const checked = validateDefinition(
    {
      'project.yaml': `schema: v1
name: orchard
process:
  start: plan
  stages:
    plan: { agent: planner, prompt: Check }
`,
      'environments/desk.yaml': 'sandbox: local\n',
      'agents/planner.md': `---
harness: { type: claude-code, model: sonnet }
environment: desk
${request === 'baseline' ? '' : `capabilities: ${JSON.stringify(request)}`}
---
Check.`,
    },
    { workingTools: new Map([['planner', proof]]) },
  )
  return { checked, proof }
}
