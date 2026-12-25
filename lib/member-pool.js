/**
 * M1a logical member pool: the official Team board remains the only task-status source.
 * This module is a pure projection/index over ledger state (no I/O, no task board writes),
 * so the roster can always be rebuilt from `state.members` + `state.dispatches` + `state.tasks`.
 */

export const POOL_CONFIG_KEYS = ['reuseSession', 'pullClaim', 'peerCoord', 'autoScale']
export const DEFAULT_POOL_CONFIG = Object.freeze({ reuseSession: false, pullClaim: false, peerCoord: false, autoScale: false })
export const POOL_SOFT_LIMIT = 6
export const MEMBER_ROLES = ['builder', 'scout', 'critic']
/** Critic identity is never reused: every review gets a brand-new logical member and session. */
export const REUSABLE_ROLES = ['builder', 'scout']
/** statuses that end a dispatch lease; every other lease status means the member is still busy. */
export const TERMINAL_DISPATCH_STATUSES = ['done', 'cancelled', 'superseded']
/** M2a claim reservation state machine; unreconciled states hold the task out of dispatch/claim. */
export const RESERVATION_STATUSES = ['reserving', 'committed', 'rolled_back', 'reconciling', 'frozen', 'awaiting-replan']
export const UNRECONCILED_RESERVATION_STATUSES = ['reserving', 'reconciling', 'frozen', 'awaiting-replan']
export const RESERVATION_TRANSITIONS = Object.freeze({
  reserving: ['reserving', 'committed', 'rolled_back', 'reconciling', 'frozen', 'awaiting-replan'],
  reconciling: ['reconciling', 'committed', 'rolled_back', 'frozen', 'awaiting-replan'],
  frozen: ['frozen', 'committed', 'rolled_back', 'reconciling', 'awaiting-replan'],
  'awaiting-replan': ['awaiting-replan', 'committed', 'rolled_back', 'frozen', 'reconciling'],
  committed: ['committed', 'reconciling', 'frozen'],
  rolled_back: ['rolled_back'],
})
/** M2b candidate invitation window and per-task fan-out cap (advisory only, never a lease). */
export const INVITE_WINDOW_MS = 60_000
export const MAX_INVITES_PER_TASK = 2
export const MAX_DOMAIN_TAGS = 3
export const MAX_DOMAIN_TAG_LENGTH = 24
/** M3b context rotation thresholds (only idle logical members are ever rotated). */
export const ROTATION_CONTEXT_RATIO_THRESHOLD = 0.7
export const ROTATION_COMPLETED_TASK_LIMIT = 8

export function normalizePoolConfig(raw) {
  const out = { ...DEFAULT_POOL_CONFIG }
  if (raw !== null && typeof raw === 'object') {
    for (const key of POOL_CONFIG_KEYS) if (typeof raw[key] === 'boolean') out[key] = raw[key]
  }
  return out
}

export function normalizeDomainTags(value) {
  if (!Array.isArray(value)) return []
  const tags = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const tag = item.trim().slice(0, MAX_DOMAIN_TAG_LENGTH)
    if (tag === '' || tags.includes(tag)) continue
    tags.push(tag)
    if (tags.length >= MAX_DOMAIN_TAGS) break
  }
  return tags
}

/** Validate the tool-facing `domainTags` argument strictly (1-3 short strings) instead of silently truncating it. */
export function parseDomainTagsInput(value) {
  if (!Array.isArray(value)) return { ok: false, reason: 'domainTags must be an array of 1-3 short strings' }
  if (value.length < 1 || value.length > MAX_DOMAIN_TAGS) return { ok: false, reason: 'domainTags must contain 1-3 short strings' }
  const tags = []
  for (const item of value) {
    if (typeof item !== 'string') return { ok: false, reason: 'domainTags must contain only strings' }
    const tag = item.trim()
    if (tag === '' || tag.length > MAX_DOMAIN_TAG_LENGTH) return { ok: false, reason: 'each domainTag must be 1-' + MAX_DOMAIN_TAG_LENGTH + ' characters' }
    if (!tags.includes(tag)) tags.push(tag)
  }
  if (tags.length === 0) return { ok: false, reason: 'domainTags must contain at least one non-empty tag' }
  return { ok: true, tags }
}

/** Newest task tags take priority when a member already carries the maximum number of domain tags. */
export function mergeDomainTags(existing, incoming) {
  return [...new Set([...normalizeDomainTags(incoming), ...normalizeDomainTags(existing)])].slice(0, MAX_DOMAIN_TAGS)
}

export function ensurePool(state) {
  if (state.pool === null || typeof state.pool !== 'object') state.pool = { config: { ...DEFAULT_POOL_CONFIG }, members: {} }
  state.pool.config = normalizePoolConfig(state.pool.config)
  if (state.pool.members === null || typeof state.pool.members !== 'object') state.pool.members = {}
  // Reservations/declines were added by M2a; ledgers written before that load as "no reservations".
  if (state.pool.reservations === null || typeof state.pool.reservations !== 'object') state.pool.reservations = {}
  if (state.pool.declines === null || typeof state.pool.declines !== 'object') state.pool.declines = {}
  // Candidate invitations were added by M2b; older ledgers load as "no invitations".
  if (state.pool.invites === null || typeof state.pool.invites !== 'object') state.pool.invites = {}
  return state.pool
}

/** A reservation event is a creation (requires identity) or a state transition on an existing record. */
export function isValidPoolReservationEvent(state, event) {
  if (typeof event?.taskId !== 'string' || event.taskId === '') return false
  if (!RESERVATION_STATUSES.includes(event.status)) return false
  const prev = state?.pool?.reservations?.[event.taskId]
  if (prev === undefined) {
    if (event.status !== 'reserving') return false
    return typeof event.sessionId === 'string' && event.sessionId !== ''
      && Number.isSafeInteger(event.expectedRevision)
      && typeof event.briefId === 'string' && event.briefId !== ''
  }
  if (!RESERVATION_TRANSITIONS[prev.status]?.includes(event.status)) return false
  if (typeof event.sessionId === 'string' && event.sessionId !== prev.sessionId) return false
  return true
}

/** Apply a `pool_reservation` event; the record is persisted before any official board mutation. */
export function applyPoolReservationEvent(state, event, now) {
  if (!isValidPoolReservationEvent(state, event)) return false
  const pool = ensurePool(state)
  const prev = pool.reservations[event.taskId] ?? {}
  const next = { ...prev }
  for (const [key, value] of Object.entries(event)) {
    if (key === 'type' || value === undefined) continue
    next[key] = value
  }
  next.taskId = event.taskId
  next.createdAt = prev.createdAt ?? event.createdAt ?? now
  next.updatedAt = now
  pool.reservations[event.taskId] = next
  return true
}

/** Apply a `pool_decline` event: a mismatch note for the Lead, never a board or lease change. */
export function applyPoolDeclineEvent(state, event, now) {
  if (typeof event?.taskId !== 'string' || event.taskId === '') return false
  if (typeof event.sessionId !== 'string' || event.sessionId === '') return false
  const pool = ensurePool(state)
  pool.declines[event.taskId] ??= {}
  pool.declines[event.taskId][event.sessionId] = {
    taskId: event.taskId,
    sessionId: event.sessionId,
    memberId: typeof event.memberId === 'string' ? event.memberId : undefined,
    role: typeof event.role === 'string' ? event.role : undefined,
    note: typeof event.note === 'string' ? event.note.slice(0, 1000) : '',
    expectedRevision: Number.isSafeInteger(event.expectedRevision) ? event.expectedRevision : undefined,
    boardRevision: Number.isSafeInteger(event.boardRevision) ? event.boardRevision : undefined,
    at: now,
  }
  return true
}

/**
 * A candidate invitation is an advisory, auditable message only: it never touches the official board,
 * never creates a dispatch lease and never grants write rights. One invitation per task+member is
 * recorded forever (dedupe); the 60s window is expressed by `expiresAt`, not by deleting the record.
 */
export function isValidPoolInviteEvent(state, event) {
  if (typeof event?.taskId !== 'string' || event.taskId === '') return false
  if (!isValidPoolMemberId(event.memberId)) return false
  if (!REUSABLE_ROLES.includes(event.role)) return false
  if (typeof event.sessionId !== 'string' || event.sessionId === '') return false
  if (!Number.isSafeInteger(event.invitedAt) || !Number.isSafeInteger(event.expiresAt) || event.expiresAt <= event.invitedAt) return false
  if (!Number.isSafeInteger(event.boardRevision)) return false
  return state?.pool?.invites?.[event.taskId]?.[event.memberId] === undefined
}

export function applyPoolInviteEvent(state, event, now) {
  if (!isValidPoolInviteEvent(state, event)) return false
  const pool = ensurePool(state)
  pool.invites[event.taskId] ??= {}
  pool.invites[event.taskId][event.memberId] = {
    taskId: event.taskId, memberId: event.memberId, role: event.role, sessionId: event.sessionId,
    boardRevision: event.boardRevision, invitedAt: event.invitedAt, expiresAt: event.expiresAt,
    ...(typeof event.subject === 'string' && event.subject !== '' ? { subject: event.subject.slice(0, 300) } : {}),
    recordedAt: now,
  }
  return true
}

export function inviteIsActive(invite, now = Date.now()) {
  return invite !== null && typeof invite === 'object'
    && Number.isSafeInteger(invite.expiresAt) && invite.expiresAt > now
}

/** Unexpired invitations for one task; expired records stay in the ledger for dedupe/audit but are inert. */
export function activeInvitesForTask(state, taskId, now = Date.now()) {
  return Object.values(state?.pool?.invites?.[taskId] ?? {}).filter(invite => inviteIsActive(invite, now))
}

/** Unreconciled reservations are dispatch blockers and scope occupancy for both advance and claim. */
export function unreconciledReservations(state) {
  return Object.values(state?.pool?.reservations ?? {}).filter(r =>
    r !== null && typeof r === 'object' && UNRECONCILED_RESERVATION_STATUSES.includes(r.status))
}

export function isReusableRole(role) {
  return REUSABLE_ROLES.includes(role)
}

export function isValidPoolMemberId(memberId) {
  return typeof memberId === 'string' && memberId.trim() !== '' && memberId.length <= 64
}

/** Apply a `pool_member` ledger event; pure so ledger replay and live commits share one path. */
export function applyPoolMemberEvent(state, event, now) {
  const pool = ensurePool(state)
  const id = event.memberId
  const prev = pool.members[id]
  const role = MEMBER_ROLES.includes(event.role) ? event.role : prev?.role
  if (!isValidPoolMemberId(id) || role === undefined) return false
  const next = { ...(prev ?? { id, role, domainTags: [], taskCount: 0, sessionIds: [] }) }
  next.id = id
  next.role = role
  if (Array.isArray(event.domainTags)) next.domainTags = normalizeDomainTags(event.domainTags)
  else if (!Array.isArray(next.domainTags)) next.domainTags = []
  if (typeof event.lastTaskId === 'string' && event.lastTaskId !== '') next.lastTaskId = event.lastTaskId
  if (typeof event.lastSessionId === 'string' && event.lastSessionId !== '') {
    next.lastSessionId = event.lastSessionId
    next.sessionIds = [...new Set([...(next.sessionIds ?? []), event.lastSessionId])]
  }
  if (Number.isSafeInteger(event.taskCount) && event.taskCount >= 0) next.taskCount = event.taskCount
  if (typeof event.retired === 'boolean') {
    next.retired = event.retired
    if (event.retired === false) {
      delete next.retiredReason
      delete next.retiredAt
    }
  }
  if (typeof event.retiredReason === 'string' && event.retiredReason !== '') next.retiredReason = event.retiredReason.slice(0, 300)
  if (Number.isSafeInteger(event.retiredAt)) next.retiredAt = event.retiredAt
  next.updatedAt = now
  pool.members[id] = next
  return true
}

/** Rebuild the roster projection from session memberships, dispatch leases and task tags. */
export function rebuildMemberPool(state) {
  const pool = ensurePool(state)
  const prevRetired = {}
  const prevRetiredMeta = {}
  const prevTags = {}
  for (const [id, m] of Object.entries(pool.members)) {
    if (m?.retired === true) {
      prevRetired[id] = true
      prevRetiredMeta[id] = {
        ...(typeof m.retiredReason === 'string' ? { retiredReason: m.retiredReason } : {}),
        ...(Number.isSafeInteger(m.retiredAt) ? { retiredAt: m.retiredAt } : {}),
      }
    }
    if (Array.isArray(m?.domainTags)) prevTags[id] = normalizeDomainTags(m.domainTags)
  }
  const members = {}
  const taskIdsByMember = {}
  const sessionIdsByMember = {}
  const tagsByMember = {}
  const note = (memberId, role, sessionId, taskId, tags) => {
    if (!isValidPoolMemberId(String(memberId))) return
    // Only reusable roles live in the logical roster; critic sessions stay ephemeral.
    if (!REUSABLE_ROLES.includes(role)) return
    const id = String(memberId)
    const prev = members[id]
    const cleanRole = MEMBER_ROLES.includes(role) ? role : (prev?.role ?? 'builder')
    members[id] = { ...(prev ?? { id, role: cleanRole, domainTags: [], taskCount: 0, sessionIds: [] }), role: cleanRole }
    if (typeof sessionId === 'string' && sessionId !== '') {
      sessionIdsByMember[id] = new Set([...(sessionIdsByMember[id] ?? []), sessionId])
      members[id].lastSessionId = sessionId
      members[id].sessionIds = [...sessionIdsByMember[id]]
    }
    if (typeof taskId === 'string' && taskId !== '') {
      taskIdsByMember[id] = new Set([...(taskIdsByMember[id] ?? []), taskId])
      members[id].lastTaskId = taskId
    }
    if (Array.isArray(tags)) tagsByMember[id] = mergeDomainTags(tagsByMember[id] ?? [], tags)
  }
  for (const [sessionId, m] of Object.entries(state.members ?? {})) {
    if (!m || typeof m.role !== 'string') continue
    // Claim/invitation-only sessions never hold an execution lease, so they are not execution history:
    // ignoring them keeps pool.members[*].lastSessionId on the member's real execution session.
    if (m.claimOnly === true) continue
    const memberId = typeof m.memberId === 'string' && m.memberId !== '' ? m.memberId : sessionId
    note(memberId, m.role, sessionId, m.taskId, undefined)
  }
  for (const d of Object.values(state.dispatches ?? {})) {
    if (!d || typeof d.taskId !== 'string') continue
    const memberId = typeof d.memberId === 'string' && d.memberId !== '' ? d.memberId : state.members?.[d.sessionId]?.memberId
    if (memberId) note(memberId, d.role, d.sessionId, d.taskId, state.tasks?.[d.taskId]?.domainTags)
  }
  for (const [id, m] of Object.entries(members)) {
    if (prevTags[id]?.length) tagsByMember[id] = mergeDomainTags(prevTags[id], tagsByMember[id] ?? [])
    m.domainTags = tagsByMember[id] ?? []
    m.taskCount = (taskIdsByMember[id] ?? new Set()).size
    m.sessionIds = [...(sessionIdsByMember[id] ?? new Set())]
    if (prevRetired[id]) m.retired = true
    if (prevRetiredMeta[id] !== undefined) Object.assign(m, prevRetiredMeta[id])
  }
  pool.members = members
  return pool
}

export function poolMemberIdForSession(state, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  const fromMember = state.members?.[sessionId]?.memberId
  if (typeof fromMember === 'string' && fromMember !== '') return fromMember
  for (const d of Object.values(state.dispatches ?? {})) {
    if (d?.sessionId === sessionId && typeof d.memberId === 'string' && d.memberId !== '') return d.memberId
  }
  return undefined
}

export function memberIsBusy(state, memberId, boardById) {
  for (const d of Object.values(state.dispatches ?? {})) {
    if (!d || d.taskId === undefined) continue
    const mid = (typeof d.memberId === 'string' && d.memberId !== '') ? d.memberId : state.members?.[d.sessionId]?.memberId
    if (mid !== memberId) continue
    if (TERMINAL_DISPATCH_STATUSES.includes(d.status)) continue
    const board = boardById?.get(d.taskId)
    if (board && (board.status === 'completed' || board.status === 'deleted')) continue
    return true
  }
  return false
}

export function idleMembersForRole(state, role, { boardById } = {}) {
  const pool = ensurePool(state)
  return Object.values(pool.members).filter(m => m && m.role === role && m.retired !== true && !memberIsBusy(state, m.id, boardById))
}

/**
 * Official-board completed tasks attributable to one logical member (derived from dispatch history).
 * Cancelled/superseded leases and non-terminal work never count; a task only counts once its official
 * board status is completed (or, when no board snapshot is supplied, its lease is terminal `done`).
 */
export function completedTasksForMember(state, memberId, boardById) {
  if (typeof memberId !== 'string' || memberId === '') return []
  const taskIds = new Set()
  for (const [taskId, d] of Object.entries(state?.dispatches ?? {})) {
    if (!d || typeof d !== 'object' || d.taskId === undefined) continue
    const mid = (typeof d.memberId === 'string' && d.memberId !== '') ? d.memberId : state.members?.[d.sessionId]?.memberId
    if (mid !== memberId) continue
    const board = boardById?.get?.(taskId)
    if (board !== undefined) {
      if (board.status === 'completed') taskIds.add(taskId)
      continue
    }
    if (d.status === 'done') taskIds.add(taskId)
  }
  return [...taskIds]
}

/**
 * Pure M3b rotation decision. Only a logical member with NO non-terminal dispatch lease may be
 * retired. The context-ratio input is optional: when the host cannot supply one it is undefined
 * and only the completed-task history is used (never guessed). `retired` keeps the slot record
 * (name/role/domain tags) as history; the next dispatch needing this role creates a fresh slot
 * and a fresh execution session instead of reusing the retired one.
 */
export function rotationDecisionForMember(state, member, { boardById, contextRatio } = {}) {
  if (!member || typeof member.id !== 'string' || member.id === '' || member.retired === true || !isReusableRole(member.role)) {
    return { retire: false, reasons: [], completed: 0, leased: false }
  }
  const completed = completedTasksForMember(state, member.id, boardById).length
  if (memberIsBusy(state, member.id, boardById)) {
    return { retire: false, reasons: [], completed, leased: true }
  }
  const reasons = []
  if (typeof contextRatio === 'number' && Number.isFinite(contextRatio) && contextRatio > ROTATION_CONTEXT_RATIO_THRESHOLD) {
    reasons.push('context usage ' + Math.round(contextRatio * 100) + '% exceeds 70%')
  }
  if (completed > ROTATION_COMPLETED_TASK_LIMIT) {
    reasons.push(completed + ' cumulative completed tasks exceed 8 across domainTags')
  }
  return { retire: reasons.length > 0, reasons, completed, leased: false }
}

export function affinityScore(member, taskTags) {
  const wanted = normalizeDomainTags(taskTags)
  return (member?.domainTags ?? []).filter(tag => wanted.includes(tag)).length
}

export function rankMembersForTask(members, taskTags) {
  return [...members].sort((a, b) =>
    affinityScore(b, taskTags) - affinityScore(a, taskTags)
    || (a.taskCount ?? 0) - (b.taskCount ?? 0)
    || String(a.id).localeCompare(String(b.id)))
}

/** Pick an idle logical member of the same role; affinity ranks candidates, it never excludes a cross-domain match. */
export function selectPoolMember(state, { role, taskTags = [], boardById } = {}) {
  if (!isReusableRole(role)) return undefined
  return rankMembersForTask(idleMembersForRole(state, role, { boardById }), taskTags)[0]
}

export function nextMemberId(state, role) {
  const pool = ensurePool(state)
  const prefix = role + '-'
  let max = 0
  for (const id of Object.keys(pool.members)) {
    if (!id.startsWith(prefix)) continue
    const n = Number(id.slice(prefix.length))
    if (Number.isSafeInteger(n) && n > max) max = n
  }
  return prefix + (max + 1)
}

export function activePoolMemberCount(state) {
  return Object.values(ensurePool(state).members).filter(m => m && m.retired !== true).length
}

/**
 * Unified capacity gate shared by M1a member creation and (later) M3b auto-scaling.
 * Requires both a free logical-pool slot (soft limit 6) and a free host subagent slot.
 */
export function canSpawnMore({ state, slotBudget = 0, softLimit = POOL_SOFT_LIMIT } = {}) {
  const activeMembers = activePoolMemberCount(state)
  const limit = Number.isFinite(softLimit) ? softLimit : POOL_SOFT_LIMIT
  const slots = Number.isFinite(slotBudget) ? slotBudget : 0
  const reasons = []
  if (activeMembers >= limit) reasons.push('member pool capacity reached (' + activeMembers + '/' + limit + ' active logical members)')
  if (slots <= 0) reasons.push('host slot budget exhausted')
  return { ok: reasons.length === 0, reason: reasons.join('; ') || undefined, activeMembers, softLimit: limit, slotBudget: slots }
}
