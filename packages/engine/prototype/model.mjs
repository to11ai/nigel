// One simulated destination, one job per producer visit. Recorded facts, not
// commands, drive replay. No external work happens in this module.
export function initial(plan) {
  return {
    stage: plan.order[0],
    phase: 'working',
    subject: 1,
    round: 1,
    entries: 1,
    runs: 1,
    submissions: 0,
    results: 0,
    dispatches: 0,
    child: false,
    job: null,
    binding: null,
    history: [],
  }
}
export function fold(state, event) {
  return { ...state, ...event.changes, history: [...state.history, event] }
}
export function replay(plan, events) {
  return events.reduce(fold, initial(plan))
}
export function outstanding(job) {
  return (
    !job?.receipt ||
    !job.transfer ||
    (job.objective === 'completion' && !job.completed)
  )
}
export function step(p, s, action) {
  const [first, middle, last] = p.order
  const job = s.job
  const emit = (note, changes) => fold(s, { note, changes })
  const deny = (reason) => ({ state: s, message: reason })
  const ok = (state) => ({ state, message: state.history.at(-1).note })
  function eligibility(state) {
    const j = state.job,
      b = state.binding
    if (
      !b ||
      b.handle !== j.id ||
      b.entry !== state.round ||
      b.contract !== p.contract ||
      b.subject !== state.subject
    )
      return 'Missing or stale evidence'
    if (j.status === 'pending') return 'pending'
    if (j.status !== 'passed') return 'No verified success'
    if (p.required === 'result_available' && !j.available)
      return 'Result expired'
    return 'ready'
  }
  function reconsider(state) {
    if (state.phase !== 'waiting') return state
    const j = state.job
    const record = (note, changes) => fold(state, { note, changes })
    if (state.stage === last) {
      const reason = eligibility(state)
      if (reason === 'pending') return state
      if (reason !== 'ready') return record(reason, { phase: 'decision' })
      return record(`${last} may start`, {
        phase: 'ready',
        runs: state.runs + 1,
      })
    }
    if (state.binding.subject !== state.subject)
      return record('The verdict belongs to an earlier subject.', {
        phase: 'decision',
      })
    if (j.status === 'pending') return state
    if (j.status === 'outage')
      return record('No business verdict. Keep the round.', {
        phase: 'decision',
      })
    if (!p.verdict[Number(j.status === 'passed')]) {
      if (state.round >= p.max)
        return record('Round limit reached', { phase: 'decision' })
      return record('Negative verdict. Begin a new revision.', {
        round: state.round + 1,
        subject: state.subject + 1,
        entries: state.entries + 1,
        runs: state.runs + 1,
        job: null,
        binding: null,
        phase: 'working',
      })
    }
    return record(`Positive verdict. Start ${middle}.`, {
      stage: middle,
      phase: 'working',
      runs: state.runs + 1,
      entries: state.entries + 1,
    })
  }
  const producing = s.stage === first && s.phase === 'working'
  if (action === 'submit' || action === 'strict') {
    if (!producing || job) return deny('Submission closed or job already sent.')
    return ok(
      emit('Sent one job', {
        submissions: s.submissions + 1,
        job: {
          id: `op-${s.round}`,
          subject: s.subject,
          contract: p.contract,
          entry: s.round,
          objective: action === 'submit' ? 'submission' : 'completion',
          receipt: false,
          transfer: false,
          completed: false,
          available: false,
          status: 'pending',
        },
      }),
    )
  }
  if (action === 'child')
    return producing && !s.child
      ? ok(emit('Another write is outstanding', { child: true }))
      : deny('Mutation admission closed or write already open.')
  if (action === 'clear')
    return s.child
      ? ok(emit('Other write resolved', { child: false }))
      : deny('No other write.')
  if (action === 'move' || action === 'next') {
    if (action === 'next' && s.stage !== middle)
      return deny(`Finish ${middle} first.`)
    if (s.phase !== 'working' && s.phase !== 'waiting')
      return deny('No active course to advance.')
    if (s.stage === last) return deny('Already at the final stage.')
    const reason = eligibility(s)
    if (action === 'move' && !['pending', 'ready'].includes(reason))
      return deny(reason)
    return ok(
      reconsider(
        emit(`Entered ${last} once`, {
          stage: last,
          phase: 'waiting',
          entries: s.entries + 1,
        }),
      ),
    )
  }
  if (!job) return deny('Submit a job first.')
  if (action === 'receipt' && !job.receipt)
    return ok(
      emit('Destination acknowledged submission', {
        job: { ...job, receipt: true },
      }),
    )
  if (action === 'transfer' && job.receipt && !job.transfer)
    return ok(
      emit('Observation owner, identity, authority and retention recorded', {
        job: { ...job, transfer: true },
      }),
    )
  if (
    action === 'finish' ||
    action === 'forged' ||
    typeof action === 'object'
  ) {
    if (!producing) return deny('Contribution already closed.')
    if (s.child || outstanding(job))
      return deny('Outstanding write. No invalid-result charge.')
    const value =
      typeof action === 'object'
        ? action
        : { [p.field]: action === 'forged' ? 'unrelated' : job.id }
    if (p.check && !p.check(value)) return deny('Invalid result schema.')
    if (
      value[p.field] !== job.id ||
      job.subject !== s.subject ||
      job.contract !== p.contract ||
      job.entry !== s.round
    )
      return deny('Ineligible operation reference.')
    const binding = {
      handle: job.id,
      entry: s.round,
      subject: s.subject,
      contract: job.contract,
    }
    return ok(
      reconsider(
        emit('Accepted final contribution. Writes closed.', {
          binding,
          results: s.results + 1,
          ...(p.verdict
            ? { phase: 'waiting' }
            : { stage: middle, runs: s.runs + 1, entries: s.entries + 1 }),
        }),
      ),
    )
  }
  if (
    ['passed', 'negative', 'outage'].includes(action) &&
    job.receipt &&
    job.status === 'pending'
  ) {
    return ok(
      reconsider(
        emit(`Observed ${action}`, {
          job: {
            ...job,
            status: action,
            completed: action !== 'outage',
            available: action === 'passed',
          },
        }),
      ),
    )
  }
  if (action === 'expire' && job.available)
    return ok(emit('Result expired', { job: { ...job, available: false } }))
  if (action === 'change')
    return ok(emit('Target changed', { subject: s.subject + 1 }))
  if (action === 'dispatch' && s.phase === 'ready') {
    const reason = eligibility(s)
    if (reason !== 'ready') return deny(reason)
    return ok(
      emit(`Dispatched ${last} once`, {
        phase: 'done',
        dispatches: s.dispatches + 1,
      }),
    )
  }
  return deny('No change. Check the current job and stage.')
}
export function play(plan, actions) {
  return actions.reduce((s, a) => step(plan, s, a).state, initial(plan))
}
