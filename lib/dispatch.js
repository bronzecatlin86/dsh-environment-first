import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { isReadOnlyRole, presetForRole } from './roles.js'
import { TERMINAL_DISPATCH_STATUSES, UNRECONCILED_RESERVATION_STATUSES } from './member-pool.js'

export const LEASE_GRACE_MS = 60_000
export const TURN_LEASE_STATES = Object.freeze(['pending', 'authorized', 'denied'])
/** Lease states the turnLease machine may authorize; a frozen/unknown delivery never authorizes a turn. */
const AUTHORIZABLE_LEASE_STATUSES = ['intent', 'acked', 'running']
const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch'])
const MAX_TRACKED_TURNS = 256
const MAX_TRACKED_CALLS = 1024
const REPORT_TAG_RE = /^\[report\s+taskId=([^\s\]]+)\s+dispatchKey=([^\s\]]+)\s+epoch=(\d+)\]$/

export function makeDispatchKey(taskId, epoch, attempt) {
  return 'EFT-DK:' + taskId + ':' + epoch + ':' + attempt + ':' + randomUUID().slice(0, 8)
}

export function formatDispatchHeader(dk) {
  return '[EFT-DISPATCH ' + dk + ']'
}

export function briefIdTag(briefId) {
  return '[brief-id:' + briefId + ']'
}

export function reportTagForLease(lease) {
  return '[report taskId=' + lease.taskId + ' dispatchKey=' + lease.dispatchKey + ' epoch=' + lease.workEpoch + ']'
}

/** Strict first-line report tag `[report taskId=<id> dispatchKey=<dk> epoch=<n>]`; anything else is untagged. */
export function parseReportTag(text) {
  if (typeof text !== 'string') return undefined
  const first = text.trimStart().split(/\r?\n/, 1)[0].trim()
  const match = REPORT_TAG_RE.exec(first)
  if (!match) return undefined
  return { taskId: match[1], dispatchKey: match[2], workEpoch: Number(match[3]) }
}

/**
 * Add the per-lease brief marker and report-tag contract to an assignment brief built elsewhere.
 * Kept here (not in buildAssignmentMessage) because the M1b task write scopes cover the dispatch
 * modules only; the brief contract still has to be present on every delivered message.
 */
export function withBriefContract(message, { briefId, dk, taskId, epoch }) {
  if (typeof message !== 'string') return message
  const hasBriefId = typeof briefId === 'string' && briefId !== ''
  const reportTag = '[report taskId=' + taskId + ' dispatchKey=' + dk + ' epoch=' + (epoch ?? 0) + ']'
  const lines = message.split('\n')
  const out = []
  const marker = hasBriefId ? briefIdTag(briefId) : undefined
  const markerPresent = marker !== undefined && lines.some(line => line.trim() === marker)
  let briefInserted = false
  for (const line of lines) {
    out.push(line)
    if (marker !== undefined && !markerPresent && !briefInserted && line.startsWith('[EFT-DISPATCH ')) {
      out.push(marker)
      briefInserted = true
    }
  }
  if (marker !== undefined && !markerPresent && !briefInserted) out.unshift(marker)
  if (!out.some(line => line.includes(reportTag))) {
    const contract = 'Your report to the Lead MUST start with this exact first line (reports with a missing or mismatched tag are ignored): ' + reportTag
    const idx = out.findIndex(line => line.startsWith('Acceptance: '))
    if (idx >= 0) out.splice(idx, 0, contract)
    else out.push(contract)
  }
  return out.join('\n')
}

function textHasExactLine(text, needle) {
  if (typeof text !== 'string') return false
  return text.split(/\r?\n/).some(line => line.trim() === needle)
}

function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
}

function messageText(item) {
  if (typeof item === 'string') return item
  if (item === null || typeof item !== 'object') return ''
  const text = textOfContent(item.content)
  // Host UserMessage carries the text in `content`; a few compatibility shapes use a top-level `text`.
  return typeof item.text === 'string' ? text + '\n' + item.text : text
}

/**
 * Search a member's committed session events for the exact dispatch header line (structured, not fuzzy substring).
 * Events to inspect: 'agent/inbox/spliced' (queued inbox items) and 'user/message' (consumed user messages).
 */
export function memberSessionContainsDispatchKey(sessionEvents, dispatchKey) {
  const needle = formatDispatchHeader(dispatchKey)
  for (const ev of sessionEvents ?? []) {
    if (ev.type === 'user/message') {
      if (textOfContent(ev.data?.content).includes(needle)) return true
    } else if (ev.type === 'agent/inbox/spliced') {
      const splice = ev.data
      // DSH host shape: { target, start, removedCount?, inserted: UserMessage[], outcome? }.
      if (Array.isArray(splice?.inserted) && splice.inserted.some(item => messageText(item).includes(needle))) return true
      // Legacy compatibility for older splice payload shapes.
      const items = splice?.items ?? splice?.messages ?? (Array.isArray(splice) ? splice : [])
      if (JSON.stringify(items).includes(needle)) return true
    }
  }
  return false
}

/** Idempotent delivery check for the brief marker: exact `[brief-id:<uuid>]` line in the committed session log. */
export function memberSessionContainsBriefTag(sessionEvents, briefId) {
  if (typeof briefId !== 'string' || briefId === '') return false
  const needle = briefIdTag(briefId)
  for (const ev of sessionEvents ?? []) {
    if (ev?.type === 'user/message') {
      if (textHasExactLine(messageText(ev.data), needle)) return true
    } else if (ev?.type === 'agent/inbox/spliced') {
      const splice = ev.data
      if (Array.isArray(splice?.inserted) && splice.inserted.some(item => textHasExactLine(messageText(item), needle))) return true
      const items = splice?.items ?? splice?.messages ?? (Array.isArray(splice) ? splice : [])
      if (JSON.stringify(items).includes(needle)) return true
    }
  }
  return false
}

/**
 * Preconditions for reusing a member's previous execution session (M1b).
 * Requires an idle agent with no unclosed turn and no unanswered tool/call; returns the last committed seq
 * so the caller can set `authorizedAfterSeq` such that the new turn/start.seq is strictly greater.
 */
export function evaluateSessionIdle(events, { status } = {}) {
  if (status !== 'idle') return { ok: false, reason: 'session status is ' + String(status) }
  const openTurns = new Map()
  const openCalls = new Set()
  let lastSeq = -1
  for (const ev of Array.isArray(events) ? events : []) {
    if (Number.isSafeInteger(ev?.seq)) lastSeq = Math.max(lastSeq, ev.seq)
    const turn = ev?.data?.turn
    if (ev?.type === 'turn/start') {
      openTurns.set(turn ?? 'unknown', true)
      continue
    }
    if (ev?.type === 'turn/end') {
      if (openTurns.has(turn)) openTurns.delete(turn)
      else if (turn === undefined && openTurns.size === 1) openTurns.delete(openTurns.keys().next().value)
      continue
    }
    if (ev?.type === 'tool/call') {
      if (ev.data?.callId !== undefined && ev.data?.callId !== null) openCalls.add(ev.data.callId)
      continue
    }
    if (ev?.type === 'tool/result') {
      const callId = ev.data?.message?.toolCallId ?? ev.data?.callId ?? ev.data?.message?.source?.callId
      if (callId !== undefined && callId !== null) openCalls.delete(callId)
    }
  }
  if (openTurns.size > 0) return { ok: false, reason: 'unclosed turn(s): ' + [...openTurns.keys()].join(', '), lastSeq }
  if (openCalls.size > 0) return { ok: false, reason: 'unanswered tool call(s): ' + [...openCalls.keys()].slice(0, 3).join(', '), lastSeq }
  return { ok: true, lastSeq }
}

/** Historical marker: once a session has carried a reused dispatch it stays turn-bound until disposed. */
export function isReusedSession(state, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  if (state?.members?.[sessionId]?.reusedSession === true) return true
  for (const d of Object.values(state?.dispatches ?? {})) {
    if (d?.sessionId === sessionId && d.sessionReused === true) return true
  }
  return false
}

/** A lease is terminal when revoked or when its official board task is already completed/deleted. */
export function leaseIsTerminal(state, lease, boardById) {
  if (!lease || typeof lease !== 'object') return true
  if (TERMINAL_DISPATCH_STATUSES.includes(lease.status)) return true
  const boardTask = boardById?.get?.(lease.taskId)
  if (boardTask !== undefined) return boardTask.status === 'completed' || boardTask.status === 'deleted'
  const seen = state?.tasks?.[lease.taskId]?.seenStatus
  return seen === 'completed' || seen === 'deleted'
}

export function activeLeasesForSession(state, sessionId, { boardById } = {}) {
  const out = []
  for (const d of Object.values(state?.dispatches ?? {})) {
    if (!d || d.sessionId !== sessionId) continue
    if (leaseIsTerminal(state, d, boardById)) continue
    out.push(d)
  }
  return out
}

function isAuthorizableTurnLease(lease) {
  if (!lease || typeof lease !== 'object') return false
  if (!AUTHORIZABLE_LEASE_STATUSES.includes(lease.status)) return false
  if (typeof lease.taskId !== 'string' || typeof lease.dispatchKey !== 'string') return false
  if (!Number.isSafeInteger(lease.workEpoch) || !Number.isSafeInteger(lease.authorizedAfterSeq)) return false
  const hasBriefId = typeof lease.briefId === 'string' && lease.briefId !== ''
  const hasMessageId = typeof lease.authorizedBriefMessageId === 'string' && lease.authorizedBriefMessageId !== ''
  return hasBriefId || hasMessageId
}

/** The member session's current non-terminal lease plus whether it may authorize a turn at all. */
export function turnLeaseInfo(state, sessionId, { boardById } = {}) {
  const reused = isReusedSession(state, sessionId)
  if (!reused) return { reused: false, lease: undefined, activeCount: 0, authorizable: false }
  const active = activeLeasesForSession(state, sessionId, { boardById })
  const lease = active.length === 1 ? active[0] : undefined
  return { reused: true, lease, activeCount: active.length, authorizable: lease !== undefined && isAuthorizableTurnLease(lease) }
}

export function createTurnLeaseTracker() {
  return { turns: new Map(), calls: new Map(), currentTurn: undefined }
}

function trimTrackerMap(map, max) {
  while (map.size > max) map.delete(map.keys().next().value)
}

/**
 * Three-state, immutable turnLease for one member session.
 * `turn/start` opens a pending lease; the leading consecutive `user/message` batch (the first one in the
 * turn) decides it exactly once: one message matching the lease brief and a turn start after the lease
 * authorization boundary -> authorized, anything else -> denied. `tool/call` pins the callId to the
 * turn's immutable snapshot, so later lease changes never re-bind an earlier call.
 * NOTE: the real-host batch shape (and whether runtime-context user messages are appended in the same
 * batch) is pending the P0-reuse probe; anything unrecognized fails closed (pending/denied).
 */
export function handleTurnLeaseEvent(tracker, event, { lease } = {}) {
  if (!tracker || typeof tracker !== 'object' || !event || typeof event !== 'object') return false
  const type = event.type
  const eventSeq = Number.isSafeInteger(event.seq) ? event.seq : undefined

  if (type !== 'user/message') {
    const cur = tracker.turns.get(tracker.currentTurn)
    if (cur && cur.batchOpen === true && cur.decided !== true) decideTurnBatch(cur, lease, eventSeq)
    if (type === 'turn/start') {
      const turn = event.data?.turn
      const entry = {
        state: 'pending', turnStartSeq: eventSeq, batch: [], batchOpen: false, decided: false,
        lease: undefined, reason: undefined, matchedBy: undefined,
      }
      if (!Number.isSafeInteger(eventSeq)) { entry.state = 'denied'; entry.decided = true; entry.reason = 'turn/start has no sequence number' }
      if (turn === undefined || turn === null) {
        entry.state = 'denied'; entry.decided = true; entry.reason = 'turn/start has no turn id'
        tracker.currentTurn = undefined
        return true
      }
      tracker.turns.set(turn, entry)
      tracker.currentTurn = turn
      trimTrackerMap(tracker.turns, MAX_TRACKED_TURNS)
      return true
    }
    if (type === 'tool/call') {
      const callId = event.data?.callId
      if (callId === undefined || callId === null) return false
      const turn = event.data?.turn !== undefined ? event.data.turn : tracker.currentTurn
      const entry = turn !== undefined ? tracker.turns.get(turn) : undefined
      let snapshot
      if (entry === undefined) {
        snapshot = { state: 'denied', turn, reason: 'turn state unavailable (rebuild incomplete)' }
      } else if (entry.state === 'authorized' && entry.lease !== undefined) {
        snapshot = { state: 'authorized', turn, taskId: entry.lease.taskId, dispatchKey: entry.lease.dispatchKey, workEpoch: entry.lease.workEpoch, matchedBy: entry.matchedBy }
      } else {
        snapshot = { state: entry.state === 'denied' ? 'denied' : 'pending', turn, reason: entry.reason }
      }
      tracker.calls.set(callId, Object.freeze(snapshot))
      trimTrackerMap(tracker.calls, MAX_TRACKED_CALLS)
      return true
    }
    return false
  }

  const entry = tracker.currentTurn !== undefined ? tracker.turns.get(tracker.currentTurn) : undefined
  if (!entry || entry.decided === true) return false
  const data = event.data
  const id = typeof data?.id === 'string' ? data.id : (typeof data?.message?.id === 'string' ? data.message.id : undefined)
  entry.batch.push({ id, text: messageText(data) })
  entry.batchOpen = true
  return true
}

function decideTurnBatch(entry, lease, decidedSeq) {
  entry.decided = true
  entry.batchOpen = false
  entry.decidedSeq = decidedSeq
  if (lease === undefined || lease === null) { entry.state = 'denied'; entry.reason = 'no lease for this session'; return }
  if (!isAuthorizableTurnLease(lease)) { entry.state = 'denied'; entry.reason = 'current lease is not authorizable (' + String(lease.status) + ')'; return }
  if (entry.batch.length !== 1) { entry.state = 'denied'; entry.reason = 'leading user/message batch has ' + entry.batch.length + ' messages (expected exactly the brief)'; return }
  if (!(Number.isSafeInteger(entry.turnStartSeq) && entry.turnStartSeq > lease.authorizedAfterSeq)) {
    entry.state = 'denied'; entry.reason = 'turn/start seq is not after the lease authorization boundary'
    return
  }
  const message = entry.batch[0]
  const idMatch = typeof lease.authorizedBriefMessageId === 'string' && lease.authorizedBriefMessageId !== '' && message.id === lease.authorizedBriefMessageId
  const briefMatch = typeof lease.briefId === 'string' && lease.briefId !== '' && textHasExactLine(message.text, briefIdTag(lease.briefId))
  if (!idMatch && !briefMatch) { entry.state = 'denied'; entry.reason = 'leading user message does not match the authorized brief'; return }
  entry.state = 'authorized'
  entry.lease = Object.freeze({ taskId: lease.taskId, dispatchKey: lease.dispatchKey, workEpoch: lease.workEpoch })
  entry.matchedBy = idMatch ? 'message-id' : 'brief-id'
}

export function turnLeaseCallBinding(tracker, callId) {
  if (!tracker || callId === undefined || callId === null) return undefined
  return tracker.calls.get(callId)
}

/** Rebuild turn leases from committed session events; incomplete history stays denied. */
export function rebuildTurnLeaseTracker(sessionEvents, { lease } = {}) {
  const tracker = createTurnLeaseTracker()
  for (const ev of sessionEvents ?? []) handleTurnLeaseEvent(tracker, ev, { lease })
  return tracker
}

function extractWritePaths(name, args) {
  if (args === null || typeof args !== 'object') return []
  const patchText = args.input ?? args.patch
  if (name === 'apply_patch' && typeof patchText === 'string') {
    const paths = []
    for (const line of patchText.split('\n')) {
      const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim())
      if (m) paths.push(m[1].trim())
      const mv = /^\*\*\* Move to: (.+)$/.exec(line.trim())
      if (mv) paths.push(mv[1].trim())
    }
    return paths
  }
  const out = []
  for (const key of ['file_path', 'path', 'source', 'from', 'destination', 'to', 'target']) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') out.push(args[key].trim())
  }
  if (Array.isArray(args.files)) for (const f of args.files) {
    if (typeof f === 'string') out.push(f)
    else if (f && typeof f.file_path === 'string') out.push(f.file_path)
  }
  return out
}

function normalizeRelPath(root, candidate) {
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate)
  const rel = relative(resolve(root), abs)
  if (rel === '' || rel === '.') return '.'
  if (rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

function matchesScope(relPath, scope) {
  const clean = String(scope).replace(/\\/g, '/').replace(/\/+$/, '')
  if (clean === '' || clean === '.') return true
  return relPath === clean || relPath.startsWith(clean + '/')
}

/**
 * Turn-bound write guard for members whose execution session was reused.
 * Returns undefined for fresh-session members (their legacy task/lease guard applies), and a denial
 * string for any reuse-session write whose callId cannot be tied to the brief-authorized turn of the
 * member's single current non-terminal lease and within that lease's writeScopes.
 */
export function checkTurnLeaseWriteGuard({ state, sessionId, callId, toolName, args, root, tracker, tasks = [] } = {}) {
  if (!WRITE_TOOL_NAMES.has(toolName)) return undefined
  // Unreconciled claim reservations freeze the claimant/carrier session until the Lead reconciles.
  if (typeof sessionId === 'string' && sessionId !== '') {
    const reservation = Object.values(state?.pool?.reservations ?? {}).find(r =>
      r !== null && typeof r === 'object'
      && UNRECONCILED_RESERVATION_STATUSES.includes(r.status)
      && (r.sessionId === sessionId || r.executionSessionId === sessionId))
    if (reservation !== undefined) {
      return 'Environment First Team: claim reservation for task ' + reservation.taskId + ' is unreconciled (' + reservation.status + '); writes are frozen until the Lead reconciles the claim.'
    }
  }
  // M2a: claim/invitation sessions never hold a formal execution lease. Only the separate execution
  // session briefed after a successful claim may write, so freeze the claimant session outright.
  if (typeof sessionId === 'string' && state?.members?.[sessionId]?.claimOnly === true) {
    return 'Environment First Team: this claim/invitation session holds no formal execution lease. Only the separate execution session briefed after a successful claim may write files.'
  }
  // A claim's execution session is not the official board owner (the claiming member session is), so
  // the normal owner-scope guard cannot bound it. Its formal claim lease grants exactly its writeScopes.
  if (typeof sessionId === 'string' && sessionId !== '') {
    const boardById = new Map((tasks ?? []).filter(t => t && t.id !== undefined).map(t => [t.id, t]))
    const claimLease = Object.values(state?.dispatches ?? {}).find(d =>
      d !== null && typeof d === 'object' && d.sessionId === sessionId && d.claimReservation === true
      && !leaseIsTerminal(state, d, boardById))
    if (claimLease !== undefined) {
      if (!['intent', 'acked', 'running'].includes(claimLease.status)) {
        return 'Environment First Team: claim execution session write refused — the formal claim lease is not in an authorizable state (' + String(claimLease.status) + '); wait for the Lead to reconcile.'
      }
      const callLabel = callId === undefined || callId === null ? 'missing callId' : String(callId)
      const paths = extractWritePaths(toolName, args)
      if (paths.length === 0) return 'Environment First Team: claim execution session write refused — tool call ' + callLabel + ' has no verifiable write path for scope checking.'
      const rels = paths.map(p => normalizeRelPath(root, p))
      if (rels.some(rel => rel === undefined)) return 'Environment First Team: claim execution session write refused — a write path escapes the shared workspace root.'
      const leaseScopes = (Array.isArray(claimLease.writeScopes) ? claimLease.writeScopes : []).filter(s => typeof s === 'string' && s !== '')
      const entryScopes = Array.isArray(state?.tasks?.[claimLease.taskId]?.writeScopes) ? state.tasks[claimLease.taskId].writeScopes : []
      const allowed = leaseScopes.length > 0 ? leaseScopes : entryScopes
      if (allowed.length === 0) return 'Environment First Team: claim execution session write refused — the formal claim lease has no writeScopes to authorize a write.'
      for (const rel of rels) {
        if (!allowed.some(scope => matchesScope(rel, scope))) {
          return 'Environment First Team: claim execution session write refused — ' + rel + ' is outside the formal claim lease writeScopes (' + allowed.join(', ') + ').'
        }
      }
    }
  }
  if (!isReusedSession(state, sessionId)) return undefined
  const boardById = new Map((tasks ?? []).filter(t => t && t.id !== undefined).map(t => [t.id, t]))
  const info = turnLeaseInfo(state, sessionId, { boardById })
  const callLabel = callId === undefined || callId === null ? 'missing callId' : String(callId)
  const binding = turnLeaseCallBinding(tracker, callId)
  if (binding === undefined) {
    return 'Environment First Team: reuse-session write refused — tool call ' + callLabel + ' has no turn binding (turn state not observed/rebuilt). Only writes whose callId is bound to the brief-authorized turn may proceed.'
  }
  if (binding.state !== 'authorized') {
    return 'Environment First Team: reuse-session write refused — turnLease is ' + binding.state + (binding.reason ? ' (' + binding.reason + ')' : '') + ' for tool call ' + callLabel + '. A turn stays pending until its leading user/message batch proves it is the brief-authorized turn; pending/denied turns cannot write.'
  }
  if (info.activeCount !== 1 || info.lease === undefined) {
    return 'Environment First Team: reuse-session write refused — this member session has ' + info.activeCount + ' non-terminal dispatch lease(s); exactly one current lease is required to authorize writes.'
  }
  if (!info.authorizable) {
    return 'Environment First Team: reuse-session write refused — the current dispatch lease is not in an authorizable state (' + String(info.lease.status) + '); wait for the Lead to reconcile the dispatch.'
  }
  const lease = info.lease
  if (binding.taskId !== lease.taskId || binding.dispatchKey !== lease.dispatchKey || binding.workEpoch !== lease.workEpoch) {
    return 'Environment First Team: reuse-session write refused — tool call ' + callLabel + ' belongs to a stale turn (task ' + binding.taskId + ', dispatchKey ' + binding.dispatchKey + ', epoch ' + binding.workEpoch + '), which does not match the current lease (task ' + lease.taskId + ', dispatchKey ' + lease.dispatchKey + ', epoch ' + lease.workEpoch + '). Old turns/epochs/dispatchKeys can never write, even in the same file and writeScopes.'
  }
  const paths = extractWritePaths(toolName, args)
  if (paths.length === 0) return 'Environment First Team: reuse-session write refused — tool call ' + callLabel + ' has no verifiable write path for scope checking.'
  const rels = paths.map(p => normalizeRelPath(root, p))
  if (rels.some(rel => rel === undefined)) return 'Environment First Team: reuse-session write refused — a write path escapes the shared workspace root.'
  const leaseScopes = (Array.isArray(lease.writeScopes) ? lease.writeScopes : []).filter(s => typeof s === 'string' && s !== '')
  const entryScopes = Array.isArray(state?.tasks?.[lease.taskId]?.writeScopes) ? state.tasks[lease.taskId].writeScopes : []
  const allowed = leaseScopes.length > 0 ? leaseScopes : entryScopes
  if (allowed.length === 0) return 'Environment First Team: reuse-session write refused — the current lease has no writeScopes to authorize a write.'
  for (const rel of rels) {
    if (!allowed.some(scope => matchesScope(rel, scope))) {
      return 'Environment First Team: reuse-session write refused — ' + rel + ' is outside the current lease writeScopes (' + allowed.join(', ') + ').'
    }
  }
  return undefined
}

/**
 * Validate a member report against the member session's current non-terminal lease.
 * Fresh-session members keep the legacy capture path; a reused session must begin with the exact
 * `[report taskId=<id> dispatchKey=<dk> epoch=<n>]` first line of its current lease.
 */
export function validateMemberReport(state, sessionId, text, { boardById } = {}) {
  if (!isReusedSession(state, sessionId)) return { ok: true, legacy: true }
  const active = activeLeasesForSession(state, sessionId, { boardById })
  if (active.length !== 1) return { ok: false, reason: active.length === 0 ? 'no non-terminal dispatch lease for the reused session' : 'ambiguous current lease (' + active.length + ' non-terminal leases)' }
  const lease = active[0]
  if (!isAuthorizableTurnLease(lease)) return { ok: false, reason: 'current lease is not authorizable (' + String(lease.status) + ')' }
  const entry = state.tasks?.[lease.taskId]
  if (entry !== undefined && entry.workEpoch !== lease.workEpoch) return { ok: false, reason: 'lease workEpoch is stale relative to the task workEpoch' }
  const tag = parseReportTag(text)
  if (tag === undefined) return { ok: false, reason: 'report first line is missing a well-formed [report taskId=... dispatchKey=... epoch=...] tag' }
  if (tag.taskId !== lease.taskId || tag.dispatchKey !== lease.dispatchKey || tag.workEpoch !== lease.workEpoch) {
    return { ok: false, reason: 'report tag does not match the current non-terminal lease', tag }
  }
  return { ok: true, lease, tag }
}

export async function readMemberEventsSafe(agentsService, childId) {
  const agent = agentsService?.get?.(childId)
  if (agent?.session?.readEvents) {
    const events = await agent.session.readEvents(0)
    return { readable: true, events, source: 'live' }
  }
  return { readable: false, events: [], source: 'unavailable' }
}
function blocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => {
    if (!b || typeof b !== 'object') return ''
    return typeof b.text === 'string' ? b.text : ''
  }).filter(Boolean).join(' ')
}

export function extractLatestReportText(events, { afterTime } = {}) {
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i--) {
    const ev = list[i]
    if (afterTime !== undefined && typeof ev?.time === 'number' && ev.time < afterTime) continue
    if (ev.type === 'tool/call' && ev.data?.name === 'send_message') {
      const rawArgs = ev.data?.arguments
      let parsed = rawArgs
      if (typeof rawArgs === 'string') { try { parsed = JSON.parse(rawArgs) } catch {} }
      const msg = parsed && typeof parsed.message === 'string' ? parsed.message : ''
      if (msg.trim() !== '') return { text: msg.trim().slice(0, 2500), source: 'send_message' }
    }
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const ev = list[i]
    if (afterTime !== undefined && typeof ev?.time === 'number' && ev.time < afterTime) continue
    if (ev.type === 'assistant/message') {
      const msg = ev.data?.message
      const text = blocksText(msg?.content ?? ev.data?.content)
      if (text.trim() !== '') return { text: text.trim().slice(0, 2500), source: 'assistant' }
    }
  }
  return undefined
}
