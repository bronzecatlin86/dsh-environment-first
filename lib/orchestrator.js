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

import { evaluateTaskAcceptance, formatTaskVerification } from './acceptance.js'
import { formatDispatchHeader } from './dispatch.js'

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
      ? 'This is a read-only ' + role + ' assignment: do not modify files or run shell commands. When your investigation is complete, send your evidence-backed report to lead with send_message({ agent: "lead", message: "..." }) including task id, findings, exact file paths, and open questions. Do not call team_task_update(action:"complete"); the Lead verifies and completes the official task.'
      : 'When finished: run verify_environment with mode:"current" (or "compare"), taskId:"' + taskId + '", dispatchKey:"' + dk + '" and checkIds covering criteria checks; then team_task_update(action:"complete", task_id:"' + taskId + '") and report files changed and results.',
    '',
    formatTaskVerification(entry, { ok: false, reasons: ['verify your assigned checks with verify_environment(taskId, dispatchKey)'] }),
  ]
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