export const pins = {
  base: 'a'.repeat(40),
  head: 'b'.repeat(40),
  integration: 'c'.repeat(40),
  tree: 'd'.repeat(40),
}
export const control = {
  runnerClass: 'ubuntu-latest',
  runtime: 'node-24.22.3',
  cache: 'cold',
  workers: 4,
  strategy: 'full',
}
export const candidate = { ...control, strategy: 'balanced' }
export const cases = ['root', 'database']

export function sample(
  id: number,
  verdict: number,
  feedback: number,
  fault: string | null = null,
) {
  const side = id % 2 ? 'control' : 'candidate'
  const settings = side === 'control' ? control : candidate
  const time = (s: number) => new Date((id * 1000 + s) * 1000).toISOString()
  const conclusion = fault ? 'failure' : 'success'
  const run = {
    id,
    status: 'completed',
    conclusion,
    head_sha: pins.head,
    event: 'pull_request',
    head_branch: 'topic',
    created_at: time(-5),
    run_attempt: 1,
  }
  function job(
    n: number,
    name: string,
    start: number,
    end: number,
    result: string,
    step?: string,
  ) {
    return {
      id: id * 10 + n,
      run_id: id,
      head_sha: pins.head,
      run_attempt: 1,
      name,
      created_at: time(start),
      started_at: time(start),
      completed_at: time(end),
      conclusion: result,
      steps: step
        ? [{ name: step, completed_at: time(end - 2), conclusion: result }]
        : [],
    }
  }
  return {
    side,
    run,
    settings: { ...settings },
    fault,
    fresh: true,
    report: {
      ...pins,
      run: String(id),
      attempt: 1,
      workers: settings.workers,
      status: fault ? 'failed' : 'passed',
      exit: fault ? 1 : 0,
    },
    jobs: [
      job(1, 'ordinary', 0, verdict - 10, conclusion, 'Run pnpm check'),
      job(
        2,
        'check',
        verdict - 10,
        verdict,
        conclusion,
        'Verify ordinary and extended results',
      ),
      job(3, 'Compare static', 0, feedback + 2, 'success', 'Verify static'),
    ],
    ran: [...cases],
    failures: fault ? [fault] : [],
  }
}

export function replay() {
  return {
    pins,
    variable: 'strategy',
    control,
    candidate,
    jobs: [
      { name: 'ordinary', step: 'Run pnpm check' },
      { name: 'check', step: 'Verify ordinary and extended results' },
      { name: 'Compare static', step: 'Verify static' },
    ],
    cases,
    repetitions: 2,
    faults: ['database'],
    samples: [
      sample(1, 200, 60),
      sample(2, 180, 50),
      sample(3, 220, 70),
      sample(4, 190, 60),
      sample(5, 120, 40, 'database'),
      sample(6, 110, 30, 'database'),
    ],
  }
}
