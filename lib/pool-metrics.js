/**
 * Scheduling baseline metrics for M1a. Read-only projection over the ledger and the official board:
 * reuse rate is deliberately NOT a KPI here; waits, session starts, Lead interventions and acceptance
 * backlog are the baseline (see the archived v3 plan).
 */
import { ensurePool, memberIsBusy } from './member-pool.js'

function positiveNumber(value) {
  const n = typeof value === 'number' ? value : (typeof value === 'string' && value.trim() !== '' ? Number(value) : NaN)
  return Number.isFinite(n) && n >= 0 ? n : undefined
}

function boardTime(task, keys) {
  for (const key of keys) {
    const n = positiveNumber(task?.[key])
    if (n !== undefined) return n
    const raw = task?.[key]
    if (typeof raw === 'string') {
      const parsed = Date.parse(raw)
      if (Number.isFinite(parsed)) return parsed
    }
  }
  return undefined
}

export function collectPoolMetrics(state, { boardTasks = [], now = Date.now() } = {}) {
  const tasks = state.tasks ?? {}
  const dispatches = state.dispatches ?? {}
  const boardById = new Map((boardTasks ?? []).map(t => [t.id, t]))

  const waitSamples = []
  for (const [taskId, entry] of Object.entries(tasks)) {
    const dispatch = dispatches[taskId]
    const dispatchedAt = positiveNumber(dispatch?.startedAt)
    if (dispatchedAt === undefined) continue
    const board = boardById.get(taskId)
    const createdAt = boardTime(board, ['createdAt', 'created_at', 'created'])
    const plannedAt = positiveNumber(entry.plannedAt)
    const start = createdAt !== undefined ? Math.min(createdAt, plannedAt ?? createdAt) : plannedAt
    const waitMs = start !== undefined ? Math.max(0, dispatchedAt - start) : null
    const seqWait = Number.isSafeInteger(entry.planSeq) && Number.isSafeInteger(dispatch?.intentSeq)
      ? Math.max(0, dispatch.intentSeq - entry.planSeq)
      : null
    waitSamples.push({ taskId, waitMs, seqWait })
  }
  const measured = waitSamples.filter(s => s.waitMs !== null)
  const totalWaitMs = measured.reduce((sum, s) => sum + s.waitMs, 0)
  const taskWait = {
    count: waitSamples.length,
    measured: measured.length,
    totalMs: totalWaitMs,
    averageMs: measured.length > 0 ? Math.round(totalWaitMs / measured.length) : null,
    maxMs: measured.length > 0 ? Math.max(...measured.map(s => s.waitMs)) : null,
    samples: waitSamples,
  }

  const sessionIds = new Set()
  for (const sessionId of Object.keys(state.members ?? {})) if (sessionId !== '') sessionIds.add(sessionId)
  for (const d of Object.values(dispatches)) if (typeof d?.sessionId === 'string' && d.sessionId !== '') sessionIds.add(d.sessionId)

  const interventionCounts = state.counters?.leadInterventions ?? {}
  const leadInterventions = {
    total: Object.values(interventionCounts).reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0),
    reopen: interventionCounts.reopen ?? 0,
    edit: interventionCounts.edit ?? 0,
    cancel: interventionCounts.cancel ?? 0,
    retry: interventionCounts.retry ?? 0,
    reassign: interventionCounts.reassign ?? 0,
    reconcile: interventionCounts.reconcile ?? 0,
  }

  const backlogTasks = []
  for (const [taskId, entry] of Object.entries(tasks)) {
    const board = boardById.get(taskId)
    if (board && (board.status === 'completed' || board.status === 'deleted')) continue
    const reported = typeof entry.lastSummary === 'string' && entry.lastSummary.trim() !== ''
      && entry.lastSummaryEpoch === entry.workEpoch
    if (!reported) continue
    const reportedAt = positiveNumber(entry.lastSummaryAt)
    backlogTasks.push({ taskId, durationMs: reportedAt !== undefined ? Math.max(0, now - reportedAt) : null })
  }
  const backlogMeasured = backlogTasks.filter(t => t.durationMs !== null)
  const acceptanceBacklog = {
    count: backlogTasks.length,
    totalDurationMs: backlogMeasured.reduce((sum, t) => sum + t.durationMs, 0),
    maxDurationMs: backlogMeasured.length > 0 ? Math.max(...backlogMeasured.map(t => t.durationMs)) : null,
    tasks: backlogTasks,
  }

  const pool = ensurePool(state)
  const members = Object.values(pool.members)
  const memberCounts = {
    total: members.filter(m => m && m.retired !== true).length,
    retired: members.filter(m => m?.retired === true).length,
    busy: members.filter(m => m && m.retired !== true && memberIsBusy(state, m.id, boardById)).length,
  }
  memberCounts.idle = memberCounts.total - memberCounts.busy

  return { taskWait, sessionStarts: sessionIds.size, leadInterventions, acceptanceBacklog, members: memberCounts }
}

export function formatPoolMetrics(metrics) {
  const wait = metrics.taskWait
  const avg = wait.averageMs === null ? 'n/a' : wait.averageMs + 'ms'
  const interventions = ['reopen', 'edit', 'cancel', 'retry', 'reassign', 'reconcile']
    .filter(k => (metrics.leadInterventions[k] ?? 0) > 0)
    .map(k => k + '=' + metrics.leadInterventions[k]).join(', ') || 'none'
  const backlog = metrics.acceptanceBacklog
  const backlogMax = backlog.maxDurationMs === null ? 'n/a' : backlog.maxDurationMs + 'ms'
  return 'taskWait(avg=' + avg + ', max=' + (wait.maxMs === null ? 'n/a' : wait.maxMs + 'ms') + ', measured=' + wait.measured + '/' + wait.count + ')'
    + ' sessionStarts=' + metrics.sessionStarts
    + ' leadInterventions=' + metrics.leadInterventions.total + ' [' + interventions + ']'
    + ' acceptanceBacklog=' + backlog.count + ' (max ' + backlogMax + ')'
    + ' members=' + metrics.members.total + ' (idle ' + metrics.members.idle + ', busy ' + metrics.members.busy + ')'
}
