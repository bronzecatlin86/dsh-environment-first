import test from 'node:test'
import assert from 'node:assert/strict'

import { createWorkspace, createHostDouble } from './host-double.js'
import { createLedgerStore, applyPlan, applyLedgerEvent, createEmptyLedger, sharedLedgerStore } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createRoleRegistry } from '../lib/roles.js'
import { apply as applyTeam } from '../team.js'
import {
  checkTurnLeaseWriteGuard, createTurnLeaseTracker, evaluateSessionIdle, handleTurnLeaseEvent,
  parseReportTag, rebuildTurnLeaseTracker, turnLeaseCallBinding, validateMemberReport, withBriefContract,
} from '../lib/dispatch.js'

const ROOT_ID = 'lead-reuse'
const DK = 'EFT-DK:t1:1:1:abc'
const BRIEF = 'brief-1234'
const SESSION = 'member-m1'

function briefText({ dk = DK, briefId = BRIEF, body = 'Implement src/a.js.' } = {}) {
  return '[EFT-DISPATCH ' + dk + ']\n[brief-id:' + briefId + ']\nAssignment for official Team task t1: Task t1\n' + body
}

function reportTag({ dk = DK, epoch = 1, taskId = 't1' } = {}) {
  return '[report taskId=' + taskId + ' dispatchKey=' + dk + ' epoch=' + epoch + ']'
}

/** Ledger state for one task held by a reused-session member. */
function reuseState({
  workEpoch = 1, dispatchKey = DK, briefId = BRIEF, messageId = 'msg-1', afterSeq = 5,
  status = 'acked', scopes = ['src/a.js'],
} = {}) {
  const state = createEmptyLedger('r')
  applyPlan(state, {
    taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], writeScopes: scopes,
    subjectSnapshot: 'Task t1', descriptionSnapshot: 'Do t1', taskStatus: 'in_progress', ownerId: SESSION, taskRevision: 2,
  })
  applyLedgerEvent(state, { type: 'member_role', sessionId: SESSION, role: 'builder', taskId: 't1', memberId: 'builder-1', reusedSession: true })
  applyLedgerEvent(state, {
    type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: state.tasks.t1.workEpoch, sessionId: SESSION,
    dispatchKey, status, briefId, authorizedBriefMessageId: messageId ?? null, authorizedAfterSeq: afterSeq,
    sessionReused: true, writeScopes: scopes, role: 'builder', memberId: 'builder-1', startedAt: 1000,
  })
  return state
}

function feed(tracker, events, lease) {
  for (const ev of events) handleTurnLeaseEvent(tracker, ev, { lease })
  return tracker
}

function userMessageEvent(seq, { id, text, turn }) {
  return { type: 'user/message', seq, data: { id, role: 'user', content: [{ type: 'text', text }] } }
}

function guardCall(state, tracker, { callId, toolName = 'write', args = { file_path: 'src/a.js', content: 'x' }, sessionId = SESSION }) {
  return checkTurnLeaseWriteGuard({
    state, sessionId, callId, toolName, args, root: '/ws', tracker,
    tasks: [{ id: 't1', status: 'in_progress', ownerId: sessionId, writeScopes: ['src/a.js'] }],
  })
}

// ---------------------------------------------------------------------------
// TurnLease three-state machine and write guard (pure)
// ---------------------------------------------------------------------------

test('turnLease pending/authorized/denied: only the single brief-matched turn may write, inside lease writeScopes', () => {
  const state = reuseState()
  const lease = state.dispatches.t1
  const tracker = createTurnLeaseTracker()

  // turn/start alone stays pending: no user/message batch yet -> no write authorization.
  feed(tracker, [{ type: 'turn/start', seq: 6, data: { turn: 1 } }], lease)
  feed(tracker, [{ type: 'tool/call', seq: 7, data: { turn: 1, step: 1, callId: 'c-pending', name: 'write', arguments: '{}' } }], lease)
  assert.equal(turnLeaseCallBinding(tracker, 'c-pending').state, 'pending')
  const pending = guardCall(state, tracker, { callId: 'c-pending' })
  assert.match(String(pending), /turnLease is pending/)
  assert.match(String(pending), /pending\/denied turns cannot write/)

  // Single message id matching the authorized brief closes the batch -> authorized.
  feed(tracker, [{ type: 'turn/start', seq: 8, data: { turn: 2 } }], lease)
  feed(tracker, [userMessageEvent(9, { id: 'msg-1', text: briefText(), turn: 2 })], lease)
  feed(tracker, [{ type: 'assistant/message', seq: 10, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } } }], lease)
  feed(tracker, [{ type: 'tool/call', seq: 11, data: { turn: 2, step: 1, callId: 'c-ok', name: 'write', arguments: '{}' } }], lease)
  const binding = turnLeaseCallBinding(tracker, 'c-ok')
  assert.equal(binding.state, 'authorized')
  assert.equal(binding.taskId, 't1')
  assert.equal(binding.dispatchKey, DK)
  assert.equal(binding.workEpoch, state.tasks.t1.workEpoch)
  assert.equal(binding.matchedBy, 'message-id')

  assert.equal(guardCall(state, tracker, { callId: 'c-ok' }), undefined)
  assert.equal(guardCall(state, tracker, { callId: 'c-ok', toolName: 'edit', args: { file_path: 'src/a.js', old_string: 'a', new_string: 'b' } }), undefined)
  assert.equal(guardCall(state, tracker, { callId: 'c-ok', toolName: 'apply_patch', args: { input: '*** Update File: src/a.js\n@@\n-a\n+b\n' } }), undefined)
  const outside = guardCall(state, tracker, { callId: 'c-ok', args: { file_path: 'src/b.js', content: 'x' } })
  assert.match(String(outside), /outside the current lease writeScopes/)
  const escaped = guardCall(state, tracker, { callId: 'c-ok', args: { file_path: '/etc/passwd', content: 'x' } })
  assert.match(String(escaped), /escapes the shared workspace root/)

  // A single mismatched message is denied for that turn, and the decision is immutable.
  feed(tracker, [{ type: 'turn/start', seq: 12, data: { turn: 3 } }], lease)
  feed(tracker, [userMessageEvent(13, { id: 'not-the-brief', text: 'hello', turn: 3 })], lease)
  feed(tracker, [{ type: 'assistant/message', seq: 14, data: { message: { content: [{ type: 'text', text: 'x' }] } } }], lease)
  feed(tracker, [userMessageEvent(15, { id: 'msg-1', text: briefText(), turn: 3 })], lease)
  feed(tracker, [{ type: 'tool/call', seq: 16, data: { turn: 3, step: 1, callId: 'c-bad', name: 'write', arguments: '{}' } }], lease)
  assert.equal(turnLeaseCallBinding(tracker, 'c-bad').state, 'denied')
  const denied = guardCall(state, tracker, { callId: 'c-bad' })
  assert.match(String(denied), /turnLease is denied/)
  assert.match(String(denied), /leading user message does not match the authorized brief/)
})

test('turnLease mixed first batch is denied permanently; exact [brief-id] line matches when the host does not preserve message id', () => {
  const state = reuseState()
  const lease = state.dispatches.t1
  const tracker = createTurnLeaseTracker()

  feed(tracker, [{ type: 'turn/start', seq: 6, data: { turn: 1 } }], lease)
  feed(tracker, [
    userMessageEvent(7, { id: 'msg-1', text: briefText(), turn: 1 }),
    { type: 'user/message', seq: 8, data: { id: 'runtime-context', role: 'user', content: [{ type: 'text', text: 'runtime context' }] } },
  ], lease)
  feed(tracker, [{ type: 'assistant/message', seq: 9, data: { message: { content: [{ type: 'text', text: 'x' }] } } }], lease)
  feed(tracker, [{ type: 'tool/call', seq: 10, data: { turn: 1, step: 1, callId: 'c-mixed', name: 'write', arguments: '{}' } }], lease)
  const binding = turnLeaseCallBinding(tracker, 'c-mixed')
  assert.equal(binding.state, 'denied')
  assert.match(binding.reason, /batch has 2 messages/)
  const mixed = guardCall(state, tracker, { callId: 'c-mixed' })
  assert.match(String(mixed), /turnLease is denied/)
  // Later messages in the same turn never change the frozen denied state.
  feed(tracker, [userMessageEvent(11, { id: 'msg-1', text: briefText(), turn: 1 })], lease)
  assert.equal(turnLeaseCallBinding(tracker, 'c-mixed').state, 'denied')

  // Host did not keep the message id: exact brief-id line inside the single message is accepted.
  feed(tracker, [{ type: 'turn/start', seq: 20, data: { turn: 2 } }], lease)
  feed(tracker, [userMessageEvent(21, { id: 'host-generated-id', text: briefText(), turn: 2 })], lease)
  feed(tracker, [{ type: 'assistant/message', seq: 22, data: { message: { content: [{ type: 'text', text: 'x' }] } } }], lease)
  feed(tracker, [{ type: 'tool/call', seq: 23, data: { turn: 2, step: 1, callId: 'c-briefid', name: 'write', arguments: '{}' } }], lease)
  const fallback = turnLeaseCallBinding(tracker, 'c-briefid')
  assert.equal(fallback.state, 'authorized')
  assert.equal(fallback.matchedBy, 'brief-id')
  assert.equal(guardCall(state, tracker, { callId: 'c-briefid' }), undefined)
})

test('turnLease turn/start must be strictly after authorizedAfterSeq, and no lease means denied', () => {
  const state = reuseState({ afterSeq: 5 })
  const tracker = createTurnLeaseTracker()

  feed(tracker, [{ type: 'turn/start', seq: 5, data: { turn: 1 } }], state.dispatches.t1)
  feed(tracker, [userMessageEvent(6, { id: 'msg-1', text: briefText(), turn: 1 })], state.dispatches.t1)
  feed(tracker, [{ type: 'assistant/message', seq: 7, data: { message: { content: [{ type: 'text', text: 'x' }] } } }], state.dispatches.t1)
  feed(tracker, [{ type: 'tool/call', seq: 8, data: { turn: 1, step: 1, callId: 'c-eq', name: 'write', arguments: '{}' } }], state.dispatches.t1)
  assert.equal(turnLeaseCallBinding(tracker, 'c-eq').state, 'denied')
  assert.match(turnLeaseCallBinding(tracker, 'c-eq').reason, /not after the lease authorization boundary/)
  assert.match(String(guardCall(state, tracker, { callId: 'c-eq' })), /turnLease is denied/)

  // No lease at decision time -> denied, never pending-forever.
  feed(tracker, [{ type: 'turn/start', seq: 30, data: { turn: 2 } }], undefined)
  feed(tracker, [userMessageEvent(31, { id: 'msg-1', text: briefText(), turn: 2 })], undefined)
  feed(tracker, [{ type: 'assistant/message', seq: 32, data: { message: { content: [{ type: 'text', text: 'x' }] } } }], undefined)
  feed(tracker, [{ type: 'tool/call', seq: 33, data: { turn: 2, step: 1, callId: 'c-nolease', name: 'write', arguments: '{}' } }], undefined)
  assert.equal(turnLeaseCallBinding(tracker, 'c-nolease').state, 'denied')
  assert.match(turnLeaseCallBinding(tracker, 'c-nolease').reason, /no lease for this session/)
})

test('epoch/dispatchKey changes reject the old turn binding even in the same file and writeScopes; tool/call stays pinned to its turn', () => {
  const state = reuseState()
  const firstLease = state.dispatches.t1
  const tracker = createTurnLeaseTracker()

  feed(tracker, [{ type: 'turn/start', seq: 6, data: { turn: 1 } }], firstLease)
  feed(tracker, [userMessageEvent(7, { id: 'msg-1', text: briefText(), turn: 1 })], firstLease)
  feed(tracker, [{ type: 'assistant/message', seq: 8, data: { message: { content: [{ type: 'text', text: 'x' }] } } }], firstLease)
  feed(tracker, [{ type: 'tool/call', seq: 9, data: { turn: 1, step: 1, callId: 'c-old', name: 'write', arguments: '{}' } }], firstLease)
  assert.equal(guardCall(state, tracker, { callId: 'c-old' }), undefined)

  // Same task retry: workEpoch advances, a new dispatchKey/brief replaces the lease, same session.
  applyLedgerEvent(state, { type: 'epoch', taskId: 't1', reason: 'lead-retry' })
  const newEpoch = state.tasks.t1.workEpoch
  assert.notEqual(newEpoch, firstLease.workEpoch)
  applyLedgerEvent(state, {
    type: 'dispatch_lease', taskId: 't1', attempt: 2, workEpoch: newEpoch, sessionId: SESSION,
    dispatchKey: 'EFT-DK:t1:2:2:new', status: 'acked', briefId: 'brief-new', authorizedBriefMessageId: 'msg-new',
    authorizedAfterSeq: 20, sessionReused: true, writeScopes: ['src/a.js'], role: 'builder', memberId: 'builder-1', startedAt: 2000,
  })
  const newLease = state.dispatches.t1
  assert.equal(newLease.workEpoch, newEpoch)

  const stale = guardCall(state, tracker, { callId: 'c-old' })
  assert.match(String(stale), /belongs to a stale turn/)
  assert.match(String(stale), /Old turns\/epochs\/dispatchKeys can never write/)

  // The new brief turn authorizes writes again; the old call stays rejected afterwards.
  feed(tracker, [{ type: 'turn/start', seq: 21, data: { turn: 2 } }], newLease)
  feed(tracker, [userMessageEvent(22, { id: 'msg-new', text: briefText({ dk: 'EFT-DK:t1:2:2:new', briefId: 'brief-new' }), turn: 2 })], newLease)
  feed(tracker, [{ type: 'assistant/message', seq: 23, data: { message: { content: [{ type: 'text', text: 'x' }] } } }], newLease)
  feed(tracker, [{ type: 'tool/call', seq: 24, data: { turn: 2, step: 1, callId: 'c-new', name: 'write', arguments: '{}' } }], newLease)
  assert.equal(turnLeaseCallBinding(tracker, 'c-new').state, 'authorized')
  assert.equal(guardCall(state, tracker, { callId: 'c-new' }), undefined)
  assert.match(String(guardCall(state, tracker, { callId: 'c-old' })), /stale turn/)

  // A later tool/call inside the same turn inherits the turn's frozen binding, not a later lease.
  applyLedgerEvent(state, {
    type: 'dispatch_lease', taskId: 't1', attempt: 3, workEpoch: newEpoch, sessionId: SESSION,
    dispatchKey: 'EFT-DK:t1:2:3:third', status: 'acked', briefId: 'brief-third', authorizedBriefMessageId: 'msg-third',
    authorizedAfterSeq: 30, sessionReused: true, writeScopes: ['src/a.js'], role: 'builder', memberId: 'builder-1', startedAt: 3000,
  })
  feed(tracker, [{ type: 'tool/call', seq: 25, data: { turn: 2, step: 1, callId: 'c-new-2', name: 'write', arguments: '{}' } }], state.dispatches.t1)
  const inherited = turnLeaseCallBinding(tracker, 'c-new-2')
  assert.equal(inherited.state, 'authorized')
  assert.equal(inherited.dispatchKey, 'EFT-DK:t1:2:2:new', 'pinned to the turn binding, not the later lease')
  assert.match(String(guardCall(state, tracker, { callId: 'c-new-2' })), /stale turn/)
})

test('cold rebuild: complete events recover the authorized call binding; incomplete events stay denied', () => {
  const state = reuseState()
  const lease = state.dispatches.t1
  const complete = [
    { type: 'turn/start', seq: 6, data: { turn: 1 } },
    userMessageEvent(7, { id: 'msg-1', text: briefText(), turn: 1 }),
    { type: 'assistant/message', seq: 8, data: { message: { content: [{ type: 'text', text: 'x' }] } } },
    { type: 'tool/call', seq: 9, data: { turn: 1, step: 1, callId: 'c-rebuilt', name: 'write', arguments: '{}' } },
  ]
  const rebuilt = rebuildTurnLeaseTracker(complete, { lease })
  assert.equal(turnLeaseCallBinding(rebuilt, 'c-rebuilt').state, 'authorized')
  assert.equal(guardCall(state, rebuilt, { callId: 'c-rebuilt' }), undefined)

  // Only a tool/call survived the replay: the turn state is unavailable -> denied.
  const lostTurn = rebuildTurnLeaseTracker([complete[3]], { lease })
  assert.equal(turnLeaseCallBinding(lostTurn, 'c-rebuilt').state, 'denied')
  assert.match(turnLeaseCallBinding(lostTurn, 'c-rebuilt').reason, /turn state unavailable/)
  assert.match(String(guardCall(state, lostTurn, { callId: 'c-rebuilt' })), /turnLease is denied/)

  // turn/start without the brief batch never authorizes.
  const noBatch = rebuildTurnLeaseTracker([complete[0], complete[3]], { lease })
  assert.equal(turnLeaseCallBinding(noBatch, 'c-rebuilt').state, 'pending')
  assert.match(String(guardCall(state, noBatch, { callId: 'c-rebuilt' })), /turnLease is pending/)
})

test('turn-bound guard never applies to fresh-session (non-reused) members, and a missing tracker denies only reused sessions', () => {
  const fresh = createEmptyLedger('fresh')
  applyPlan(fresh, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], writeScopes: ['src/a.js'], taskStatus: 'in_progress', ownerId: 'member-fresh' })
  applyLedgerEvent(fresh, {
    type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: fresh.tasks.t1.workEpoch, sessionId: 'member-fresh',
    dispatchKey: 'EFT-DK:t1:1:1:fresh', status: 'acked', sessionReused: false, writeScopes: ['src/a.js'], role: 'builder', startedAt: 1000,
  })
  assert.equal(checkTurnLeaseWriteGuard({
    state: fresh, sessionId: 'member-fresh', callId: 'anything', toolName: 'write',
    args: { file_path: 'src/a.js' }, root: '/ws', tracker: undefined, tasks: [],
  }), undefined, 'fresh session keeps the legacy task/lease guard path')

  const state = reuseState()
  const noTracker = guardCall(state, undefined, { callId: 'c-any' })
  assert.match(String(noTracker), /has no turn binding/)
  assert.match(String(noTracker), /turn state not observed\/rebuilt/)

  // Non-write tools are never decided by the turn-bound guard.
  assert.equal(guardCall(state, createTurnLeaseTracker(), { callId: 'c-read', toolName: 'read' }), undefined)
})

test('evaluateSessionIdle rejects running/open-turn/unanswered-call sessions and returns the committed last seq', () => {
  assert.equal(evaluateSessionIdle([], { status: 'running' }).ok, false)
  assert.equal(evaluateSessionIdle([{ type: 'turn/start', seq: 1, data: { turn: 1 } }], { status: 'idle' }).ok, false)
  const unanswered = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    { type: 'tool/call', seq: 2, data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: '{}' } },
    { type: 'turn/end', seq: 3, data: { turn: 1, reason: {} } },
  ]
  const blocked = evaluateSessionIdle(unanswered, { status: 'idle' })
  assert.equal(blocked.ok, false)
  assert.match(blocked.reason, /unanswered tool call/)
  const ok = evaluateSessionIdle([
    ...unanswered,
    { type: 'tool/result', seq: 4, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [] } } },
  ], { status: 'idle' })
  assert.equal(ok.ok, true)
  assert.equal(ok.lastSeq, 4)
  const closed = evaluateSessionIdle([
    { type: 'turn/start', seq: 5, data: { turn: 2 } },
    { type: 'turn/end', seq: 6, data: { turn: 2, reason: {} } },
  ], { status: 'idle' })
  assert.equal(closed.ok, true)
  assert.equal(closed.lastSeq, 6)
})

// ---------------------------------------------------------------------------
// Report tag contract
// ---------------------------------------------------------------------------

test('validateMemberReport requires the exact first-line report tag of the current non-terminal lease on reused sessions', () => {
  const state = reuseState()
  const epoch = state.tasks.t1.workEpoch
  const good = validateMemberReport(state, SESSION, reportTag({ epoch }) + '\nImplemented src/a.js; local check PASS.')
  assert.equal(good.ok, true)
  assert.equal(good.lease.taskId, 't1')
  assert.equal(good.tag.dispatchKey, DK)

  const missing = validateMemberReport(state, SESSION, 'Implemented src/a.js without a tag.')
  assert.equal(missing.ok, false)
  assert.match(missing.reason, /missing a well-formed \[report/)

  const secondLine = validateMemberReport(state, SESSION, 'Implemented.\n' + reportTag({ epoch }))
  assert.equal(secondLine.ok, false, 'the tag must be on the first line')

  const wrongKey = validateMemberReport(state, SESSION, reportTag({ epoch, dk: 'EFT-DK:t1:1:1:other' }))
  assert.equal(wrongKey.ok, false)
  assert.match(wrongKey.reason, /does not match the current non-terminal lease/)

  const wrongEpoch = validateMemberReport(state, SESSION, reportTag({ epoch: epoch + 1 }))
  assert.equal(wrongEpoch.ok, false)

  const wrongTask = validateMemberReport(state, SESSION, reportTag({ epoch, taskId: 't-other' }))
  assert.equal(wrongTask.ok, false)

  assert.deepEqual(parseReportTag('  ' + reportTag({ epoch }) + ' '), { taskId: 't1', dispatchKey: DK, workEpoch: epoch })
  assert.equal(parseReportTag(reportTag({ epoch }) + ' tail'), undefined, 'trailing text after the tag is not the exact format')

  // Legacy fresh-session capture path is unchanged: no tag required.
  const fresh = createEmptyLedger('fresh')
  applyPlan(fresh, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], writeScopes: ['src/a.js'] })
  applyLedgerEvent(fresh, {
    type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: fresh.tasks.t1.workEpoch, sessionId: 'member-fresh',
    dispatchKey: 'EFT-DK:t1:1:1:fresh', status: 'acked', sessionReused: false, writeScopes: ['src/a.js'], role: 'builder', startedAt: 1000,
  })
  const legacy = validateMemberReport(fresh, 'member-fresh', 'plain legacy report')
  assert.equal(legacy.ok, true)
  assert.equal(legacy.legacy, true)

  // Ambiguous current leases reject the report instead of guessing which task it belongs to.
  applyPlan(state, {
    taskId: 't2', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], writeScopes: ['src/c.js'],
    taskStatus: 'in_progress', ownerId: SESSION, taskRevision: 1,
  })
  applyLedgerEvent(state, {
    type: 'dispatch_lease', taskId: 't2', attempt: 1, workEpoch: state.tasks.t2.workEpoch, sessionId: SESSION,
    dispatchKey: 'EFT-DK:t2:1:1:x', status: 'acked', sessionReused: true, writeScopes: ['src/c.js'], role: 'builder', startedAt: 3000,
  })
  const ambiguous = validateMemberReport(state, SESSION, reportTag({ epoch }))
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.reason, /ambiguous current lease/)
})

test('withBriefContract embeds one unique brief-id line and the exact report tag line', () => {
  const base = '[EFT-DISPATCH ' + DK + ']\nAssignment body\n\nAcceptance: manual, workEpoch 1\nCredentials: MISSING OR STALE'
  const decorated = withBriefContract(base, { briefId: BRIEF, dk: DK, taskId: 't1', epoch: 1 })
  const lines = decorated.split('\n')
  assert.equal(lines[0], '[EFT-DISPATCH ' + DK + ']')
  assert.equal(lines[1], '[brief-id:' + BRIEF + ']')
  assert.ok(decorated.includes('MUST start with this exact first line (reports with a missing or mismatched tag are ignored): ' + reportTag({ epoch: 1 })))
  const contractIndex = decorated.indexOf('Your report to the Lead MUST start')
  const acceptanceIndex = decorated.indexOf('Acceptance: manual')
  assert.ok(contractIndex >= 0 && acceptanceIndex > contractIndex, 'contract sits before Acceptance')
  assert.equal(decorated.slice(contractIndex, acceptanceIndex).includes('[brief-id:'), false, 'contract does not swallow the brief marker')
  const again = withBriefContract(decorated, { briefId: BRIEF, dk: DK, taskId: 't1', epoch: 1 })
  assert.equal(again.split('[brief-id:' + BRIEF + ']').length - 1, 1, 'idempotent decoration')
  assert.equal(again.split(reportTag({ epoch: 1 })).length - 1, 1)
})

// ---------------------------------------------------------------------------
// Dispatch-level reuse preconditions, delivery idempotency and fallback
// ---------------------------------------------------------------------------

function setupReuseFixture() {
  const rootPath = '/ws-reuse-' + Math.random().toString(36).slice(2)
  const calls = { startActivation: [], sendMessage: [], updateTask: [], interrupt: [] }
  const activated = []
  const board = ['t1', 't2'].map(id => ({
    id, subject: 'Task ' + id, description: 'Do ' + id, status: 'pending',
    writeScopes: ['src/' + id + '.js'], revision: 1, ready: true, blockedBy: [],
  }))
  const rootAgent = {
    id: ROOT_ID,
    status: 'idle',
    session: { id: ROOT_ID, header: { origin: 'ui', cwd: rootPath }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    model: { current: () => ({ provider: 'provider-a', model: 'model-a' }) },
  }
  const f = { onSend: undefined }
  let messageCounter = 0
  const ctx = {
    get() { return undefined },
    workingDirectory: { defaultDirectory: rootPath, get: () => rootPath, async ensure() { return rootPath } },
    agents: {
      get: id => (id === ROOT_ID ? rootAgent : activated.find(a => a.id === id)),
      list: () => [rootAgent, ...activated],
    },
    subagents: {
      rootOf: () => rootAgent,
      namesOf: () => ({ parent: 'lead', self: 'builder-1' }),
      maxActiveSubagents: 20,
      async startActivation(req) {
        calls.startActivation.push(req)
        const session = {
          id: req.childId, header: { origin: 'subagent', parentSession: ROOT_ID, cwd: rootPath }, events: [],
          get seq() { return session.events.length },
          async readEvents() { return session.events },
        }
        const child = { id: req.childId, status: 'idle', session }
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_root, childId, content) {
        const text = content?.[0]?.text ?? ''
        calls.sendMessage.push({ childId, text })
        if (f.onSend !== undefined) return await f.onSend({ childId, text })
        return 'msg-' + (++messageCounter)
      },
      interrupt(id, authority) { calls.interrupt.push({ id, authority }) },
    },
    agentTeams: {
      listTasks: () => board,
      getTask: (_a, id) => {
        const task = board.find(t => t.id === id)
        if (!task) throw new Error('not found: ' + id)
        return task
      },
      async updateTask(_a, req) {
        calls.updateTask.push(req)
        const task = board.find(t => t.id === req.taskId)
        if (!task) throw new Error('not found: ' + req.taskId)
        if (req.action === 'reassign') { task.ownerId = req.owner; task.status = 'in_progress' }
        if (req.action === 'complete') task.status = 'completed'
        task.revision += 1
        return task
      },
    },
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }
  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(ROOT_ID, rootPath)
  for (const id of ['t1', 't2']) {
    applyPlan(rec.state, {
      taskId: id, mode: 'manual', criteria: [{ id: 'c1', description: 'works' }],
      writeScopes: ['src/' + id + '.js'], subjectSnapshot: 'Task ' + id, descriptionSnapshot: 'Do ' + id, taskStatus: 'pending',
    })
  }
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  return Object.assign(f, { tool, acceptance: undefined, ledgerStore, rec, roles, board, rootAgent, calls, activated, ctx, rootPath })
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

function briefIdOf(text) {
  const match = /\[brief-id:([0-9a-f-]+)\]/.exec(text)
  return match?.[1]
}

async function runFirstThenSecond(f) {
  const first = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
  assert.match(first.text, /Started t1/)
  const child1 = f.calls.startActivation[0].childId
  f.board.find(t => t.id === 't1').status = 'completed'
  f.board.find(t => t.id === 't1').revision += 1
  return child1
}

test('reuseSession=true: an idle member with a live idle session gets the new brief in that same session (no new activation)', async () => {
  const f = setupReuseFixture()
  try {
    const enabled = await f.tool.execute({ action: 'set_pool_config', reuseSession: true }, execFor(f.rootAgent))
    assert.match(enabled.text, /reuseSession=true/)
    const child1 = await runFirstThenSecond(f)
    assert.equal(f.calls.sendMessage.length, 1, 'only the first fresh brief was delivered so far')

    const second = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
    assert.match(second.text, /Started t2/)
    assert.equal(f.calls.startActivation.length, 1, 'no new activation for a reused session')
    assert.equal(f.calls.sendMessage.length, 2, 'the new brief was sent to the existing session')
    const sent = f.calls.sendMessage[1]
    assert.equal(sent.childId, child1)
    assert.ok(briefIdOf(sent.text), 'brief embeds a unique [brief-id:<uuid>] line')

    const lease = f.rec.state.dispatches.t2
    assert.equal(lease.sessionId, child1)
    assert.equal(lease.sessionReused, true)
    assert.equal(lease.status, 'acked')
    assert.equal(lease.briefId, briefIdOf(sent.text), 'lease and brief share the same brief-id')
    assert.equal(lease.authorizedBriefMessageId, 'msg-2', 'the accepted host message id is recorded on the lease')
    assert.equal(lease.authorizedAfterSeq, -1, 'authorization boundary is the last committed seq before the send')
    assert.ok(sent.text.includes('[report taskId=t2 dispatchKey=' + lease.dispatchKey + ' epoch=' + lease.workEpoch + ']'))
    assert.equal(f.rec.state.members[child1].reusedSession, true)
    assert.equal(f.rec.state.members[child1].memberId, 'builder-1')
    assert.equal(f.rec.state.pool.members['builder-1'].lastSessionId, child1, 'the reused session remains the member last session')
    assert.equal(f.rec.state.pool.members['builder-1'].lastTaskId, 't2')
    assert.equal(f.rec.state.pool.members['builder-1'].taskCount, 2)
    assert.equal(f.board.find(t => t.id === 't2').ownerId, child1)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reuseSession=false (default) keeps M1a: same logical member, fresh execution session, no reuse fields', async () => {
  const f = setupReuseFixture()
  try {
    assert.deepEqual(f.rec.state.pool.config, { reuseSession: false, pullClaim: false, peerCoord: false, autoScale: false })
    const child1 = await runFirstThenSecond(f)
    const second = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
    assert.match(second.text, /Started t2/)
    assert.equal(f.calls.startActivation.length, 2)
    const child2 = f.calls.startActivation[1].childId
    assert.notEqual(child2, child1)
    assert.equal(f.rec.state.dispatches.t2.sessionId, child2)
    assert.equal(f.rec.state.dispatches.t2.sessionReused, false)
    assert.equal(f.rec.state.dispatches.t2.authorizedBriefMessageId, null)
    assert.equal(f.rec.state.members[child2].memberId, 'builder-1')
    assert.equal(f.rec.state.members[child2].reusedSession, undefined)
    assert.equal(f.rec.state.pool.members['builder-1'].lastSessionId, child2)
    assert.equal(f.calls.sendMessage.length, 2, 'the fresh path still delivers the brief to the new session')
    assert.equal(f.calls.sendMessage[1].childId, child2)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reuse preconditions fall back to a fresh session for the same logical member (status, open turn, unanswered call, dead session)', async () => {
  for (const variant of ['running', 'open-turn', 'unanswered-call', 'dead-session']) {
    const f = setupReuseFixture()
    try {
      await f.tool.execute({ action: 'set_pool_config', reuseSession: true }, execFor(f.rootAgent))
      const child1 = await runFirstThenSecond(f)
      const child = f.activated.find(a => a.id === child1)
      if (variant === 'running') child.status = 'running'
      if (variant === 'open-turn') child.session.events.push({ type: 'turn/start', seq: 0, data: { turn: 1 } })
      if (variant === 'unanswered-call') child.session.events.push(
        { type: 'turn/start', seq: 0, data: { turn: 1 } },
        { type: 'tool/call', seq: 1, data: { turn: 1, step: 1, callId: 'c1', name: 'write', arguments: '{}' } },
        { type: 'turn/end', seq: 2, data: { turn: 1, reason: {} } },
      )
      if (variant === 'dead-session') f.activated.splice(f.activated.findIndex(a => a.id === child1), 1)

      const second = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
      assert.match(second.text, /Started t2/, variant + ' must fall back, not skip the task')
      assert.equal(f.calls.startActivation.length, 2, variant + ': fresh activation on fallback')
      const child2 = f.calls.startActivation[1].childId
      assert.notEqual(child2, child1, variant + ': the reuse candidate was not reused')
      assert.equal(f.rec.state.dispatches.t2.sessionId, child2)
      assert.equal(f.rec.state.dispatches.t2.sessionReused, false)
      assert.equal(f.rec.state.dispatches.t2.memberId, 'builder-1', variant + ': same logical member identity continues')
      assert.equal(f.rec.state.members[child2].reusedSession, undefined)
    } finally {
      f.tool.autoController.dispose()
    }
  }
})

test('reuse delivery throw with the brief already in the session log is never resent and never falls back', async () => {
  const f = setupReuseFixture()
  try {
    await f.tool.execute({ action: 'set_pool_config', reuseSession: true }, execFor(f.rootAgent))
    const child1 = await runFirstThenSecond(f)
    f.onSend = async ({ childId, text }) => {
      if (childId === child1) {
        const child = f.activated.find(a => a.id === childId)
        child.session.events.push({
          type: 'user/message', seq: child.session.events.length,
          data: { id: 'host-msg-1', role: 'user', content: [{ type: 'text', text }] },
        })
        throw new Error('socket reset after inbox acceptance')
      }
      return 'msg-other'
    }
    const second = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
    assert.match(second.text, /Started t2/)
    assert.equal(f.calls.startActivation.length, 1, 'no fallback activation')
    assert.equal(f.calls.sendMessage.length, 2, 'the brief was not delivered a second time')
    assert.equal(f.calls.sendMessage[1].childId, child1)
    const lease = f.rec.state.dispatches.t2
    assert.equal(lease.sessionId, child1)
    assert.equal(lease.sessionReused, true)
    assert.equal(lease.status, 'acked')
    assert.equal(lease.authorizedBriefMessageId, 'host-msg-1', 'message id is recovered from the session log')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reuse delivery timeout checks readEvents first and accepts the brief found in the log', async () => {
  const f = setupReuseFixture()
  try {
    await f.tool.execute({ action: 'set_pool_config', reuseSession: true }, execFor(f.rootAgent))
    const child1 = await runFirstThenSecond(f)
    f.onSend = async ({ childId, text }) => {
      if (childId === child1) {
        const child = f.activated.find(a => a.id === childId)
        child.session.events.push({
          type: 'user/message', seq: child.session.events.length,
          data: { id: 'host-msg-timeout', role: 'user', content: [{ type: 'text', text }] },
        })
        return new Promise(() => {})
      }
      return 'msg-other'
    }
    const second = await f.tool.execute({ action: 'advance', maxParallel: 1, deliveryTimeoutMs: 20 }, execFor(f.rootAgent))
    assert.match(second.text, /Started t2/)
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.sendMessage.length, 2)
    const lease = f.rec.state.dispatches.t2
    assert.equal(lease.sessionId, child1)
    assert.equal(lease.sessionReused, true)
    assert.equal(lease.status, 'acked')
    assert.equal(lease.authorizedBriefMessageId, 'host-msg-timeout')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reuse delivery failure with no trace falls back to a fresh childId and retires the old session as turn-bound', async () => {
  const f = setupReuseFixture()
  try {
    await f.tool.execute({ action: 'set_pool_config', reuseSession: true }, execFor(f.rootAgent))
    const child1 = await runFirstThenSecond(f)
    f.onSend = async ({ childId }) => {
      if (childId === child1) throw new Error('socket reset before acceptance')
      return 'msg-fallback'
    }
    const second = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
    assert.match(second.text, /Started t2/)
    assert.equal(f.calls.startActivation.length, 2, 'fallback opens a new execution session')
    const child2 = f.calls.startActivation[1].childId
    assert.notEqual(child2, child1)
    assert.equal(f.calls.sendMessage.length, 3, 'old session got the failed attempt, new session got the brief')
    assert.deepEqual(f.calls.sendMessage.map(m => m.childId), [child1, child1, child2])
    assert.notEqual(briefIdOf(f.calls.sendMessage[1].text), briefIdOf(f.calls.sendMessage[2].text), 'fallback lease has a fresh brief-id')
    const lease = f.rec.state.dispatches.t2
    assert.equal(lease.sessionId, child2)
    assert.equal(lease.sessionReused, false)
    assert.equal(lease.status, 'acked')
    assert.equal(lease.authorizedBriefMessageId, null)
    assert.equal(lease.authorizedAfterSeq, null)
    assert.equal(lease.briefId, briefIdOf(f.calls.sendMessage[2].text))
    assert.equal(f.rec.state.members[child1].cancelled, true, 'the abandoned reuse candidate is retired')
    assert.equal(f.rec.state.members[child1].reusedSession, true, 'retired reuse session stays turn-bound')
    assert.equal(f.rec.state.members[child2].memberId, 'builder-1', 'logical member identity continues')
    assert.equal(f.rec.state.members[child2].cancelled, false)
    assert.equal(f.rec.state.pool.members['builder-1'].lastSessionId, child2)
    assert.equal(f.rec.state.pool.members['builder-1'].taskCount, 2, 'the fallback must not double-count the task')
    assert.equal(f.board.find(t => t.id === 't2').ownerId, child2, 'official owner follows the fallback session')
  } finally {
    f.tool.autoController.dispose()
  }
})

// ---------------------------------------------------------------------------
// team.js guard and report capture integration (reused session)
// ---------------------------------------------------------------------------

function setupTeamHarness({ preloadedEvents = [] } = {}) {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  const suffix = Math.random().toString(36).slice(2, 10)
  const rootSessionId = 'reuse-root-' + suffix
  const memberSessionId = 'reuse-member-' + suffix
  const guards = []
  const handlers = new Map()
  const disposers = []
  const warnings = []
  const board = []
  const memberEvents = []
  const rootAgent = {
    id: rootSessionId, status: 'idle',
    session: { id: rootSessionId, header: { origin: 'ui', cwd: ws.root }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    steer() {},
  }
  const memberAgent = {
    id: memberSessionId, status: 'idle',
    session: {
      id: memberSessionId, header: { origin: 'subagent', parentSession: rootSessionId, cwd: ws.root },
      get seq() { return memberEvents.length },
      async readEvents() { return memberEvents.slice() },
    },
    steer() {},
  }
  const host = createHostDouble({ approvalPolicy: 'never' })
  const ctx = {
    ...host.ctx,
    logger: { warn: message => { warnings.push(String(message)) } },
    get(name) {
      if (name === 'subagentModelSelection') return undefined
      return host.ctx.get(name)
    },
    workingDirectory: { defaultDirectory: ws.root, get: () => ws.root, ensure: async () => ws.root },
    tools: {
      register() { return () => {} },
      guard(fn) { guards.push(fn); return () => {} },
      restrict() { return () => {} },
    },
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, [])
      handlers.get(name).push(handler)
      return () => {}
    },
    agents: {
      get: id => (id === rootSessionId ? rootAgent : (id === memberSessionId ? memberAgent : undefined)),
      list: () => [rootAgent, memberAgent],
    },
    subagents: {
      rootOf: agent => (agent === rootAgent ? rootAgent : rootAgent),
      namesOf: () => ({ parent: 'lead', self: 'builder-1' }),
      maxActiveSubagents: 8,
    },
    agentTeams: {
      isEnabled: () => true, setEnabled() {},
      listTasks: () => board,
      getTask: (_a, id) => board.find(t => t.id === id),
    },
    systemPrompt: { getSectionOrder: () => 600, section() { return () => {} } },
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') disposers.push(dispose)
    },
  }
  applyTeam(ctx)
  const ledgerStore = sharedLedgerStore(ctx.logger)
  const rec = ledgerStore.ensure(rootSessionId, ws.root)
  const task = { id: 't1', subject: 'Task t1', description: 'Do t1', status: 'in_progress', ownerId: memberSessionId, writeScopes: ['src/a.js'], revision: 2, ready: false, blockedBy: [] }
  board.push(task)
  applyPlan(rec.state, {
    taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], writeScopes: ['src/a.js'],
    subjectSnapshot: 'Task t1', descriptionSnapshot: 'Do t1', taskStatus: 'in_progress', ownerId: memberSessionId, taskRevision: 2,
  })
  applyLedgerEvent(rec.state, { type: 'member_role', sessionId: memberSessionId, role: 'builder', taskId: 't1', memberId: 'builder-1', reusedSession: true })
  applyLedgerEvent(rec.state, {
    type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: rec.state.tasks.t1.workEpoch, sessionId: memberSessionId,
    dispatchKey: DK, status: 'acked', role: 'builder', memberId: 'builder-1', briefId: BRIEF,
    authorizedBriefMessageId: 'msg-1', authorizedAfterSeq: 0, sessionReused: true,
    writeScopes: ['src/a.js'], startedAt: Date.now() - 60_000, leaseExpiresAt: Date.now() + 60_000,
  })
  memberEvents.push(...preloadedEvents)

  async function emit(name, ...args) {
    for (const handler of handlers.get(name) ?? []) await handler(...args)
  }
  async function emitSession(event) {
    memberEvents.push(event)
    await emit('session/event', memberAgent.session, event)
  }
  function guardWrite(callId, args = { file_path: 'src/a.js', content: 'x' }, toolName = 'write') {
    for (const guard of guards) {
      const denial = guard({ agent: memberAgent, name: toolName, arguments: args, callId })
      if (denial !== undefined) return denial
    }
    return undefined
  }
  return {
    ws, ctx, rec, board, task, rootAgent, memberAgent, rootSessionId, memberSessionId,
    warnings, emit, emitSession, guardWrite, memberEvents,
    cleanup() {
      for (const dispose of disposers) { try { dispose() } catch {} }
      ws.remove()
    },
  }
}

test('team.js write guard authorizes only the brief-authorized reused-session turn and rejects pending/out-of-scope writes', async () => {
  const h = setupTeamHarness()
  try {
    assert.match(String(h.guardWrite('c-unknown')), /has no turn binding/, 'no observed turn state fails closed before any event')
    await h.emitSession({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    await h.emitSession(userMessageEvent(2, { id: 'msg-1', text: briefText(), turn: 1 }))
    await h.emitSession({ type: 'assistant/message', seq: 3, data: { message: { role: 'assistant', content: [{ type: 'text', text: 'working' }] } } })
    await h.emitSession({ type: 'tool/call', seq: 4, data: { turn: 1, step: 1, callId: 'call-a', name: 'write', arguments: JSON.stringify({ file_path: 'src/a.js', content: 'x' }) } })
    assert.equal(h.guardWrite('call-a'), undefined, 'authorized turn within writeScopes passes the whole guard')
    assert.match(String(h.guardWrite('call-a', { file_path: 'src/b.js', content: 'x' })), /outside the current lease writeScopes/)

    // A turn whose leading batch never matched the brief stays pending: no write without the brief.
    await h.emitSession({ type: 'turn/start', seq: 5, data: { turn: 2 } })
    await h.emitSession({ type: 'tool/call', seq: 6, data: { turn: 2, step: 1, callId: 'call-pending', name: 'write', arguments: '{}' } })
    assert.match(String(h.guardWrite('call-pending')), /turnLease is pending/)
    assert.equal(h.rec.state.tasks.t1.lastSummary, undefined)
    assert.equal(h.rec.state.dispatches.t1.status, 'acked', 'guard evaluation never mutates the lease')
  } finally {
    h.cleanup()
  }
})

test('team.js write guard denies a mixed first batch permanently and rejects stale turns after epoch/dispatchKey change', async () => {
  const h = setupTeamHarness()
  try {
    await h.emitSession({ type: 'turn/start', seq: 1, data: { turn: 1 } })
    await h.emitSession(userMessageEvent(2, { id: 'msg-1', text: briefText(), turn: 1 }))
    await h.emitSession({ type: 'user/message', seq: 3, data: { id: 'runtime-context', role: 'user', content: [{ type: 'text', text: 'runtime context' }] } })
    await h.emitSession({ type: 'assistant/message', seq: 4, data: { message: { content: [{ type: 'text', text: 'x' }] } } })
    await h.emitSession({ type: 'tool/call', seq: 5, data: { turn: 1, step: 1, callId: 'call-mixed', name: 'write', arguments: '{}' } })
    const mixed = h.guardWrite('call-mixed')
    assert.match(String(mixed), /turnLease is denied/)
    assert.match(String(mixed), /batch has 2 messages/)
    await h.emitSession(userMessageEvent(6, { id: 'msg-1', text: briefText(), turn: 1 }))
    assert.match(String(h.guardWrite('call-mixed')), /turnLease is denied/, 'decision is immutable within the turn')

    // New dispatch lease on the same session with a new dispatchKey/epoch: old turn calls stay rejected.
    await h.emitSession({ type: 'turn/start', seq: 10, data: { turn: 2 } })
    await h.emitSession(userMessageEvent(11, { id: 'msg-1', text: briefText(), turn: 2 }))
    await h.emitSession({ type: 'assistant/message', seq: 12, data: { message: { content: [{ type: 'text', text: 'x' }] } } })
    await h.emitSession({ type: 'tool/call', seq: 13, data: { turn: 2, step: 1, callId: 'call-author', name: 'write', arguments: '{}' } })
    assert.equal(h.guardWrite('call-author'), undefined)
    applyLedgerEvent(h.rec.state, { type: 'epoch', taskId: 't1', reason: 'lead-retry' })
    applyLedgerEvent(h.rec.state, {
      type: 'dispatch_lease', taskId: 't1', attempt: 2, workEpoch: h.rec.state.tasks.t1.workEpoch, sessionId: h.memberSessionId,
      dispatchKey: 'EFT-DK:t1:2:2:new', status: 'acked', role: 'builder', memberId: 'builder-1', briefId: 'brief-new',
      authorizedBriefMessageId: 'msg-new', authorizedAfterSeq: 20, sessionReused: true,
      writeScopes: ['src/a.js'], startedAt: Date.now() - 1000,
    })
    const stale = h.guardWrite('call-author')
    assert.match(String(stale), /belongs to a stale turn/)
    // Even in the same file and same writeScopes the old turn cannot write.
    assert.match(String(h.guardWrite('call-author', { file_path: 'src/a.js', content: 'late' })), /stale turn/)
  } finally {
    h.cleanup()
  }
})

test('team.js cold start rebuilds turnLease from session events and rejects writes when the rebuild is incomplete', async () => {
  const complete = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userMessageEvent(2, { id: 'msg-1', text: briefText(), turn: 1 }),
    { type: 'assistant/message', seq: 3, data: { message: { content: [{ type: 'text', text: 'x' }] } } },
    { type: 'tool/call', seq: 4, data: { turn: 1, step: 1, callId: 'call-recovered', name: 'write', arguments: '{}' } },
  ]
  const good = setupTeamHarness({ preloadedEvents: complete })
  try {
    await good.emit('agent/created', { agent: good.memberAgent, source: 'resume' })
    assert.equal(good.guardWrite('call-recovered'), undefined, 'rebuilt authorized turn allows scoped writes')
  } finally {
    good.cleanup()
  }

  const bad = setupTeamHarness({ preloadedEvents: [complete[3]] })
  try {
    await bad.emit('agent/created', { agent: bad.memberAgent, source: 'resume' })
    const denied = bad.guardWrite('call-recovered')
    assert.match(String(denied), /turnLease is denied/)
    assert.match(String(denied), /turn state unavailable/)
  } finally {
    bad.cleanup()
  }
})

test('team.js report capture requires the matching tag on reused sessions (send_message path) and ignores missing/mismatched tags', async () => {
  const h = setupTeamHarness()
  try {
    const epoch = h.rec.state.tasks.t1.workEpoch
    async function memberSend(seq, callId, message) {
      await h.emitSession({ type: 'tool/call', seq, data: { turn: 1, step: seq, callId, name: 'send_message', arguments: JSON.stringify({ agent: 'lead', message }) } })
    }
    await memberSend(1, 'report-missing', 'Implemented src/a.js; local check passes.')
    assert.equal(h.rec.state.tasks.t1.lastSummary, undefined, 'a tagless reused-session report must not be written')
    await memberSend(2, 'report-wrong-key', reportTag({ epoch, dk: 'EFT-DK:t1:1:1:other' }) + '\nImplemented src/a.js.')
    assert.equal(h.rec.state.tasks.t1.lastSummary, undefined, 'a mismatched dispatchKey tag must not be written')
    await memberSend(3, 'report-wrong-epoch', reportTag({ epoch: epoch + 1 }) + '\nImplemented src/a.js.')
    assert.equal(h.rec.state.tasks.t1.lastSummary, undefined, 'a mismatched epoch tag must not be written')
    assert.ok(h.warnings.some(w => /report capture ignored for reused member session/.test(w)))

    await memberSend(4, 'report-ok', reportTag({ epoch }) + '\nImplemented src/a.js; local check PASS.')
    assert.match(h.rec.state.tasks.t1.lastSummary, /Implemented src\/a\.js/)
    assert.equal(h.rec.state.tasks.t1.lastSummaryEpoch, epoch)
    assert.equal(h.rec.state.dispatches.t1.status, 'acked', 'report capture never marks the dispatch done on its own')
  } finally {
    h.cleanup()
  }
})

test('team.js turn/end report capture applies the same tag gate (matching updates lastSummary; missing tag does not, and triggers no done/auto transition)', async () => {
  for (const variant of ['matching', 'missing']) {
    const text = variant === 'matching'
      ? reportTag({ epoch: 1 }) + '\nImplemented src/a.js; local check PASS.'
      : 'Implemented src/a.js; local check PASS.'
    const events = [
      { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }] } } },
      { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'done' } } },
    ]
    const h = setupTeamHarness()
    try {
      for (const ev of events) await h.emitSession(ev)
      await new Promise(resolve => setTimeout(resolve, 25))
      if (variant === 'matching') {
        assert.match(h.rec.state.tasks.t1.lastSummary, /Implemented src\/a\.js/)
        assert.equal(h.rec.state.tasks.t1.lastSummaryEpoch, 1)
      } else {
        assert.equal(h.rec.state.tasks.t1.lastSummary, undefined)
        assert.ok(h.warnings.some(w => /missing a well-formed \[report/.test(w)))
      }
      assert.equal(h.rec.state.dispatches.t1.status, 'acked', variant + ': capture never completes/acks the dispatch itself')
      assert.equal(h.rec.state.tasks.t1.seenStatus, 'in_progress')
      assert.equal(h.board.find(t => t.id === 't1').status, 'in_progress')
    } finally {
      h.cleanup()
    }
  }
})
