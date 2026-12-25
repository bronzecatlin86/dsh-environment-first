export const STANDBY_PROMPT = 'You are a teammate in an Environment First Team. Stand by: do not edit files or run checks yet. Reply briefly with READY and wait for a formal assignment message that begins with [EFT-DISPATCH ...].'

function normalizeScope(s) {
  return String(s).replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
}

export function scopesOverlap(left, right) {
  const a = normalizeScope(left)
  const b = normalizeScope(right)
  if (a === '' || b === '' || a === '.' || b === '.') return true
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}

import { createHash } from 'node:crypto'
import { evaluateTaskAcceptance, formatTaskVerification } from './acceptance.js'
import { formatDispatchHeader } from './dispatch.js'

/** Exact failure signature over sorted checkId:diagnosticId pairs (empty if no diagnostics). */
export function failureSignatureForOutcome(outcome, checkIds) {
  const wanted = new Set(checkIds ?? [])
  const parts = []
  for (const r of outcome?.results ?? []) {
    if (wanted.size > 0 && !wanted.has(r.id)) continue
    if (r.status !== 'FAIL') continue
    for (const d of r.diagnostics ?? []) {
      if (d?.id) parts.push(r.id + ':' + d.id)
    }
  }
  const uniq = [...new Set(parts)].sort()
  if (uniq.length === 0) return undefined
  return createHash('sha256').update(uniq.join('\n')).digest('hex').slice(0, 16)
}

export function buildPremiseChallengeText(streak) {
  if (!streak?.premiseChallenge || !streak.signature) return ''
  return [
    '[ATTACK THE PREMISE required — repeated identical failure signature ' + streak.signature + ' observed ' + streak.count + ' consecutive verification runs]',
    'Prior fixes failed on the exact same check diagnostics. Do NOT write another patch on the same unverified premise.',
    'First: state the shared assumption behind those failed attempts, write a minimal probe/test/command that directly tests that assumption, run it, and include the probe command + observed output in your report to Lead. Only after the premise is confirmed (or replaced by evidence) propose a root-cause change.',
  ].join('\n')
}

/**
 * Build a ledger 'task_verify_outcome' event only for decisive runs: a real PASS /
 * comparable no-new-regression result, or a FAIL with an exact failure signature.
 * BLOCKED, SKIPPED, timeout, approval refusal and other non-decisive runs are neutral
 * and must not reset a consecutive failure streak.
 */
export function buildTaskVerifyOutcomeEvent(outcome, taskId, entry, workspaceHash) {
  if (!entry || entry.mode !== 'machine') return undefined
  const criteriaChecks = [...new Set((entry.criteria ?? []).flatMap(c => c.checkIds ?? []))]
  const signature = outcome?.status === 'FAIL' ? failureSignatureForOutcome(outcome, criteriaChecks) : undefined
  const okRun = outcome?.status === 'PASS' || Boolean(outcome?.baselineDelta?.comparable && outcome.baselineDelta.new?.length === 0 && outcome.baselineDelta.unknown?.length === 0)
  if (!okRun && signature === undefined) return undefined
  return { type: 'task_verify_outcome', taskId, ok: okRun, signature, epoch: entry.workEpoch, workspaceHash }
}

import { effectiveScopes } from './ledger.js'
import {
  INVITE_WINDOW_MS, MAX_INVITES_PER_TASK, UNRECONCILED_RESERVATION_STATUSES,
  activeInvitesForTask, idleMembersForRole, isReusableRole, rankMembersForTask, unreconciledReservations,
} from './member-pool.js'

const ACTIVE_DISPATCH_EXCLUDED = ['cancelled', 'done', 'delivery_unknown', 'reconciliation_required', 'superseded']

/**
 * Single admission gate shared by planAdvance (Lead advance) and member claim.
 * Returns { dispatchable, reason } or { dispatchable: true, writeScopes, role }.
 *
 * Unreconciled claim reservations (`reserving`/`reconciling`/`frozen`/`awaiting-replan`) are rejected
 * BEFORE the orphan-recovery branch: an in_progress board task with a cancelled dispatch must never
 * be handed to a second worker while an earlier claim may still be completing.
 *
 * `extraActiveScopes` lets a caller reserve scopes for tasks it has already selected in the same pass.
 */
export function checkTaskDispatchable({ boardTasks, ledgerState, taskId, root, extraActiveScopes = [] }) {
  const board = Array.isArray(boardTasks) ? boardTasks : []
  const state = ledgerState ?? {}
  const task = board.find(t => t && t.id === taskId)
  if (task === undefined) return { dispatchable: false, reason: 'task not found on official board' }
  if (task.status === 'deleted' || task.status === 'completed') return { dispatchable: false, reason: 'status is ' + task.status }

  const reservation = state.pool?.reservations?.[taskId]
  if (reservation !== undefined && UNRECONCILED_RESERVATION_STATUSES.includes(reservation.status)) {
    return { dispatchable: false, reason: 'unreconciled claim reservation (' + reservation.status + ') for task ' + taskId + '; reconcile the claim before dispatching' }
  }

  const entry = state.tasks?.[taskId]
  if (entry === undefined) return { dispatchable: false, reason: 'not enrolled: run team_acceptance(action:"plan", taskId) first' }

  const allDispatches = Object.values(state.dispatches ?? {}).filter(d => d && typeof d === 'object')
  const activeDispatches = allDispatches.filter(d => !ACTIVE_DISPATCH_EXCLUDED.includes(d.status))
  const activeTaskIds = new Set(activeDispatches.map(d => d.taskId))
  if (activeTaskIds.has(taskId)) return { dispatchable: false, reason: 'already has an active dispatch' }

  // Orphan recovery: official in_progress without a usable dispatch (crash after reassign, before intent).
  const ownDispatch = state.dispatches?.[taskId]
  const orphanRecovery = task.status === 'in_progress' && (ownDispatch === undefined || ['superseded', 'cancelled'].includes(ownDispatch.status))
  if (!orphanRecovery) {
    if (task.status !== 'pending') return { dispatchable: false, reason: 'status is ' + task.status }
    if (task.ready !== true) return { dispatchable: false, reason: 'blocked by unfinished dependencies' }
  }

  const badUpstream = (task.blockedBy ?? []).filter(upId => {
    const up = board.find(x => x && x.id === upId)
    if (!up || up.status !== 'completed') return true
    if (!state.tasks?.[upId]) return false
    return !evaluateTaskAcceptance(state, upId, { root }).ok
  })
  if (badUpstream.length > 0) return { dispatchable: false, reason: 'upstream credentials missing/stale: ' + badUpstream.join(', ') }

  const boardById = new Map(board.map(t => [t.id, t]))
  const activeScopes = (Array.isArray(extraActiveScopes) ? extraActiveScopes : []).map(normalizeScope)
  // Active lease conflicts follow the official current board scope.
  for (const d of activeDispatches) {
    for (const s of effectiveScopes(boardById.get(d.taskId), state.tasks?.[d.taskId])) activeScopes.push(normalizeScope(s))
  }
  // Frozen reconciliations and unresolved deliveries keep both the official scope and the lease's issued scope.
  for (const d of allDispatches.filter(d => d.status === 'reconciliation_required' || d.status === 'delivery_unknown')) {
    const scopes = new Set([
      ...effectiveScopes(boardById.get(d.taskId), state.tasks?.[d.taskId]),
      ...(Array.isArray(d.writeScopes) ? d.writeScopes : []),
    ])
    for (const s of scopes) if (typeof s === 'string' && s !== '') activeScopes.push(normalizeScope(s))
  }
  // Unreconciled reservations still occupy their write domain even though they grant no write permission.
  for (const r of unreconciledReservations(state)) {
    const scopes = new Set([
      ...effectiveScopes(boardById.get(r.taskId), state.tasks?.[r.taskId]),
      ...(Array.isArray(r.writeScopes) ? r.writeScopes : []),
    ])
    for (const s of scopes) if (typeof s === 'string' && s !== '') activeScopes.push(normalizeScope(s))
  }
  const scopeList = effectiveScopes(task, entry)
  const overlap = scopeList.filter(s => activeScopes.some(active => scopesOverlap(s, active)))
  if (overlap.length > 0) return { dispatchable: false, reason: 'writeScopes overlap active: ' + overlap.join(', ') }
  return { dispatchable: true, writeScopes: scopeList, role: entry.role }
}

export function planAdvance({ boardTasks, ledgerState, root, maxParallel, activeCount = 0, defaultRole = 'builder' }) {
  const selected = []
  const skipped = []
  const allDispatches = Object.values(ledgerState.dispatches ?? {}).filter(d => d && typeof d === 'object')
  const activeDispatches = allDispatches.filter(d => !ACTIVE_DISPATCH_EXCLUDED.includes(d.status))
  const activeTaskIds = new Set(activeDispatches.map(d => d.taskId))
  const room = Math.max(0, maxParallel - activeCount - activeTaskIds.size)
  const selectedScopes = []
  for (const t of boardTasks) {
    if (t.status === 'deleted' || t.status === 'completed') continue
    const check = checkTaskDispatchable({
      boardTasks, ledgerState, taskId: t.id, root,
      extraActiveScopes: selectedScopes,
    })
    if (!check.dispatchable) {
      skipped.push({ taskId: t.id, reason: check.reason })
      continue
    }
    if (selected.length >= room) { skipped.push({ taskId: t.id, reason: 'maxParallel limit reached' }); continue }
    for (const s of check.writeScopes) selectedScopes.push(normalizeScope(s))
    selected.push({ taskId: t.id, writeScopes: check.writeScopes, role: check.role ?? defaultRole })
  }
  return { selected, skipped }
}

export function buildAssignmentMessage({ dk, taskId, subject, entry, handoffText, root, role = 'builder' }) {
  const readOnly = role === 'scout' || role === 'critic'
  const lines = [
    formatDispatchHeader(dk),
    'Assignment for official Team task ' + taskId + ': ' + subject,
    'Official task status is already in_progress and assigned to you on the Team board. Do NOT call team_task_update(action:"claim") — it would alter ownership/revision and invalidate epoch tracking.',
    readOnly
      ? 'This is a read-only ' + role + ' assignment: do not modify files or run shell commands. When your investigation is complete, send your evidence-backed report to lead with send_message({ agent: "lead", message: "..." }) including task id' + (role === 'critic' ? ', organized into exactly two sections: ## Observed (file:line + concrete triggering input/path + why it fails + a specific test/command the Lead can run to reproduce; explicitly say if empty, and do NOT claim runtime reproduction you could not run) and ## Hypotheses (unproven suspicions with what test would settle them; these do not block acceptance). Remember mode is manual so Lead signs evidence via team_acceptance(verify)' : ', findings, exact file paths, and open questions') + '. Do not call team_task_update(action:"complete"); the Lead verifies and completes the official task.'
      : 'When finished: you may run local development checks with bash inside your session sandbox, then report to the Lead with send_message({ agent: "lead", message: "..." }) naming task id ' + taskId + ', files changed, checks you ran with their PASS/FAIL/BLOCKED results and evidence paths, and remaining issues. Do NOT call verify_environment to sign credentials (delegated subagents run under host approval policy "never" and will be BLOCKED) and do NOT call team_task_update(action:"complete"). Leave the official task in_progress owned by you; the Lead runs verify_environment({ taskId:"' + taskId + '" }) and completes the task after credentials pass. Then finish your turn and remain available.',
    '',
    formatTaskVerification(entry, { ok: false, reasons: [readOnly ? 'report findings with send_message; the Lead verifies and completes the task' : 'report changes and local check results with send_message; the Lead runs verify_environment({ taskId }) and completes the task'] }),
  ]
  const premise = !readOnly ? buildPremiseChallengeText(entry?.failureStreak) : ''
  if (premise) lines.push('', premise)
  if (handoffText) lines.push('', handoffText)
  return lines.join('\n')
}

export function buildHandoffText({ taskId, entry, prevSummary }) {
  if (!prevSummary && (!entry.attempts || entry.attempts.length === 0)) return ''
  const lines = ['[EFT-HANDOFF task=' + taskId + ' epoch=' + entry.workEpoch + ' at=' + new Date().toISOString() + '] (handoff summary only — NOT proof that credentials are currently valid)']
  if (entry.writeScopes?.length) lines.push('Declared writeScopes: ' + entry.writeScopes.join(', '))
  if (prevSummary) lines.push('Prior report summary: ' + String(prevSummary).slice(0, 3000))
  for (const a of (entry.attempts ?? []).slice(-2)) lines.push('Prior attempt epoch ' + a.epoch + ' failure context: ' + a.note.slice(0, 1500))
  return lines.join('\n').slice(0, 4000)
}
export function buildUpstreamHandoffText(taskId, boardTasks, ledgerState, ownEntry) {
  const blocks = []
  let total = 0
  const deps = ownEntry?.blockedBy ?? boardTasks.find(t => t.id === taskId)?.blockedBy ?? []
  for (const upId of deps) {
    const upLedger = ledgerState.tasks[upId]
    if (!upLedger) continue
    const upBoard = boardTasks.find(t => t.id === upId)
    const head = '[EFT-UPSTREAM task=' + upId + ' status=' + (upBoard?.status ?? 'unknown') + ' epoch=' + upLedger.workEpoch + ' at=' + new Date(upLedger.lastSummaryAt ?? upLedger.updatedAt).toISOString() + ']'
    const lines = [head]
    if (upLedger.writeScopes?.length) lines.push('Declared upstream scope: ' + upLedger.writeScopes.join(', ') + ' (observed scope declarations, not exclusive author proof)')
    if (upLedger.lastSummary) lines.push('Reported summary: ' + String(upLedger.lastSummary).slice(0, 3000))
    lines.push('Upstream credentials are re-checked by the scheduler; summaries are context only, not verification proof.')
    const text = lines.join('\n').slice(0, 4000)
    if (total + text.length > 16000) break
    blocks.push(text)
    total += text.length
  }
  const own = buildHandoffText({ taskId, entry: ownEntry, prevSummary: '' })
  const joined = [...blocks, own].filter(Boolean).join('\n\n')
  return joined.slice(0, 16000)
}

/**
 * M2b candidate-invitation selection (pure). Only ready, unowned, dispatchable enrolled tasks left
 * unassigned after the current advance pass are candidates; tasks selected for dispatch in this pass
 * (`excludeTaskIds`) are never invited (advance has priority). Invitations are advisory: nothing here
 * writes the board, creates a lease or grants write rights, and a recorded invite is never repeated
 * for the same task+member. At most `limit` invitations are outstanding per task at a time.
 */
export function planCandidateInvites({
  boardTasks, ledgerState, root, excludeTaskIds = [], now = Date.now(), windowMs = INVITE_WINDOW_MS, limit = MAX_INVITES_PER_TASK,
} = {}) {
  const boardById = new Map((boardTasks ?? []).filter(t => t && t.id !== undefined).map(t => [t.id, t]))
  const excluded = new Set(excludeTaskIds)
  const out = []
  for (const task of boardTasks ?? []) {
    if (!task || task.status !== 'pending' || task.ready !== true) continue
    if (excluded.has(task.id) || !Number.isSafeInteger(task.revision)) continue
    const gate = checkTaskDispatchable({ boardTasks, ledgerState, taskId: task.id, root })
    if (!gate.dispatchable) continue
    const role = gate.role ?? 'builder'
    if (!isReusableRole(role)) continue
    const outstanding = activeInvitesForTask(ledgerState, task.id, now).length
    const room = limit - outstanding
    if (room <= 0) continue
    const alreadyInvited = ledgerState?.pool?.invites?.[task.id] ?? {}
    const idle = idleMembersForRole(ledgerState, role, { boardById }).filter(m => alreadyInvited[m.id] === undefined)
    if (idle.length === 0) continue
    const tags = ledgerState.tasks?.[task.id]?.domainTags ?? []
    for (const member of rankMembersForTask(idle, tags).slice(0, room)) {
      out.push({
        taskId: task.id, role, memberId: member.id, boardRevision: task.revision,
        subject: String(task.subject ?? task.id), domainTags: tags, windowMs,
      })
    }
  }
  return out
}
