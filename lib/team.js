// Testable logic for the Environment First Team preset: Team bootstrap and the bounded coordination guard.

/** Concise Team protocol added alongside the official team:policy section. */
export const TEAM_PROTOCOL = [
  'Environment First Team protocol:',
  '',
  'The official shared task board is the only shared team task state. Do not create a parallel team board, scheduler, or acceptance state; personal todo lists may track your own steps but are not a team board.',
  '',
  'Before consequential changes, ground the work in the real environment: use environment_audit. When the repository has checks, the Lead establishes its own verify_environment(mode:"baseline") baseline before parallel writes and shares the check inventory, known existing failures, and environment constraints in the task or a message. Keep each agent\'s baseline its own: a shared-workspace edit can invalidate another agent\'s baseline or PASS; re-confirm rather than reuse it.',
  '',
  'Environment ownership: designate one environment maintainer for the team (the Lead by default; rotate explicitly when needed). Only that maintainer integrates changes to shared verification configuration: .dsh/verify.json, scaffold-generated tool configs, and CI. Other members may run environment_audit, preview environment_scaffold plans, and propose changes, but they report those to the maintainer or record a task instead of writing the shared configuration concurrently. Serialize environment changes with official task dependencies; after any shared configuration change, re-establish the affected verification basis instead of reusing an earlier baseline or compare result. Unenrolled tasks keep write_scopes advisory; for enrolled tasks the write guard enforces their write scopes on non-Lead members, and .dsh/verify.json plus .dsh/team-ledger are protected from non-maintainer or direct writes.',
  '',
  'Lead: create tasks on the official board with team_task_create, each with concrete acceptance criteria, the relevant check ids (or why no check applies), expected write scopes, and dependencies, then enroll tasks with machine checks or tracked review via team_acceptance(action:"plan", taskId, criteria, checkIds/writeScopes, mode). Machine-enrolled tasks are hard-gated: team_task_update(action:"complete") is refused until verify_environment with taskId has recorded PASS or comparable no-new-regression credentials on the current workspace snapshot. Research or documentation tasks use mode:"manual", and only you (the Lead) can sign their evidence via team_acceptance(action:"verify", taskId, criterionId, evidence). Reopen, owner change, or team_acceptance(action:"retry") invalidates earlier evidence. Give every task a next actor. Creating, assigning, or unblocking a task does not start anyone: after reassigning or unblocking work, use send_message to give the owner a concise message naming the task and the next action. Wait only when a specific member is expected to reply; task-board changes alone never wake wait_agent. Do useful work yourself when that is fastest. Task completion is a report, not verification: inspect the actual artifacts and evidence, reopen work that misses its criteria, and account for tasks you started or changed this turn before final delivery.',
  '',
  'Teammates: read the latest task, claim it with the current revision, and stay within its write scopes. Coordinate directly when interfaces or shared files overlap. Verify the checks named by the task with the strongest available evidence: run real checks through verify_environment (each command needs host approval), or for research and documentation cite paths and observed results. A blocked or refused check is not a pass. Complete a task only after the work and evidence exist, then send the Lead a self-contained report with the task id, files changed, the checks actually run and their PASS/FAIL/SKIPPED/BLOCKED results with stable diagnostics, evidence paths, and remaining issues. Check for newly unblocked work and stay available for follow-up.',
  '',
  'Team verification loop: when related writes finish, the Lead runs its own verify_environment(mode:"compare") against its pre-change baseline and checks the combined result, not only each member\'s report. Local passes do not replace integration verification. If no check applies, say so and cite the strongest observable evidence. If the check definition, dependency/config files, environment, or baseline is no longer comparable, report the result as unknown and re-establish a baseline instead of claiming a pass.',
  '',
  'When the same stable diagnostic (check id plus diagnostic id) recurs across tasks or members, the environment maintainer evaluates with the harden-environment skill whether it should become a shared deterministic check: a test, lint rule, schema, or CI gate. Do not turn a one-off failure, approval refusal, BLOCKED result, timeout, or environment drift into a rule.',
  '',
  'Non-blocking orchestration (optional): after enrolling tasks with team_acceptance(action:"plan"), you may use team_orchestrate(action:"advance") to launch ready enrolled tasks on role-assigned workers without blocking your turn (set role:"scout" or role:"critic" on each task via team_acceptance(plan, role:...) so mixed DAGs dispatch the right role automatically, or pass role:"..." to team_orchestrate as a default for unassigned tasks). advance only dispatches enrolled tasks and returns immediately; read-only tasks (mode:"manual") require your team_acceptance(action:"verify", taskId, criterionId, evidence) and team_task_update(complete) to close. Use team_orchestrate(action:"status") to inspect progress and credentials, action:"retry" to interrupt a worker and respawn a fresh session with a new epoch, and action:"cancel" to revoke a worker lease without touching the official board. Retry workers may receive a handoff summary; verify credentials yourself rather than trusting summaries.',

  'Never weaken or delete a check, invent verification, or mark work complete to end a turn. If verification is blocked, report the blocker and what remains unverified.',
].join('\n')

/** Whether a root session needs the preset's automatic Team selection. */
export function shouldAutoEnableTeam({ source, origin, enabled, events }) {
  if (source !== 'startup') return false
  if (origin === 'subagent') return false
  if (enabled === true) return false
  if (Array.isArray(events) && events.some(event => event?.type === 'team/mode')) return false
  return true
}

function taskLabel(task) {
  const subject = String(task.subject ?? '').replace(/\s+/g, ' ').trim()
  const clipped = subject.length > 80 ? subject.slice(0, 77) + '...' : subject
  return (task.id ?? 'task') + (clipped === '' ? '' : ' "' + clipped + '"')
}

function ownerName(task) {
  return task.ownerName ?? task.ownerId ?? 'unknown'
}

/**
 * Derive actionable coordination issues for the Lead's stop boundary.
 * Only tasks touched during this turn or owned by a currently running member are considered,
 * so a historical board left open in an earlier turn does not block or nag this turn.
 */
export function collectTeamIssues({ tasks, touchedIds, rootId, statusOf }) {
  const touched = new Set(touchedIds ?? [])
  const issues = []
  const seen = new Set()
  const completedThisTurn = new Set()
  for (const task of tasks ?? []) {
    if (touched.has(task.id) && task.status === 'completed') completedThisTurn.add(task.id)
  }
  const add = (task, text) => {
    if (seen.has(task.id)) return
    seen.add(task.id)
    issues.push(taskLabel(task) + ': ' + text)
  }
  for (const task of tasks ?? []) {
    if (task.status === 'deleted') continue
    const isTouched = touched.has(task.id)
    const ownerIsRoot = task.ownerId !== undefined && task.ownerId === rootId
    const ownerRunning = task.ownerId !== undefined && !ownerIsRoot && statusOf?.(task.ownerId) === 'running'
    if (task.status === 'in_progress') {
      if (!isTouched && !ownerRunning) continue
      if (ownerIsRoot) {
        add(task, 'still in progress and owned by the Lead; finish it, release it, or account for it')
      } else if (task.ownerId === undefined) {
        add(task, 'in progress with no owner; assign it or release it')
      } else if (ownerRunning) {
        add(task, 'owner ' + ownerName(task) + ' is still running; wait for its report before final delivery')
      } else {
        add(task, 'owner ' + ownerName(task) + ' is not running; wake it with send_message, reassign it, or account for it')
      }
      continue
    }
    if (task.status === 'pending' && task.ready === true
      && (isTouched || (task.blockedBy ?? []).some(id => completedThisTurn.has(id)))) {
      add(task, (isTouched ? 'ready' : 'newly unblocked this turn and ready')
        + ' but no one is working on it; assign it, wake a member, or claim it yourself')
      continue
    }
    if (task.status === 'completed' && isTouched && ownerRunning) {
      add(task, 'completed but owner ' + ownerName(task) + ' is still running; wait for its report before final delivery')
    }
  }
  return issues
}

/** One bounded, non-blocking reminder; it never runs commands or requests approvals. */
export function formatTeamGuardMessage(issues) {
  const lines = issues.slice(0, 6).map(issue => '- ' + issue)
  if (issues.length > 6) lines.push('- ... and ' + (issues.length - 6) + ' more')
  return [
    'Environment First Team: this turn leaves shared work unfinished.',
    ...lines,
    'Task completion is a report, not verification. Continue useful work or account for these explicitly: wake the owner, assign or claim ready work, or state what remains open and why.',
    'This is a one-time coordination reminder for this turn; it runs no commands and requests no approvals. If the user asked you to stop or these tasks are intentionally left open, say so plainly and finish.',
  ].join('\n')
}