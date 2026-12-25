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

export function planAdvance({ boardTasks, ledgerState, root, maxParallel, activeCount = 0, defaultRole = 'builder' }) {
  const selected = []
  const skipped = []
  const activeDispatches = Object.values(ledgerState.dispatches ?? {}).filter(d => !['cancelled', 'done', 'delivery_unknown', 'reconciliation_required', 'superseded'].includes(d.status))
  const activeTaskIds = new Set(activeDispatches.map(d => d.taskId))
  const activeScopes = []
  for (const d of activeDispatches) for (const s of d.writeScopes ?? []) activeScopes.push(normalizeScope(s))
  const room = Math.max(0, maxParallel - activeCount - activeTaskIds.size)
  for (const t of boardTasks) {
    if (t.status === 'deleted' || t.status === 'completed') continue
    if (!ledgerState.tasks[t.id]) {
      if (t.status === 'pending') skipped.push({ taskId: t.id, reason: 'not enrolled: run team_acceptance(action:"plan", taskId) first' })
      continue
    }
    if (activeTaskIds.has(t.id)) { skipped.push({ taskId: t.id, reason: 'already has an active dispatch' }); continue }
    if (t.status === 'in_progress' && (!ledgerState.dispatches[t.id] || ['superseded', 'cancelled'].includes(ledgerState.dispatches[t.id].status))) {
      // Orphan from a crash after official reassign but before dispatch_intent: re-dispatch cleanly.
    } else if (t.status !== 'pending' || t.ready !== true) {
      skipped.push({ taskId: t.id, reason: t.status !== 'pending' ? 'status is ' + t.status : 'blocked by unfinished dependencies' })
      continue
    }
    const badUpstream = (t.blockedBy ?? []).filter(upId => {
      const up = boardTasks.find(x => x.id === upId)
      if (!up || up.status !== 'completed') return true
      if (!ledgerState.tasks[upId]) return false
      return !evaluateTaskAcceptance(ledgerState, upId, { root }).ok
    })
    if (badUpstream.length > 0) { skipped.push({ taskId: t.id, reason: 'upstream credentials missing/stale: ' + badUpstream.join(', ') }); continue }
    if (selected.length >= room) { skipped.push({ taskId: t.id, reason: 'maxParallel limit reached' }); continue }
    const scopeList = effectiveScopes(t, ledgerState.tasks[t.id])
    const overlap = scopeList.filter(s => activeScopes.some(active => scopesOverlap(s, active)))
    if (overlap.length > 0) { skipped.push({ taskId: t.id, reason: 'writeScopes overlap active: ' + overlap.join(', ') }); continue }
    for (const s of scopeList) activeScopes.push(normalizeScope(s))
    selected.push({ taskId: t.id, writeScopes: scopeList, role: ledgerState.tasks[t.id].role ?? defaultRole })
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
