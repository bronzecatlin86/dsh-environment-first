import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, truncateSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import {
  POOL_CONFIG_KEYS, REUSABLE_ROLES, normalizePoolConfig, normalizeDomainTags, isValidPoolMemberId,
  ensurePool, applyPoolMemberEvent, rebuildMemberPool, isValidPoolReservationEvent,
  applyPoolReservationEvent, applyPoolDeclineEvent, isValidPoolInviteEvent, applyPoolInviteEvent,
} from './member-pool.js'

export const LEDGER_DIR = '.dsh/team-ledger'
export const LEDGER_SCHEMA = 2

function sha256(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

export function sanitizeStringList(value) {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter(item => typeof item === 'string' && item.length > 0))]
}

export function normalizeCriterion(raw, fallbackCheckIds = []) {
  if (raw === undefined || raw === null || typeof raw !== 'object') return undefined
  const id = typeof raw.id === 'string' ? raw.id.trim() : ''
  const description = typeof raw.description === 'string' ? raw.description.trim() : ''
  if (id === '' || description === '') return undefined
  const checkIds = Array.isArray(raw.checkIds) ? sanitizeStringList(raw.checkIds.map(v => v.trim())) : [...new Set(fallbackCheckIds)]
  return { id, description: description.slice(0, 1000), checkIds }
}

export function createEmptyLedger(rootSessionId) {
  return {
    schema: LEDGER_SCHEMA, rootSessionId, seq: 0, maintainerId: undefined, tasks: {}, checkPool: {}, appliedEventIds: {}, members: {}, dispatches: {},
    pool: { config: normalizePoolConfig(), members: {}, reservations: {}, declines: {}, invites: {} },
    counters: { leadInterventions: { reopen: 0, edit: 0, cancel: 0, retry: 0, reconcile: 0, reassign: 0 } },
  }
}

function bumpIntervention(state, kind) {
  state.counters ??= {}
  state.counters.leadInterventions ??= { reopen: 0, edit: 0, cancel: 0, retry: 0, reconcile: 0, reassign: 0 }
  const key = ['reopen', 'edit', 'cancel', 'retry', 'reconcile', 'reassign'].includes(kind) ? kind : 'reconcile'
  state.counters.leadInterventions[key] = (state.counters.leadInterventions[key] ?? 0) + 1
}

function interventionKindForEpochReason(reason) {
  switch (reason) {
    case 'official-reopen': return 'reopen'
    case 'official-target-change': return 'edit'
    case 'official-owner-change': return 'reassign'
    case 'lead-retry':
    case 'orchestrate-retry':
    case 'retry': return 'retry'
    default: return 'reconcile'
  }
}

function scopesKey(scopes) {
  return JSON.stringify([...(scopes ?? [])].map(String).sort())
}

function putCredentialSlot(state, c, seq) {
  if (c.startedDefinitionFingerprint !== undefined && c.startedDefinitionFingerprint !== c.definitionFingerprint) return false
  const key = c.checkId + '@' + String(c.definitionFingerprint) + '#' + String(c.workspaceHash)
  const prev = state.checkPool[key]
  // Out-of-order protection: a result from an earlier-started run never overwrites a newer-started run.
  const startSeq = Number.isSafeInteger(c.capturedSeq) ? c.capturedSeq : seq
  if (prev !== undefined && Number.isSafeInteger(prev.startedSeq) && startSeq < prev.startedSeq) return false
  state.checkPool[key] = {
    checkId: c.checkId, definitionFingerprint: c.definitionFingerprint, workspaceHash: c.workspaceHash,
    outcomeKind: c.outcomeKind, status: c.status, evidenceRef: c.evidenceRef,
    capturedSeq: startSeq, startedSeq: startSeq, recordedAt: seq, seq,
  }
  return true
}

/** Validate an event without mutating state so rejected events never consume seq/event ids. */
function isValidLedgerEvent(state, event) {
  switch (event.type) {
    case 'plan': {
      if (typeof event.taskId !== 'string' || event.taskId === '' || !Array.isArray(event.criteria) || event.criteria.length === 0) return false
      const fallback = event.checkIds ?? []
      return event.criteria.map(c => normalizeCriterion(c, fallback)).filter(Boolean).length > 0
    }
    case 'epoch':
    case 'board_seen':
    case 'last_summary_meta':
    case 'last_summary':
    case 'task_verify_outcome':
    case 'manual':
      return state.tasks[event.taskId] !== undefined
    case 'member_role':
      if (typeof event.sessionId !== 'string' || event.sessionId === '') return false
      // Rollback restores the exact pre-claim member snapshot (or removes a newly created record).
      if ('restoreRecord' in event) {
        if (event.restoreRecord === null) return true
        return typeof event.restoreRecord === 'object'
          && typeof event.restoreRecord.role === 'string'
          && (event.restoreRecord.sessionId === undefined || event.restoreRecord.sessionId === event.sessionId)
      }
      return typeof event.role === 'string'
    case 'dispatch_lease':
      return typeof event.taskId === 'string'
    case 'pool_config':
      return POOL_CONFIG_KEYS.some(key => typeof event[key] === 'boolean')
    case 'pool_member':
      // The persistent logical roster only contains reusable roles; critic sessions stay ephemeral.
      return isValidPoolMemberId(event.memberId) && REUSABLE_ROLES.includes(event.role)
    case 'pool_reservation':
      return isValidPoolReservationEvent(state, event)
    case 'pool_decline':
      return typeof event.taskId === 'string' && event.taskId !== '' && typeof event.sessionId === 'string' && event.sessionId !== ''
    case 'pool_invite':
      return isValidPoolInviteEvent(state, event)
    case 'cred':
      return event.credential !== null && typeof event.credential === 'object' && typeof event.credential.checkId === 'string'
    case 'recurrence':
    case 'recurrence_proposed':
    case 'route_pool':
    case 'route_cursor':
    case 'route_health':
    case 'meta':
      return true
    default:
      return false
  }
}

function normalizeTaskText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function taskTextFingerprint(value) {
  return sha256(normalizeTaskText(value))
}

function snapshotMatches(prevFingerprint, prevSnapshot, nextFingerprint, nextSnapshot) {
  if (typeof prevFingerprint === 'string' && prevFingerprint !== '' && typeof nextFingerprint === 'string') {
    return prevFingerprint === nextFingerprint
  }
  return normalizeTaskText(prevSnapshot) === normalizeTaskText(nextSnapshot)
}

/**
 * True when a target field has a captured baseline. New records carry an explicit marker so an
 * officially captured empty string is distinguishable from "never captured"; legacy records can
 * only prove capture through a non-empty snapshot (the old default fabricated sha256('')).
 */
function targetFieldCaptured(entry, field) {
  if (entry !== undefined && entry !== null && typeof entry[field + 'Captured'] === 'boolean') return entry[field + 'Captured']
  return normalizeTaskText(entry?.[field + 'Snapshot']) !== ''
}

function hasRedeemableCredentials(entry) {
  return Object.keys(entry?.credentials ?? {}).length > 0 || Object.keys(entry?.manualCredentials ?? {}).length > 0
}

function targetFieldChanged(entry, field, nextValue) {
  const fingerprint = entry[field + 'Fingerprint']
  if (typeof fingerprint === 'string' && fingerprint !== '') return fingerprint !== taskTextFingerprint(nextValue)
  return normalizeTaskText(entry[field + 'Snapshot']) !== normalizeTaskText(nextValue)
}

/** Official task target (subject/description) changed since enrollment. */
export function taskTargetChanged(entry, task) {
  if (entry === undefined || task === undefined || task === null) return false
  let unverifiable = false
  if (typeof task.subject === 'string') {
    if (!targetFieldCaptured(entry, 'subject')) unverifiable = true
    else if (targetFieldChanged(entry, 'subject', task.subject)) return true
  }
  if (typeof task.description === 'string') {
    if (!targetFieldCaptured(entry, 'description')) unverifiable = true
    else if (targetFieldChanged(entry, 'description', task.description)) return true
  }
  // Legacy/partial records cannot prove the current target matches the stored one. While a credential
  // could still be redeemed, callers must treat the target as changed (bump epoch before board_seen
  // overwrites the snapshot). With no credential the next board_seen can capture a fresh baseline.
  return unverifiable && hasRedeemableCredentials(entry)
}

export function applyLedgerEvent(state, event, now = Date.now(), eventId) {
  if (event === null || typeof event !== 'object' || typeof event.type !== 'string') return false
  if (eventId !== undefined && eventId !== null) {
    state.appliedEventIds ??= {}
    if (state.appliedEventIds[eventId]) return false
  }
  if (!isValidLedgerEvent(state, event)) return false
  if (eventId !== undefined && eventId !== null) state.appliedEventIds[eventId] = true
  state.seq += 1
  switch (event.type) {
    case 'plan': {
      const { taskId, mode, criteria, checkIds = [], writeScopes = [], subjectSnapshot, descriptionSnapshot, taskStatus, ownerId, taskRevision, role } = event
      if (typeof taskId !== 'string' || taskId === '' || !Array.isArray(criteria) || criteria.length === 0) return false
      const cleanMode = mode === 'manual' ? 'manual' : 'machine'
      const normalized = criteria.map(c => normalizeCriterion(c, checkIds)).filter(Boolean)
      if (normalized.length === 0) return false
      const prev = state.tasks[taskId]
      const prevSubjectCaptured = prev !== undefined && targetFieldCaptured(prev, 'subject')
      const prevDescriptionCaptured = prev !== undefined && targetFieldCaptured(prev, 'description')
      const subjectProvided = typeof subjectSnapshot === 'string'
      const descriptionProvided = typeof descriptionSnapshot === 'string'
      const subjectCaptured = subjectProvided || prevSubjectCaptured
      const descriptionCaptured = descriptionProvided || prevDescriptionCaptured
      const rawSubject = subjectProvided ? subjectSnapshot : String(prev?.subjectSnapshot ?? '')
      const rawDescription = descriptionProvided ? descriptionSnapshot : (descriptionCaptured ? String(prev?.descriptionSnapshot ?? '') : undefined)
      const subject = rawSubject.slice(0, 300)
      const description = (rawDescription !== undefined ? rawDescription : '').slice(0, 4000)
      const subjectFingerprint = subjectProvided
        ? taskTextFingerprint(subjectSnapshot)
        : (prevSubjectCaptured ? (typeof prev?.subjectFingerprint === 'string' ? prev.subjectFingerprint : taskTextFingerprint(rawSubject)) : undefined)
      const descriptionFingerprint = descriptionProvided
        ? taskTextFingerprint(descriptionSnapshot)
        : (prevDescriptionCaptured ? (typeof prev?.descriptionFingerprint === 'string' ? prev.descriptionFingerprint : taskTextFingerprint(rawDescription ?? '')) : undefined)
      const sameTarget = prev !== undefined
        && prevSubjectCaptured === subjectCaptured
        && prevDescriptionCaptured === descriptionCaptured
        && (!subjectCaptured || snapshotMatches(prev.subjectFingerprint, prev.subjectSnapshot, subjectFingerprint, subject))
        && (!descriptionCaptured || snapshotMatches(prev.descriptionFingerprint, prev.descriptionSnapshot, descriptionFingerprint, description))
      const sameBasis = prev !== undefined && prev.mode === cleanMode && JSON.stringify(prev.criteria) === JSON.stringify(normalized) && scopesKey(prev.writeScopes) === scopesKey(writeScopes) && sameTarget
      const domainTags = Array.isArray(event.domainTags)
        ? normalizeDomainTags(event.domainTags)
        : normalizeDomainTags(prev?.domainTags)
      state.tasks[taskId] = {
        taskId, mode: cleanMode, role: role === 'scout' || role === 'critic' || role === 'builder' ? role : (prev?.role ?? undefined), criteria: normalized, writeScopes: sanitizeStringList(writeScopes),
        domainTags,
        workEpoch: sameBasis ? prev.workEpoch : (prev?.workEpoch ?? 0) + 1,
        epochStartedSeq: sameBasis ? prev.epochStartedSeq : state.seq,
        plannedAt: sameBasis && Number.isFinite(prev.plannedAt) ? prev.plannedAt : now,
        planSeq: sameBasis && Number.isSafeInteger(prev.planSeq) ? prev.planSeq : state.seq,
        subjectSnapshot: subject,
        descriptionSnapshot: description,
        subjectFingerprint,
        descriptionFingerprint,
        subjectCaptured,
        descriptionCaptured,
        seenStatus: taskStatus ?? prev?.seenStatus,
        seenOwnerId: ownerId !== undefined ? ownerId : (sameBasis ? prev?.seenOwnerId : undefined),
        seenHasOwner: event.seenHasOwner ?? (ownerId !== undefined ? true : prev?.seenHasOwner ?? false),
        seenRevision: taskRevision ?? prev?.seenRevision,
        manualCredentials: sameBasis ? (prev.manualCredentials ?? {}) : {},
        ...(sameBasis ? {
          lastSummary: prev?.lastSummary,
          lastSummaryAt: prev?.lastSummaryAt,
          lastSummaryEpoch: prev?.lastSummaryEpoch,
          failureStreak: prev?.failureStreak,
        } : {}),
        attempts: prev?.attempts ?? [], updatedAt: now,
      }
      return true
    }
    case 'epoch': {
      const entry = state.tasks[event.taskId]
      if (entry === undefined) return false
      bumpIntervention(state, interventionKindForEpochReason(event.reason))
      if (typeof event.note === 'string' && event.note !== '') {
        entry.attempts = [...(entry.attempts ?? []), { epoch: entry.workEpoch, note: event.note.slice(0, 2000), at: now }].slice(-2)
      }
      entry.workEpoch += 1
      entry.epochStartedSeq = state.seq
      entry.manualCredentials = {}
      entry.lastReason = String(event.reason ?? 'retry').slice(0, 200)
      entry.updatedAt = now
      return true
    }
    case 'board_seen': {
      const entry = state.tasks[event.taskId]
      if (entry === undefined) return false
      entry.seenStatus = event.status
      entry.seenOwnerId = event.ownerId
      entry.seenHasOwner = event.ownerId !== undefined
      entry.seenRevision = event.revision
      if (Array.isArray(event.writeScopes)) entry.writeScopes = sanitizeStringList(event.writeScopes)
      if (typeof event.subjectSnapshot === 'string') {
        entry.subjectSnapshot = event.subjectSnapshot.slice(0, 300)
        entry.subjectFingerprint = taskTextFingerprint(event.subjectSnapshot)
        entry.subjectCaptured = true
      }
      if (typeof event.descriptionSnapshot === 'string') {
        entry.descriptionSnapshot = event.descriptionSnapshot.slice(0, 4000)
        entry.descriptionFingerprint = taskTextFingerprint(event.descriptionSnapshot)
        entry.descriptionCaptured = true
      }
      entry.updatedAt = now
      if (event.status === 'completed') {
        const lease = state.dispatches[event.taskId]
        if (lease !== undefined && !['done', 'cancelled', 'superseded'].includes(lease.status)) {
          state.dispatches[event.taskId] = { ...lease, status: 'done', updatedAt: now }
        }
      }
      return true
    }
    case 'member_role': {
      if (typeof event.sessionId !== 'string' || event.sessionId === '') return false
      if ('restoreRecord' in event) {
        if (event.restoreRecord === null) delete state.members[event.sessionId]
        else state.members[event.sessionId] = structuredClone(event.restoreRecord)
        return true
      }
      if (typeof event.role !== 'string') return false
      const memberId = typeof event.memberId === 'string' && event.memberId !== ''
        ? event.memberId
        : state.members[event.sessionId]?.memberId
      state.members[event.sessionId] = {
        sessionId: event.sessionId, role: event.role, taskId: event.taskId, rolePreset: event.rolePreset,
        ...(memberId !== undefined ? { memberId } : {}),
        // Claim/invitation sessions never hold a formal execution lease, so they never get write rights.
        ...(event.claimOnly === true ? { claimOnly: true } : {}),
        // Once a session carried a same-session reuse dispatch it stays turn-bound for writes even
        // after its lease is overwritten/cancelled by retry, reassign, or reuseSession being turned off.
        ...(event.reusedSession === true || state.members[event.sessionId]?.reusedSession === true ? { reusedSession: true } : {}),
        cancelled: event.cancelled === true, updatedAt: now,
      }
      return true
    }
    case 'dispatch_lease': {
      if (typeof event.taskId !== 'string') return false
      const prev = state.dispatches[event.taskId] ?? {}
      const nextLease = { ...prev }
      for (const k of Object.keys(event)) if (k !== 'type' && event[k] !== undefined) nextLease[k] = event[k]
      nextLease.taskId = event.taskId
      if (!Number.isSafeInteger(nextLease.intentSeq) && nextLease.startedAt !== undefined) nextLease.intentSeq = state.seq
      if (event.status === 'cancelled' && prev.status !== 'cancelled') bumpIntervention(state, 'cancel')
      if ((event.status === 'reconciliation_required' || event.status === 'delivery_unknown') && prev.status !== event.status) bumpIntervention(state, 'reconcile')
      nextLease.updatedAt = now
      state.dispatches[event.taskId] = nextLease
      return true
    }
    case 'pool_config': {
      const pool = ensurePool(state)
      for (const key of POOL_CONFIG_KEYS) if (typeof event[key] === 'boolean') pool.config[key] = event[key]
      return true
    }
    case 'pool_member': {
      return applyPoolMemberEvent(state, event, now)
    }
    case 'pool_reservation': {
      return applyPoolReservationEvent(state, event, now)
    }
    case 'pool_decline': {
      return applyPoolDeclineEvent(state, event, now)
    }
    case 'pool_invite': {
      return applyPoolInviteEvent(state, event, now)
    }
    case 'last_summary_meta': {
      const entry = state.tasks[event.taskId]
      if (entry === undefined) return false
      if (Number.isSafeInteger(event.summaryEpoch)) entry.lastSummaryEpoch = event.summaryEpoch
      return true
    }
    case 'last_summary': {
      const entry = state.tasks[event.taskId]
      if (entry === undefined) return false
      entry.lastSummary = String(event.text ?? '').slice(0, 3000)
      entry.lastSummaryAt = now
      return true
    }
    case 'recurrence': {
      state.recurrences ??= {}
      const prev = state.recurrences[event.key] ?? { checkId: event.checkId, diagnosticId: event.diagnosticId, message: event.message, taskHits: {} }
      prev.checkId = event.checkId; prev.diagnosticId = event.diagnosticId
      if (event.message) prev.message = event.message
      for (const tid of (event.taskIds ?? [])) prev.taskHits[tid] = (prev.taskHits[tid] ?? 0) + 1
      state.recurrences[event.key] = prev
      return true
    }
    case 'recurrence_proposed': {
      state.recurrences ??= {}
      if (state.recurrences[event.key]) state.recurrences[event.key].proposedAt = now
      return true
    }
    case 'route_pool': {
      state.routePool = Array.isArray(event.pool) ? event.pool : []
      return true
    }
    case 'route_cursor': {
      if (Number.isSafeInteger(event.cursor)) state.routeCursor = event.cursor
      return true
    }
    case 'route_health': {
      state.routes ??= {}
      const prev = state.routes[event.key] ?? {}
      if (event.reset) {
        state.routes[event.key] = { failures: 0, cooldownUntil: 0, lastSuccessAt: event.at ?? now }
      } else if (event.overload) {
        const base = event.baseCooldownMs ?? 30_000
        const failures = (prev.failures ?? 0) + 1
        const cooldownUntil = now + Math.min(base * Math.pow(2, Math.min(failures - 1, 3)), base * 8)
        state.routes[event.key] = { ...prev, failures, cooldownUntil, halfOpenActive: false, lastOverloadAt: now }
      } else if (event.timeoutOnly) {
        state.routes[event.key] = { ...prev, lastTimeoutAt: now }
      } else if (event.halfOpenStart) {
        state.routes[event.key] = { ...prev, halfOpenActive: true }
      } else if (event.halfOpenEnd) {
        state.routes[event.key] = { ...prev, halfOpenActive: false }
      }
      return true
    }
    case 'meta': {
      if (typeof event.maintainerId === 'string' && event.maintainerId !== '') state.maintainerId = event.maintainerId
      return true
    }
    case 'task_verify_outcome': {
      const entry = state.tasks[event.taskId]
      if (entry === undefined) return false
      const sig = typeof event.signature === 'string' && event.signature !== '' ? event.signature : null
      if (event.ok === true || sig === null) {
        entry.failureStreak = { signature: null, count: 0, premiseChallenge: false, updatedAt: now }
      } else {
        const prev = entry.failureStreak
        const count = prev?.signature === sig ? (prev.count ?? 0) + 1 : 1
        entry.failureStreak = { signature: sig, count, lastEpoch: event.epoch, lastWorkspaceHash: event.workspaceHash, premiseChallenge: count >= 2, updatedAt: now }
      }
      return true
    }
    case 'cred': {
      if (event.credential === null || typeof event.credential !== 'object' || typeof event.credential.checkId !== 'string') return false
      const cred = event.credential
      // Verify explicit task refs BEFORE mutating shared pool so stale task epochs reject cleanly.
      const refs = Array.isArray(cred.taskRefs) ? cred.taskRefs : []
      if (cred.forbidSharedPool === true || putCredentialSlot(state, cred, state.seq)) {
        for (const ref of refs) {
          const entry = state.tasks[ref.taskId]
          if (entry === undefined || ref.workEpoch !== entry.workEpoch) continue
          if (cred.outcomeKind === 'none' || (cred.definitionFingerprint !== undefined && entry.criteria.some(c => c.checkIds.includes(cred.checkId)))) {
            entry.credentials ??= {}
            if (cred.outcomeKind === 'none') {
              // New failure revokes explicit pass for this check at current epoch.
              delete entry.credentials[cred.checkId]
            } else {
              entry.credentials[cred.checkId] = {
                checkId: cred.checkId,
                workEpoch: ref.workEpoch,
                definitionFingerprint: cred.definitionFingerprint,
                workspaceHash: cred.workspaceHash,
                outcomeKind: cred.outcomeKind,
                evidenceRef: cred.evidenceRef,
                dispatchKey: ref.dispatchKey ?? cred.dispatchKey,
                recordedAt: now,
                seq: state.seq,
              }
            }
          }
        }
      }
      return true
    }
    case 'manual': {
      const entry = state.tasks[event.taskId]
      if (entry === undefined) return false
      entry.manualCredentials ??= {}
      entry.manualCredentials[event.credential.criterionId] = { ...event.credential, epoch: entry.workEpoch, seq: state.seq }
      entry.updatedAt = now
      return true
    }
    default:
      return false
  }
}

export function advanceWorkEpoch(state, taskId, reason = 'retry', note = '', now = Date.now()) {
  applyLedgerEvent(state, { type: 'epoch', taskId, reason, note }, now)
  return state.tasks[taskId]
}

export function reconcileWithBoard(state, tasks, now = Date.now()) {
  const changed = []
  const byId = new Map((tasks ?? []).map(task => [task.id, task]))
  for (const [taskId, entry] of Object.entries(state.tasks)) {
    const board = byId.get(taskId)
    if (board === undefined) {
      if (entry.seenStatus !== undefined || entry.seenHasOwner) {
        applyLedgerEvent(state, { type: 'epoch', taskId, reason: 'task-missing-on-board' }, now)
        entry.seenStatus = undefined
        entry.seenOwnerId = undefined
        entry.seenHasOwner = false
        changed.push(taskId)
      }
      continue
    }
    const reopened = entry.seenStatus === 'completed' && board.status !== 'completed'
    const ownerTransition = (entry.seenHasOwner === true) !== (board.ownerId !== undefined) || (entry.seenHasOwner && entry.seenOwnerId !== board.ownerId)
    const targetChanged = taskTargetChanged(entry, board)
    if (reopened || ownerTransition || targetChanged) {
      const reason = reopened ? 'official-reopen' : (ownerTransition ? 'official-owner-change' : 'official-target-change')
      applyLedgerEvent(state, { type: 'epoch', taskId, reason }, now)
      changed.push(taskId)
    }
    const scopes = Array.isArray(board.writeScopes) ? board.writeScopes : entry.writeScopes
    applyLedgerEvent(state, { type: 'board_seen', taskId, status: board.status, ownerId: board.ownerId, revision: board.revision, writeScopes: scopes, subjectSnapshot: board.subject, descriptionSnapshot: board.description }, now)
  }
  return changed
}

export function observeOfficialTaskEvent(state, task, now = Date.now()) {
  if (task === undefined || task.id === undefined || state.tasks[task.id] === undefined) return false
  const entry = state.tasks[task.id]
  const reopened = entry.seenStatus === 'completed' && task.status !== 'completed'
  const ownerTransition = isExternalOwnerChange(state, entry, task.ownerId, task.id)
  const targetChanged = taskTargetChanged(entry, task)
  if (reopened || ownerTransition || targetChanged) {
    const reason = reopened ? 'official-reopen' : (ownerTransition ? 'official-owner-change' : 'official-target-change')
    applyLedgerEvent(state, { type: 'epoch', taskId: task.id, reason }, now)
  }
  const scopes = Array.isArray(task.writeScopes) ? task.writeScopes : entry.writeScopes
  applyLedgerEvent(state, { type: 'board_seen', taskId: task.id, status: task.status, ownerId: task.ownerId, revision: task.revision, writeScopes: scopes, subjectSnapshot: task.subject, descriptionSnapshot: task.description }, now)
  return reopened || ownerTransition || targetChanged
}

export function applyPlan(state, input, now = Date.now()) {
  const id = String(input?.taskId ?? '').trim()
  if (id === '') throw new Error('taskId is required')
  const cleanMode = input.mode === 'manual' ? 'manual' : 'machine'
  const fallback = sanitizeStringList(input.checkIds)
  const rawList = Array.isArray(input.criteria) && input.criteria.length > 0 ? input.criteria : (cleanMode === 'manual' ? [{ id: 'manual', description: 'Lead manual verification' }] : [])
  const normalized = rawList.map(item => normalizeCriterion(item, fallback)).filter(Boolean)
  if (normalized.length === 0) throw new Error('at least one valid criterion (id and description) is required')
  if (cleanMode === 'machine' && normalized.some(c => c.checkIds.length === 0)) throw new Error('machine-verified criteria need checkIds')
  applyLedgerEvent(state, { type: 'plan', taskId: id, mode: cleanMode, criteria: normalized, checkIds: fallback, writeScopes: sanitizeStringList(input.writeScopes), domainTags: input.domainTags, subjectSnapshot: input.subjectSnapshot, descriptionSnapshot: input.descriptionSnapshot, taskStatus: input.taskStatus, ownerId: input.ownerId, taskRevision: input.taskRevision, role: input.role, seenHasOwner: input.ownerId !== undefined }, now)
  return state.tasks[id]
}

function stemFor(rootSessionId) {
  return sha256(rootSessionId).slice(0, 20)
}

export function ledgerFilePath(root, rootSessionId) {
  return join(root, LEDGER_DIR, stemFor(rootSessionId) + '.jsonl')
}

export function legacyLedgerFilePath(root, rootSessionId) {
  return join(root, LEDGER_DIR, stemFor(rootSessionId) + '.json')
}

/**
 * Parse JSONL tolerant ONLY of a single truncated tail record from a crash mid-append.
 * Middle corruption marks failure (fail-closed). Returns { events, truncatedTail }. 
 */
function parseJsonlLines(text) {
  const rawLines = text.split('\n')
  const events = []
  let lastGoodEnd = 0
  let truncatedTail = false
  for (let i = 0; i < rawLines.length; i++) {
    const rawLine = rawLines[i]
    const line = rawLine.trim()
    if (line !== '') {
      try {
        const ev = JSON.parse(line)
        if (ev === null || typeof ev !== 'object' || typeof ev.type !== 'string') throw new Error('missing event type')
        events.push({ event: ev, eventId: typeof ev.eventId === 'string' ? ev.eventId : undefined })
        lastGoodEnd += rawLine.length + 1
      } catch (error) {
        const laterNonEmpty = rawLines.slice(i + 1).some(l => l.trim() !== '')
        // Recoverable ONLY if we already committed valid events AND nothing valid follows this incomplete trailing fragment.
        if (!laterNonEmpty && events.length > 0) {
          truncatedTail = true
          break
        }
        throw new Error('interior ledger line ' + (i + 1) + ' is corrupt: ' + (error instanceof Error ? error.message : String(error)))
      }
    } else {
      lastGoodEnd += rawLine.length + 1
    }
  }
  return { events, truncatedTail, lastGoodEnd }
}

const SHARED_STORE_KEY = Symbol.for('@local/dsh-environment-first/ledger-store/v3')

export function sharedLedgerStore(logger) {
  if (globalThis[SHARED_STORE_KEY] === undefined) globalThis[SHARED_STORE_KEY] = createLedgerStore({ persist: true, logger })
  return globalThis[SHARED_STORE_KEY]
}

export function createLedgerStore({ persist = true, logger } = {}) {
  const records = new Map()
  const keyOf = rootSessionId => String(rootSessionId)

  function ensure(rootSessionId, rootPath) {
    const id = keyOf(rootSessionId)
    let rec = records.get(id)
    if (rec !== undefined && rootPath && rec.rootPath !== undefined && rec.rootPath !== rootPath) {
      records.delete(id)
      rec = undefined
    }
    if (rec === undefined) {
      rec = { state: createEmptyLedger(id), healthy: true, existsOnDisk: false, lastError: undefined, rootPath, recoveredTail: false, migratedLegacy: false, loadedFromDisk: false }
      records.set(id, rec)
    } else if (rootPath && !rec.rootPath) {
      rec.rootPath = rootPath
    }
    if (persist && rec.rootPath !== undefined && !rec.loadedFromDisk) {
      loadRecFromDisk(rec)
    }
    return rec
  }

  function loadRecFromDisk(rec) {
    const rootPath = rec.rootPath
    const id = rec.state.rootSessionId
    rec.loadedFromDisk = true
    const file = ledgerFilePath(rootPath, id)
    const legacyFile = legacyLedgerFilePath(rootPath, id)
    if (existsSync(file)) {
      rec.existsOnDisk = true
      try {
        const parsed = parseJsonlLines(readFileSync(file, 'utf8'))
        rec.state = createEmptyLedger(id)
        rec.recoveredTail = parsed.truncatedTail
        for (const { event, eventId } of parsed.events) {
          if (applyLedgerEvent(rec.state, event, event.at ?? 0, eventId) !== true) {
            throw new Error('ledger contains an invalid or unknown event (type: ' + String(event?.type) + ')')
          }
        }
        // The roster is a rebuildable index: on every cold load derive it from session memberships,
        // dispatches and task tags (also heals older ledgers that predate pool events).
        rebuildMemberPool(rec.state)
        if (parsed.truncatedTail) {
          try {
            const raw = readFileSync(file, 'utf8')
            writeFileSync(file + '.partial-tail.bak', raw.slice(parsed.lastGoodEnd), { mode: 0o600 })
            truncateSync(file, Buffer.byteLength(raw.slice(0, parsed.lastGoodEnd), 'utf8'))
          } catch (truncErr) {
            logger?.warn?.('environment-first ledger: failed to truncate partial tail: ' + String(truncErr))
          }
        }
      } catch (error) {
        rec.healthy = false
        rec.lastError = 'persisted ledger is corrupt or unreadable: ' + (error instanceof Error ? error.message : String(error))
        logger?.warn?.('environment-first ledger: ' + rec.lastError)
      }
    } else if (existsSync(legacyFile)) {
      try {
        const old = JSON.parse(readFileSync(legacyFile, 'utf8'))
        if (old?.schema !== 1 || old.rootSessionId !== id || old.tasks === null || typeof old.tasks !== 'object') {
          throw new Error('legacy ledger format not recognized for this session')
        }
        const migrationEvents = []
        for (const [taskId, item] of Object.entries(old.tasks)) {
          if (item?.criteria?.length) migrationEvents.push({ type: 'plan', taskId, mode: item.mode === 'manual' ? 'manual' : 'machine', criteria: item.criteria, writeScopes: item.writeScopes ?? [], subjectSnapshot: item.subjectSnapshot, taskStatus: item.seenStatus, ownerId: item.seenOwnerId, taskRevision: item.seenRevision, seenHasOwner: item.seenOwnerId !== undefined })
        }
        if (typeof old.maintainerId === 'string') migrationEvents.push({ type: 'meta', maintainerId: old.maintainerId })
        const prevLoaded = rec.loadedFromDisk
        rec.loadedFromDisk = true
        const res = commitBatch(id, rootPath, migrationEvents)
        if (res.ok) {
          rec.migratedLegacy = true
          try { renameSync(legacyFile, legacyFile + '.migrated.bak') } catch {}
        }
      } catch (error) {
        rec.healthy = false
        rec.existsOnDisk = true
        rec.lastError = 'legacy .json ledger migration failed (fail-closed): ' + (error instanceof Error ? error.message : String(error))
        logger?.warn?.('environment-first ledger: ' + rec.lastError)
      }
    }
  }

  function peek(rootSessionId) { return records.get(keyOf(rootSessionId)) }

  function commitBatch(rootSessionId, rootPath, events) {
    const rec = ensure(rootSessionId, rootPath)
    if (!rec.healthy) return { ok: false, rec, reason: rec.lastError }
    if (!Array.isArray(events) || events.length === 0) return { ok: true, rec }
    const now = Date.now()
    const next = structuredClone(rec.state)
    const serialized = []
    for (const event of events) {
      const eventId = event.eventId ?? sha256(next.rootSessionId + ':' + (next.seq + 1) + ':' + JSON.stringify(event) + ':' + now + ':' + Math.random()).slice(0, 24)
      if (applyLedgerEvent(next, event, now, eventId) !== true) {
        return { ok: false, rec, reason: 'invalid ledger event rejected: ' + String(event?.type ?? 'unknown') + '; batch not written' }
      }
      serialized.push(JSON.stringify({ ...event, eventId, at: now }))
    }
    if (persist && rec.rootPath !== undefined) {
      try {
        mkdirSync(dirname(ledgerFilePath(rec.rootPath, next.rootSessionId)), { recursive: true, mode: 0o700 })
        appendFileSync(ledgerFilePath(rec.rootPath, next.rootSessionId), serialized.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })
        rec.existsOnDisk = true
      } catch (error) {
        rec.lastError = 'failed to persist ledger append: ' + (error instanceof Error ? error.message : String(error))
        logger?.warn?.('environment-first ledger: ' + rec.lastError)
        return { ok: false, rec, reason: rec.lastError }
      }
    }
    rec.state = next
    return { ok: true, rec }
  }

  function commit(rootSessionId, rootPath, event) {
    return commitBatch(rootSessionId, rootPath, [event])
  }

  function save(rootSessionId) {
    const rec = records.get(keyOf(rootSessionId))
    return rec !== undefined && rec.healthy
  }

  return { ensure, peek, commit, commitBatch, save, records }
}
/** Unified effective writeScopes: official live board scopes win whenever the task exists on the board. */
export function effectiveScopes(boardTask, ledgerEntry) {
  if (boardTask && Array.isArray(boardTask.writeScopes)) return boardTask.writeScopes
  if (ledgerEntry && Array.isArray(ledgerEntry.writeScopes)) return ledgerEntry.writeScopes
  return []
}
/** True when ownerId belongs to an active orchestrator lease (not an external release/reassign). */
export function isActiveLeaseOwner(state, taskId, ownerId) {
  if (ownerId === undefined || ownerId === null) return false
  const d = state.dispatches?.[taskId]
  if (!d) return false
  if (['cancelled', 'superseded', 'done'].includes(d.status)) return false
  return d.sessionId === ownerId
}
/** True only when an official board owner change represents an EXTERNAL ownership change (release/reassign away from a live task member). */
export function isExternalOwnerChange(state, entry, newOwnerId, taskId) {
  if (newOwnerId !== undefined) {
    if (isActiveLeaseOwner(state, taskId, newOwnerId)) return false
    const m = state.members?.[newOwnerId]
    if (m && m.taskId === taskId && m.cancelled !== true) return false
  }
  return (entry.seenHasOwner === true) !== (newOwnerId !== undefined) || (entry.seenHasOwner === true && entry.seenOwnerId !== newOwnerId)
}
