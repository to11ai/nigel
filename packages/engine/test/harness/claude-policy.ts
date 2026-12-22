import type { Agent } from '../../src/definition/agent.ts'
import { validateDefinition } from '../../src/definition/validate.ts'
import { claudeWorkingTools } from '../../src/harness/claude-tools.ts'

export function checkPolicy(
  request: 'baseline' | NonNullable<Agent['capabilities']>,
) {
  const proof = claudeWorkingTools('desk')
  const files = {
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
  }
  const deployment = { workingTools: new Map([['planner', proof]]) }
  const checked = validateDefinition(files, deployment)
  return { checked, proof, files, deployment }
}
