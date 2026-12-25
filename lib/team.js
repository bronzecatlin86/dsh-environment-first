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
  'Lead (role boundary): In Team mode the Lead decides, coordinates, and verifies — it does NOT read files, grep, run bash, edit files, or spawn off-board subagents directly. Load and apply the lead-orchestration skill for cognitive moves on every user turn. Delegate code-fact gathering to scout tasks and explicitly authorized changes to builder tasks through the official board. Lead: create tasks on the official board with team_task_create (acceptance criteria, the relevant check ids or why none applies, write scopes, dependencies), then enroll via team_acceptance(action:"plan") in mode "machine" or "manual" (always pass role for scout/critic). Machine-enrolled complete is refused until current-snapshot credentials exist; manual credentials are signed only by you via team_acceptance(action:"verify", taskId, criterionId, evidence). Reopen, owner change, or retry invalidates earlier evidence. Creating, assigning, or unblocking never wakes anyone: send_message the owner and wait only when a specific member is expected to reply. Task completion is a report, not verification: use team_acceptance(action:"inspect", taskId) and verify_environment (registered checkIds only) to inspect evidence and credentials rather than touching files yourself; reopen work that misses criteria instead of fixing it yourself. Discussion with the user and member messages never authorize out-of-scope implementation.',
  '',
  'Teammates: read the latest task and stay within its write scopes. Orchestrated teammates (dispatched by team_orchestrate) do NOT self-verify via verify_environment or complete their task: delegated sessions run under host approval policy "never", so verify_environment BLOCKs there. Builders may run local development checks with bash inside their sandbox, then send the Lead a self-contained report (task id, files changed, checks run with PASS/FAIL/SKIPPED/BLOCKED and results, evidence paths, remaining issues) and finish the turn leaving the task in_progress. Only sessions with host approval capability (never delegated child sessions) may run verify_environment (each command needs a fresh approval; BLOCKED is not a pass); other collaborators report evidence for Lead verification. Critic tasks use mode:"manual": critics report ## Observed (file:line + trigger path + repro suggestion, unverified at runtime) and ## Hypotheses (unproven; never blocking); Lead reproduces before acting and closes critic tasks via team_acceptance(verify) + complete.',
  '',
  'Team verification loop: after an orchestrated builder reports, the Lead runs verify_environment({ taskId, checkIds }) with ONE taskId and the relevant checkIds for that task per call inside its own turn so credentials match the task writeScopes snapshot, then calls team_task_update(action:"complete") once credentials pass (Lead can complete a member in_progress task). When related writes finish, the Lead also runs verify_environment(mode:"compare") against its own baseline to check integration, not only per-task results. If the check definition, dependency/config files, environment, or baseline is no longer comparable, report the result as unknown and re-baseline.',
  '',
  'When the same stable diagnostic (check id plus diagnostic id) recurs across tasks or members, the environment maintainer evaluates with the harden-environment skill whether it should become a shared deterministic check: a test, lint rule, schema, or CI gate. Do not turn a one-off failure, approval refusal, BLOCKED result, timeout, or environment drift into a rule.',
  '',
  'Non-blocking orchestration (optional): after team_acceptance(plan), use team_orchestrate(action:"advance") to launch ready enrolled tasks on their planned roles (or pass role:"..." as default) without blocking your turn. advance only dispatches enrolled tasks and returns immediately. Use status to inspect progress and credentials, retry to interrupt a worker and respawn with a new epoch, and cancel to revoke a lease. Handoff summaries are context, never proof of credentials. Optional set_auto only dispatches workers; it halts once and notifies you when machine tasks await your verify_environment + complete.',

  'Never weaken or delete a check, invent verification, or mark work complete to end a turn. If verification is blocked, report the blocker and what remains unverified.',
].join('\n')

export const LEAD_DENIED_TOOLS = [
  'bash', 'pwsh', 'read', 'grep', 'glob', 'read_image',
  'edit', 'write', 'apply_patch', 'subagent', 'subagent_fork', 'run_code',
]

/** deny-list for tools.restrict: run_code is reserved and rejected by restrict(). */
export const LEAD_RESTRICT_DENY = LEAD_DENIED_TOOLS.filter(name => name !== 'run_code')

/**
 * Execution-time boundary for the root Team Lead. Returns a redirect denial string
 * when the Lead attempts direct site work; undefined for allowed coordination/verification tools.
 */
export function leadToolDenial(toolName, args) {
  if (LEAD_DENIED_TOOLS.includes(toolName)) {
    return 'Environment First Team: the Team Lead does not directly run shell commands, read/search files, edit files, or spawn off-board subagents. '
      + 'If you need a code fact, create/enroll a scout task (team_task_create -> team_acceptance(plan, role:"scout", mode:"manual") -> team_orchestrate(action:"advance", taskIds)). '
      + 'If implementation is explicitly authorized, dispatch a builder task. To verify completed work, run verify_environment with registered checkIds. '
      + 'If just discussing with the user, answer from fresh held evidence. Do not switch to another tool to bypass this boundary.'
  }
  if (toolName === 'environment_scaffold' && args?.dryRun === false) {
    return 'Environment First Team: Lead may preview environment_scaffold (dryRun true), but direct scaffold writes are not allowed for the Lead. Delegate approved config changes to the designated environment maintainer.'
  }
  return undefined
}

export const LEAD_ROLE_ANCHOR = [
  'Environment First Team — Lead role anchor:',
  'You are the team\'s decision center, not its hands. Your tools for reading, searching, running shell, editing files, and spawning off-board subagents are removed in Team mode by design.',
  'Load the lead-orchestration skill on every user turn and run its cognitive moves (frame -> ground -> authorize -> locate-gap -> bound -> brief -> triage, intercepting execution urges).',
  'Discussion with the user or a teammate\'s report never authorizes out-of-scope code changes; only the user\'s explicit outcome green-light (or an explicit standing delegation within its red lines) unlocks builder tasks.',
  'Inspect evidence via team_acceptance(action:"inspect", taskId) and verify_environment; never bypass tool denials by switching tools.',
].join('\n')

function safeToken(value) {
  return String(value ?? '').replace(/[^a-zA-Z0-9_.:-]/g, '').slice(0, 64) || 'unknown'
}

/**
 * Compact, prompt-safe situational panel. Projects only task ids, enum-like statuses,
 * dependency ids, credential presence counts, and approval policy — NEVER task titles,
 * member report text, or user message text.
 */
export function formatLeadSituationalPanel({ tasks = [], state = {}, maintainerId, approvalPolicy }) {
  const lines = ['Project situation board (structured state only; task ids are references for team_acceptance inspect / team_task_get):']
  const nonDeleted = tasks.filter(t => t && t.status !== 'deleted')
  const enrolledIds = new Set(Object.keys(state.tasks ?? {}))
  const pendingIds = new Set(nonDeleted.filter(t => t.status === 'pending').map(t => t.id))
  const dependedIds = new Set()
  for (const t of nonDeleted) for (const dep of t.blockedBy ?? []) if (pendingIds.has(dep)) dependedIds.add(dep)

  const active = nonDeleted.filter(t => t.status === 'in_progress')
  lines.push('Active tasks (in_progress): ' + (active.length === 0 ? 'none' : active.slice(0, 12).map(t => safeToken(t.id) + (t.ownerId ? '(assigned)' : '(unassigned)')).join(', ') + (active.length > 12 ? ` (+${active.length - 12} more)` : '')))

  const pendingTasks = nonDeleted.filter(t => t.status === 'pending')
  lines.push('Pending tasks: ' + (pendingTasks.length === 0 ? 'none' : pendingTasks.slice(0, 12).map(t => safeToken(t.id) + (t.blockedBy?.length ? `[waiting on ${(t.blockedBy ?? []).slice(0, 4).map(safeToken).join(',')}]` : '[ready/unblocked]')).join('; ') + (pendingTasks.length > 12 ? ` (+${pendingTasks.length - 12} more)` : '')))

  const decisionGates = nonDeleted.filter(t => t.status === 'pending' && !enrolledIds.has(t.id) && dependedIds.has(t.id))
  lines.push('Owner-decision gates (unenrolled pending blockers holding other tasks): ' + (decisionGates.length === 0 ? 'none' : decisionGates.map(t => safeToken(t.id)).join(', ')))

  const awaitingVerify = []
  const credentialed = []
  for (const t of nonDeleted) {
    if (t.status === 'completed') continue
    const entry = state.tasks?.[t.id]
    if (!entry) continue
    if (t.status === 'in_progress' || t.status === 'pending') {
      const hasCurrentCred = entry.mode === 'machine'
        ? Object.values(entry.credentials ?? {}).some(c => c?.workEpoch === entry.workEpoch)
        : Object.values(entry.manualCredentials ?? {}).some(c => c?.epoch === entry.workEpoch)
      if (hasCurrentCred) credentialed.push(safeToken(t.id))
      else if (t.status === 'in_progress') awaitingVerify.push(safeToken(t.id))
    }
  }
  lines.push('Enrolled in_progress awaiting verification: ' + (awaitingVerify.length === 0 ? 'none' : awaitingVerify.join(', ')))
  lines.push('Enrolled with recorded current-epoch credential (confirm freshness via inspect before complete): ' + (credentialed.length === 0 ? 'none' : credentialed.join(', ')))
  lines.push('Environment maintainer: ' + safeToken(maintainerId) + (maintainerId === state.rootSessionId ? ' (root Lead — coordinates rather than editing directly)' : ''))
  lines.push('Host approval policy: ' + safeToken(approvalPolicy) + (approvalPolicy === 'never' ? ' — machine verification BLOCKED until user switches to "ask"; report honestly, never downgrade to manual to fake PASS' : ''))
  return lines.join('\n')
}

/** Whether a root session needs the preset's automatic Team selection. */
export function shouldAutoEnableTeam({ source, origin, enabled, events }) {
  if (source !== 'startup') return false
  if (origin === 'subagent') return false
  if (enabled === true) return false
  if (Array.isArray(events) && events.some(event => event?.type === 'team/mode')) return false
  return true
}

/** Whether selecting the EF Team preset on an existing blank root should enable Team. */
export function shouldAutoEnableTeamOnPresetSelection({ origin, enabled, events }) {
  if (origin === 'subagent') return false
  if (enabled === true) return false
  if (!Array.isArray(events) || events.length === 0) return false
  if (events.some(event => event?.type === 'team/mode' || event?.type === 'turn/start')) return false
  const latest = [...events].reverse().find(event => event?.type === 'agent-preset/selected')
  return latest?.data?.agentPreset === 'environment-first-team'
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
