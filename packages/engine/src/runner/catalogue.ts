import type { EngineTools } from '../harness/types.ts'
import { linkPattern } from '../store/event-types.ts'

function object<P extends Record<string, unknown>>(
  properties: P,
  required = Object.keys(properties),
) {
  return {
    type: 'object' as const,
    properties,
    required,
    additionalProperties: false,
  }
}

/** What a harness discovers. The engine checks the call, including the stage's result schema. */
export function catalogue() {
  const text = { type: 'string' }
  const nonempty = { type: 'string', minLength: 1 }
  const question = object(
    {
      text: nonempty,
      to: { type: 'array', minItems: 1, uniqueItems: true, items: nonempty },
    },
    ['text'],
  )
  return [
    {
      name: 'get_task',
      description:
        'Read the task, stage, full earlier results and thread. Start with {}. For more files, pass the returned cursor as files.after.',
      inputSchema: object({ files: object({ after: nonempty }) }, []),
    },
    {
      name: 'post_update',
      description: 'Post a progress note to the task thread.',
      inputSchema: object({ text }),
    },
    {
      name: 'ask',
      description:
        'Ask one or more questions. List names in to for an addressed question or omit to for anyone. End your turn after asking.',
      inputSchema: object({
        questions: { type: 'array', minItems: 1, items: question },
      }),
    },
    {
      name: 'submit_result',
      description:
        'Hand in the result using the stage schema in the prompt. Correct any errors and end your turn when accepted.',
      inputSchema: object({ result: {} }),
    },
    {
      name: 'add_artifact',
      description:
        'Attach either an HTTP or HTTPS link by url or a file by its relative workspace path. A link does not store the file.',
      inputSchema: {
        ...object(
          {
            url: { ...text, pattern: linkPattern.source },
            path: nonempty,
            title: text,
          },
          [],
        ),
        oneOf: [{ required: ['url'] }, { required: ['path'] }],
      },
    },
    {
      name: 'add_follow_up',
      description:
        'Record a finding for people to act on outside this task. Reusing the key returns the original finding.',
      inputSchema: object({ key: nonempty, title: text, reason: text }),
    },
    {
      name: 'remember',
      description:
        'Save a fact for later stages of this task. Reusing the key replaces the previous memory.',
      inputSchema: object({ key: nonempty, text: nonempty }),
    },
  ] satisfies EngineTools['tools']
}
