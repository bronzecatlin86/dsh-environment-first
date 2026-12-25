import test from 'node:test'
import assert from 'node:assert/strict'

import { createLedgerStore, applyPlan, applyLedgerEvent, createEmptyLedger } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createRoleRegistry } from '../lib/roles.js'
import {
  INVITE_WINDOW_MS, MAX_INVITES_PER_TASK, activeInvitesForTask, ensurePool, rebuildMemberPool,
} from '../lib/member-pool.js'
import { planCandidateInvites } from '../lib/orchestrator.js'
import { checkTurnLeaseWriteGuard } from '../lib/dispatch.js'

const RECONCILE_ROOT = 'lead-reconcile'
const INVITE_ROOT = 'lead-invite'

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

function writeGuardFor(f, sessionId, toolName = 'write', path = 'src/t1.js') {
  return checkTurnLeaseWriteGuard({
    state: f.rec.state,
    sessionId,
    callId: 'call-reconcile-guard',
    toolName,
    args: { file_path: path },
    root: f.rootPath,
    tasks: f.board,
  })
}

function makeRootAgent(id, rootPath) {
  return {
    id,
    status: 'idle',
    session: { id, header: { origin: 'ui', cwd: rootPath }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    model: { current: () => ({ provider: 'provider-a', model: 'model-a' }) },
    steered: [],
    steer(message) { this.steered.push(message) },
  }
}

function makeSessionAgent(id, parentId, rootPath, { status = 'idle' } = {}) {
  return {
    id,
    status,
    session: { id, header: { origin: 'subagent', parentSession: parentId, cwd: rootPath }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
  }
}

/** Official board double with revision CAS and injectable reassign behavior. */
function makeBoardDouble({ board, calls, hooks }) {
  return {
    listTasks: () => board,
    getTask: async (_a, id) => {
      const task = board.find(t => t.id === id)
      if (!task) throw new Error('not found: ' + id)
      if (typeof hooks.beforeGetTask === 'function') await hooks.beforeGetTask({ task, id })
      // A snapshot copy: later board mutations must not rewrite an already-read snapshot.
      return { ...task }
    },
    async updateTask(_a, req) {
      calls.updateTask.push({ ...req })
      const task = board.find(t => t.id === req.taskId)
      if (!task) throw new Error('not found: ' + req.taskId)
      if (req.action === 'reopen') {
        if (task.revision !== req.expectedRevision) throw Object.assign(new Error('revision conflict'), { code: 'REVISION_CONFLICT' })
        task.status = 'pending'
        task.ownerId = undefined
        task.revision += 1
        return task
      }
      if (req.action !== 'reassign') throw new Error('unsupported action: ' + req.action)
      if (typeof hooks.beforeReassign === 'function') await hooks.beforeReassign({ task, req })
      if (task.revision !== req.expectedRevision) {
        throw Object.assign(new Error('revision conflict: expected ' + req.expectedRevision + ' got ' + task.revision), { code: 'REVISION_CONFLICT' })
      }
      if (hooks.reassignNoBump === true) return { ...task }
      if (req.owner !== undefined && task.status !== 'pending') {
        throw Object.assign(new Error('status conflict: task ' + task.id + ' is ' + task.status), { code: 'STATUS_CONFLICT' })
      }
      task.ownerId = req.owner
      task.status = req.owner === undefined ? 'pending' : 'in_progress'
      task.revision += 1
      const result = { ...task }
      // A concurrent change AFTER the CAS returned but before the confirmation getTask.
      if (typeof hooks.afterReassign === 'function') await hooks.afterReassign({ task, req })
      return result
    },
  }
}

function setupReconcileFixture({ tasks = [{ id: 't1' }], pullClaim = true, extraAgents = [] } = {}) {
  const rootPath = '/ws-reconcile-' + Math.random().toString(36).slice(2)
  const calls = { startActivation: [], sendMessage: [], updateTask: [], interrupt: [] }
  const hooks = { beforeReassign: undefined, afterReassign: undefined, beforeGetTask: undefined, reassignNoBump: false }
  const board = tasks.map(t => ({
    id: t.id, subject: 'Task ' + t.id, description: 'Do ' + t.id,
    status: t.status ?? 'pending', writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'],
    revision: t.revision ?? 1, ready: t.ready ?? true, blockedBy: t.blockedBy ?? [],
    ...(t.ownerId !== undefined ? { ownerId: t.ownerId } : {}),
  }))
  const rootAgent = makeRootAgent(RECONCILE_ROOT, rootPath)
  const memberAgent = makeSessionAgent('member-a', RECONCILE_ROOT, rootPath)
  const extraSessionAgents = extraAgents.map(a => makeSessionAgent(a.sessionId, RECONCILE_ROOT, rootPath))
  const activated = []
  const liveAgents = () => [rootAgent, memberAgent, ...extraSessionAgents, ...activated]
  const ctx = {
    get() { return undefined },
    workingDirectory: { defaultDirectory: rootPath, get: () => rootPath, async ensure() { return rootPath } },
    agents: { get: id => liveAgents().find(a => a.id === id), list: () => liveAgents() },
    subagents: {
      rootOf: () => rootAgent,
      maxActiveSubagents: 20,
      async startActivation(req) {
        calls.startActivation.push(req)
        const child = makeSessionAgent(req.childId, RECONCILE_ROOT, rootPath)
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_root, childId, content) {
        calls.sendMessage.push({ childId, text: content?.[0]?.text })
      },
      interrupt(id, authority) { calls.interrupt.push({ id, authority }) },
    },
    agentTeams: makeBoardDouble({ board, calls, hooks }),
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }
  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(RECONCILE_ROOT, rootPath)
  for (const t of tasks) {
    applyPlan(rec.state, {
      taskId: t.id, mode: 'manual', criteria: [{ id: 'c1', description: 'feature works' }],
      writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'], role: t.role ?? 'builder',
      subjectSnapshot: 'Task ' + t.id, descriptionSnapshot: 'Do ' + t.id, taskStatus: t.status ?? 'pending',
    })
  }
  applyLedgerEvent(rec.state, { type: 'pool_config', pullClaim })
  for (const a of extraAgents) {
    applyLedgerEvent(rec.state, { type: 'member_role', sessionId: a.sessionId, role: a.role ?? 'builder', memberId: a.memberId })
  }
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  const agentBySession = Object.fromEntries([memberAgent, ...extraSessionAgents].map(a => [a.id, a]))
  return { tool, ledgerStore, rec, roles, board, rootAgent, memberAgent, agentBySession, calls, hooks, activated, rootPath, ctx }
}

/** Re-create what a claim committed locally before its board reassign could not be confirmed. */
function addClaimSession(f, { taskId = 't1', sessionId = 'member-a', memberId = 'builder-1', role = 'builder' } = {}) {
  const state = f.rec.state
  applyLedgerEvent(state, { type: 'member_role', sessionId, role, taskId: 'older-task', memberId, cancelled: false })
  const prevMemberRecord = structuredClone(state.members[sessionId])
  applyLedgerEvent(state, { type: 'member_role', sessionId, role, taskId, memberId, claimOnly: true })
  applyLedgerEvent(state, { type: 'pool_member', memberId, role })
  return { prevMemberRecord }
}

function setReservation(f, {
  taskId = 't1', sessionId = 'member-a', memberId = 'builder-1', role = 'builder', expectedRevision = 1,
  prevBoard = { ownerId: undefined, status: 'pending', revision: 1 }, status = 'reconciling',
  briefId = 'brief-reconcile-1', workEpoch = 1, casRevision, casResultRevision, prevMemberRecord,
} = {}) {
  const state = f.rec.state
  const base = {
    type: 'pool_reservation', taskId, sessionId, memberId, role, expectedRevision,
    prevMemberRecord: prevMemberRecord ?? structuredClone(state.members[sessionId]),
    prevBoard, status: 'reserving', briefId, workEpoch,
    writeScopes: ['src/' + taskId + '.js'], createdAt: Date.now(),
  }
  assert.equal(applyLedgerEvent(state, base), true, 'reserving creation must be a valid ledger event')
  if (status !== 'reserving') {
    const move = { type: 'pool_reservation', taskId, status }
    if (casRevision !== undefined) move.casRevision = casRevision
    if (casResultRevision !== undefined) move.casResultRevision = casResultRevision
    assert.equal(applyLedgerEvent(state, move), true, 'transition to ' + status + ' must be a valid ledger event')
  }
}

// ---------------------------------------------------------------------------
// M2b reconciliation
// ---------------------------------------------------------------------------

test('reconcile is Lead-only and refuses unknown/member callers without side effects', async () => {
  const f = setupReconcileFixture()
  try {
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reconciling', prevMemberRecord })
    const ledgerBefore = JSON.stringify(f.rec.state)
    const boardBefore = JSON.stringify(f.board)
    const denied = await f.tool.execute({ action: 'reconcile', taskId: 't1' }, execFor(f.memberAgent))
    assert.match(denied.text, /action "reconcile" is restricted to the Team Lead/)
    assert.equal(JSON.stringify(f.rec.state), ledgerBefore)
    assert.equal(JSON.stringify(f.board), boardBefore)
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.startActivation, [])
    const none = await f.tool.execute({ action: 'reconcile', taskId: 'does-not-exist' }, execFor(f.rootAgent))
    assert.match(none.text, /No claim reservation exists for task does-not-exist/)
    assert.equal(JSON.stringify(f.rec.state), ledgerBefore)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile: a late claim reassign now visible on the latest snapshot writes the formal lease, commits the reservation and unfreezes writes', async () => {
  const f = setupReconcileFixture()
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-a'
    f.board[0].revision = 2
    const { prevMemberRecord } = addClaimSession(f)
    // No casRevision was recorded (transport failure): expectedRevision 1 + the single reassign = 2.
    setReservation(f, { status: 'reconciling', prevMemberRecord, expectedRevision: 1 })
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /^team_orchestrate reconcile/)
    assert.match(res.text, /t1 \[reconciling -> committed\]: formal lease written/)
    assert.equal(f.board[0].revision, 2)
    assert.deepEqual(f.calls.updateTask, [], 'reconcile must not touch the official board on this branch')
    const reservation = f.rec.state.pool.reservations.t1
    assert.equal(reservation.status, 'committed')
    assert.match(reservation.reconcileReason, /formal lease written/)
    const lease = f.rec.state.dispatches.t1
    assert.equal(lease.status, 'acked')
    assert.equal(lease.workEpoch, 1)
    assert.equal(lease.attempt, 1)
    assert.match(lease.dispatchKey, /^EFT-DK:t1:1:1:[0-9a-f]{8}$/)
    assert.equal(lease.briefId, 'brief-reconcile-1')
    assert.equal(lease.claimReservation, true)
    assert.equal(lease.claimedBy, 'member-a')
    assert.deepEqual(lease.writeScopes, ['src/t1.js'])
    assert.equal(reservation.dispatchKey, lease.dispatchKey)
    assert.equal(reservation.executionSessionId, lease.sessionId)
    assert.equal(reservation.casRevision, 2)
    assert.notEqual(lease.sessionId, 'member-a', 'the claiming session never owns the execution lease')

    const childId = lease.sessionId
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.startActivation[0].childId, childId)
    assert.equal(f.calls.startActivation[0].parent, f.rootAgent)
    assert.equal(f.calls.sendMessage.length, 1)
    assert.equal(f.calls.sendMessage[0].childId, childId)
    const brief = f.calls.sendMessage[0].text
    assert.ok(brief.includes('[EFT-DISPATCH ' + lease.dispatchKey + ']'))
    assert.ok(brief.includes('[brief-id:brief-reconcile-1]'))
    assert.ok(brief.includes('[report taskId=t1 dispatchKey=' + lease.dispatchKey + ' epoch=1]'))

    // Claim session still holds no write right; the briefed execution session does.
    assert.match(String(writeGuardFor(f, 'member-a')), /claim\/invitation session holds no formal execution lease/)
    assert.equal(writeGuardFor(f, childId), undefined)
    assert.match(String(writeGuardFor(f, childId, 'write', 'src/other.js')), /outside the formal claim lease writeScopes \(src\/t1\.js\)/)

    // Reconciling again is idempotent: committed reservations are skipped, no duplicate dispatch/brief.
    const again = await f.tool.execute({ action: 'reconcile', taskId: 't1' }, execFor(f.rootAgent))
    assert.match(again.text, /t1: already committed; nothing to reconcile/)
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.sendMessage.length, 1)
    assert.equal(f.calls.updateTask.length, 0)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile: recorded casRevision must equal the current official revision; a mismatching one stays awaiting-replan with no lease', async () => {
  const f = setupReconcileFixture()
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-a'
    f.board[0].revision = 3
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reconciling', prevMemberRecord, casRevision: 2 })
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /awaiting-replan/)
    assert.match(res.text, /official revision 3 does not confirm the claim reassign result revision 2/)
    assert.equal(f.rec.state.pool.reservations.t1.status, 'awaiting-replan')
    assert.equal(f.rec.state.dispatches.t1, undefined, 'no formal lease when the revision barrier fails')
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.deepEqual(f.calls.updateTask, [])
    assert.equal(f.rec.state.members['member-a'].claimOnly, true)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile: owner is the reserving session but the plan workEpoch changed -> awaiting-replan, no lease and no redispatch', async () => {
  const f = setupReconcileFixture()
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-a'
    f.board[0].revision = 2
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reconciling', prevMemberRecord, casRevision: 2 })
    applyLedgerEvent(f.rec.state, { type: 'epoch', taskId: 't1', reason: 'official-owner-change' })
    assert.equal(f.rec.state.tasks.t1.workEpoch, 2)
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /awaiting-replan/)
    assert.match(res.text, /plan workEpoch changed \(reservation 1 -> 2\)/)
    const reservation = f.rec.state.pool.reservations.t1
    assert.equal(reservation.status, 'awaiting-replan')
    assert.equal(reservation.planEpochBefore, 1)
    assert.equal(reservation.planEpochAfter, 2)
    assert.equal(f.rec.state.dispatches.t1, undefined, 'an invalidated plan never gets a formal lease')
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.deepEqual(f.calls.updateTask, [])
    assert.equal(f.board[0].ownerId, 'member-a')
    assert.equal(f.board[0].status, 'in_progress')
    assert.match(String(writeGuardFor(f, 'member-a')), /claim reservation for task t1 is unreconciled \(awaiting-replan\)/)

    const again = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(again.text, /t1 \[awaiting-replan -> awaiting-replan\]/)
    assert.equal(f.rec.state.dispatches.t1, undefined)
    assert.deepEqual(f.calls.startActivation, [])
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile: an official owner that is a third party keeps the reservation frozen with no board change, lease or redispatch', async () => {
  const f = setupReconcileFixture()
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-third-party'
    f.board[0].revision = 4
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'frozen', prevMemberRecord, casRevision: 2 })
    const boardBefore = JSON.stringify(f.board)
    const ledgerSeq = f.rec.state.seq
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /t1 \[frozen -> frozen\]/)
    assert.match(res.text, /third party/)
    assert.equal(f.rec.state.pool.reservations.t1.status, 'frozen')
    assert.equal(JSON.stringify(f.board), boardBefore)
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.equal(f.rec.state.dispatches.t1, undefined)
    assert.ok(f.rec.state.seq > ledgerSeq, 'the frozen decision and reason are recorded for audit')
    assert.match(f.rec.state.pool.reservations.t1.reconcileReason, /third party/)
    assert.equal(f.rec.state.members['member-a'].claimOnly, true)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile: owner and revision still equal prevBoard is treated as a late in-flight reassign; frozen (reconciling), no cleanup', async () => {
  const f = setupReconcileFixture()
  try {
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reserving', prevMemberRecord, prevBoard: { ownerId: undefined, status: 'pending', revision: 1 }, expectedRevision: 1 })
    const boardBefore = JSON.stringify(f.board)
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /t1 \[reserving -> reconciling\]/)
    assert.match(res.text, /may still be in flight/)
    assert.equal(f.rec.state.pool.reservations.t1.status, 'reconciling')
    assert.ok(f.rec.state.pool.reservations.t1 !== undefined, 'the reservation is never deleted on this branch')
    assert.equal(JSON.stringify(f.board), boardBefore)
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.equal(f.rec.state.dispatches.t1, undefined)
    assert.equal(f.rec.state.members['member-a'].claimOnly, true, 'member role is not rolled back while in flight')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile rollback: only CAS success + revision advance + matching confirmation re-read releases ownership and the reservation', async () => {
  const f = setupReconcileFixture()
  try {
    // Board moved on (revision 3) while still unowned; this is the "latest snapshot says roll back" branch.
    f.board[0].revision = 3
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'frozen', prevMemberRecord, prevBoard: { ownerId: undefined, status: 'pending', revision: 1 } })
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /t1 \[frozen -> rolled_back\]/)
    assert.match(res.text, /rollback CAS advanced revision 3 -> 4/)
    assert.equal(f.calls.updateTask.length, 1)
    assert.equal(f.calls.updateTask[0].taskId, 't1')
    assert.equal(f.calls.updateTask[0].action, 'reassign')
    assert.equal(f.calls.updateTask[0].expectedRevision, 3)
    assert.equal(f.calls.updateTask[0].owner, undefined, 'originally unowned task is released with owner undefined')
    assert.equal(f.board[0].ownerId, undefined)
    assert.equal(f.board[0].status, 'pending')
    assert.equal(f.board[0].revision, 4)
    const reservation = f.rec.state.pool.reservations.t1
    assert.equal(reservation.status, 'rolled_back')
    assert.match(reservation.rollbackReason, /rollback CAS advanced revision 3 -> 4/)
    assert.equal(reservation.reconcileReason, 'reconcile rollback released the reservation')
    assert.deepEqual(f.rec.state.members['member-a'], prevMemberRecord, 'member_role is restored to the pre-claim snapshot')
    assert.equal(f.rec.state.members['member-a'].claimOnly, undefined)
    assert.equal(f.rec.state.dispatches.t1, undefined)
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.equal(writeGuardFor(f, 'member-a'), undefined, 'the unreconciled freeze is lifted after the release')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile rollback: a CAS conflict, a non-advancing same-owner reassign, and a concurrent change before re-read all keep the reservation frozen', async () => {
  const conflict = setupReconcileFixture()
  try {
    conflict.board[0].revision = 3
    const { prevMemberRecord } = addClaimSession(conflict)
    setReservation(conflict, { status: 'frozen', prevMemberRecord })
    conflict.hooks.beforeReassign = async () => {
      throw Object.assign(new Error('revision conflict: expected 3 got 4'), { code: 'REVISION_CONFLICT' })
    }
    const res = await conflict.tool.execute({ action: 'reconcile' }, execFor(conflict.rootAgent))
    assert.match(res.text, /t1 \[frozen -> frozen\]/)
    assert.match(res.text, /rollback reassign failed/)
    assert.equal(conflict.rec.state.pool.reservations.t1.status, 'frozen')
    assert.equal(conflict.rec.state.dispatches.t1, undefined)
    assert.equal(conflict.rec.state.members['member-a'].claimOnly, true, 'member_role is not released on conflict')
  } finally {
    conflict.tool.autoController.dispose()
  }

  const noBump = setupReconcileFixture()
  try {
    noBump.board[0].revision = 3
    noBump.hooks.reassignNoBump = true
    const { prevMemberRecord } = addClaimSession(noBump)
    setReservation(noBump, { status: 'frozen', prevMemberRecord })
    const res = await noBump.tool.execute({ action: 'reconcile' }, execFor(noBump.rootAgent))
    assert.match(res.text, /t1 \[frozen -> frozen\]/)
    assert.match(res.text, /did not advance the official revision \(3 -> 3\)/)
    assert.equal(noBump.rec.state.pool.reservations.t1.status, 'frozen')
    assert.equal(noBump.calls.updateTask.length, 1)
    assert.equal(noBump.rec.state.members['member-a'].claimOnly, true)
    assert.equal(noBump.rec.state.dispatches.t1, undefined)
  } finally {
    noBump.tool.autoController.dispose()
  }

  const concurrent = setupReconcileFixture()
  try {
    concurrent.board[0].revision = 3
    concurrent.hooks.afterReassign = async ({ task }) => { task.revision += 1 }
    const { prevMemberRecord } = addClaimSession(concurrent)
    setReservation(concurrent, { status: 'frozen', prevMemberRecord })
    const res = await concurrent.tool.execute({ action: 'reconcile' }, execFor(concurrent.rootAgent))
    assert.match(res.text, /t1 \[frozen -> frozen\]/)
    assert.match(res.text, /concurrent change detected, kept frozen \(no release\)/)
    assert.equal(concurrent.rec.state.pool.reservations.t1.status, 'frozen')
    assert.equal(concurrent.calls.updateTask.length, 1)
    assert.equal(concurrent.rec.state.members['member-a'].claimOnly, true, 'member_role is not released after a concurrent change')
    assert.equal(concurrent.rec.state.dispatches.t1, undefined)
    assert.equal(concurrent.board[0].revision, 5)
  } finally {
    concurrent.tool.autoController.dispose()
  }
})

test('reconcile closes completed and deleted tasks without a new lease, and keeps unknown statuses frozen', async () => {
  for (const [status, expected, pattern] of [
    ['completed', 'rolled_back', /official task completed/],
    ['deleted', 'rolled_back', /official task deleted/],
    ['archived', 'frozen', /unknown states stay frozen/],
  ]) {
    const f = setupReconcileFixture({ tasks: [{ id: 't1', status }] })
    try {
      f.board[0].revision = 4
      const { prevMemberRecord } = addClaimSession(f)
      setReservation(f, { status: 'reconciling', prevMemberRecord, casRevision: 4 })
      const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
      assert.match(res.text, pattern)
      assert.equal(f.rec.state.pool.reservations.t1.status, expected, status + ' must end as ' + expected)
      assert.equal(f.rec.state.dispatches.t1, undefined, status + ' never gets a new lease')
      assert.deepEqual(f.calls.startActivation, [])
      assert.deepEqual(f.calls.sendMessage, [])
      assert.deepEqual(f.calls.updateTask, [])
      if (expected === 'rolled_back') {
        assert.deepEqual(f.rec.state.members['member-a'], prevMemberRecord)
        assert.equal(f.rec.state.members['member-a'].claimOnly, undefined)
      } else {
        assert.equal(f.rec.state.members['member-a'].claimOnly, true)
      }
    } finally {
      f.tool.autoController.dispose()
    }
  }
})

test('reconcile still recovers a pending reservation after pullClaim is switched off', async () => {
  const f = setupReconcileFixture()
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-a'
    f.board[0].revision = 2
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reconciling', prevMemberRecord, casRevision: 2 })
    applyLedgerEvent(f.rec.state, { type: 'pool_config', pullClaim: false })
    assert.equal(f.rec.state.pool.config.pullClaim, false)
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /t1 \[reconciling -> committed\]: formal lease written/)
    assert.equal(f.rec.state.pool.reservations.t1.status, 'committed')
    assert.equal(f.rec.state.dispatches.t1.status, 'acked')
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.sendMessage.length, 1)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile accepts a recorded casResultRevision (reassign succeeded, board re-read had failed) as the result revision', async () => {
  const f = setupReconcileFixture()
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-a'
    f.board[0].revision = 2
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reconciling', prevMemberRecord, casResultRevision: 2 })
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /t1 \[reconciling -> committed\]: formal lease written/)
    assert.equal(f.rec.state.pool.reservations.t1.status, 'committed')
    assert.equal(f.rec.state.pool.reservations.t1.casRevision, 2)
    assert.equal(f.rec.state.dispatches.t1.status, 'acked')
    assert.deepEqual(f.calls.updateTask, [])
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.sendMessage.length, 1)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile runs in the same per-root mutex as claim: a concurrent claim cannot interleave', async () => {
  const f = setupReconcileFixture({
    tasks: [{ id: 't1' }, { id: 't2' }],
    extraAgents: [{ sessionId: 'member-b', memberId: 'builder-2', role: 'builder' }],
  })
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-a'
    f.board[0].revision = 2
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reconciling', prevMemberRecord, expectedRevision: 1 })
    const events = []
    let releaseRead
    const readGate = new Promise(resolve => { releaseRead = resolve })
    let readEntered
    const entered = new Promise(resolve => { readEntered = resolve })
    f.hooks.beforeGetTask = async ({ id }) => {
      if (id !== 't1') return
      events.push('reconcile:getTask:start')
      readEntered()
      await readGate
      events.push('reconcile:getTask:end')
    }
    f.hooks.beforeReassign = async ({ req }) => { events.push('claim:reassign:' + req.taskId) }
    const reconcilePromise = f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    await entered
    const claimPromise = f.tool.execute({ action: 'claim', taskId: 't2', expectedRevision: 1 }, execFor(f.agentBySession['member-b']))
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(!events.includes('claim:reassign:t2'), 'the claim waits for the reconcile critical section')
    assert.equal(f.calls.updateTask.length, 0, 'no claim board mutation while reconcile holds the lock')
    releaseRead()
    const [reconcileRes, claimRes] = await Promise.all([reconcilePromise, claimPromise])
    assert.match(reconcileRes.text, /t1 \[reconciling -> committed\]/)
    assert.match(claimRes.text, /^Claim accepted for task t2/)
    assert.deepEqual(events, ['reconcile:getTask:start', 'reconcile:getTask:end', 'claim:reassign:t2'])
    assert.equal(f.calls.updateTask.length, 1)
    assert.equal(f.calls.updateTask[0].taskId, 't2')
    assert.equal(f.rec.state.pool.reservations.t1.status, 'committed')
    assert.equal(f.rec.state.pool.reservations.t2.status, 'committed')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reconcile re-confirms the ledger plan after the async execution spawn: a plan change in that window yields awaiting-replan without a lease or brief', async () => {
  const f = setupReconcileFixture()
  try {
    f.board[0].status = 'in_progress'
    f.board[0].ownerId = 'member-a'
    f.board[0].revision = 2
    const { prevMemberRecord } = addClaimSession(f)
    setReservation(f, { status: 'reconciling', prevMemberRecord, expectedRevision: 1 })
    const original = f.ctx.subagents.startActivation
    f.ctx.subagents.startActivation = async (req) => {
      applyLedgerEvent(f.rec.state, { type: 'epoch', taskId: 't1', reason: 'lead-retry' })
      return original(req)
    }
    const res = await f.tool.execute({ action: 'reconcile' }, execFor(f.rootAgent))
    assert.match(res.text, /t1 \[reconciling -> awaiting-replan\]/)
    assert.match(res.text, /plan no longer confirmed while preparing the reconciled lease \(plan workEpoch changed \(reservation 1 -> 2\)\)/)
    assert.equal(f.rec.state.pool.reservations.t1.status, 'awaiting-replan')
    assert.equal(f.rec.state.pool.reservations.t1.planEpochAfter, 2)
    assert.equal(f.rec.state.dispatches.t1, undefined, 'no formal lease for a plan invalidated during the spawn window')
    assert.deepEqual(f.calls.sendMessage, [], 'the stale execution session never receives a brief')
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.rec.state.members['member-a'].claimOnly, true)
    assert.match(String(writeGuardFor(f, 'member-a')), /claim reservation for task t1 is unreconciled \(awaiting-replan\)/)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('rebuildMemberPool keeps claim/invitation-only sessions out of execution history: they never become the reusable lastSessionId', () => {
  const state = createEmptyLedger('invite-rebuild')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }], writeScopes: ['src/t1.js'] })
  applyLedgerEvent(state, { type: 'pool_member', memberId: 'builder-1', role: 'builder' })
  applyLedgerEvent(state, { type: 'member_role', sessionId: 'exec-1', role: 'builder', taskId: 't0', memberId: 'builder-1' })
  applyLedgerEvent(state, { type: 'member_role', sessionId: 'invite-1', role: 'builder', taskId: 't1', memberId: 'builder-1', claimOnly: true })
  applyLedgerEvent(state, { type: 'member_role', sessionId: 'claim-1', role: 'builder', taskId: 't1', memberId: 'builder-1', claimOnly: true })
  state.pool.members['builder-1'].lastSessionId = 'claim-1'
  state.pool.members['builder-1'].sessionIds = ['claim-1']
  rebuildMemberPool(state)
  assert.equal(state.pool.members['builder-1'].lastSessionId, 'exec-1', 'only real execution sessions are reusable execution history')
  assert.deepEqual(state.pool.members['builder-1'].sessionIds, ['exec-1'])
  assert.equal(state.pool.members['builder-1'].taskCount, 1)
})

// ---------------------------------------------------------------------------
// M2b candidate invitations
// ---------------------------------------------------------------------------

function setupInviteFixture({
  tasks = [{ id: 't1', subject: 'Build login UI' }],
  members = [
    { id: 'builder-1', role: 'builder', domainTags: ['ui'] },
    { id: 'builder-2', role: 'builder', domainTags: ['api'] },
    { id: 'builder-3', role: 'builder', domainTags: ['ui'] },
  ],
  pullClaim = true,
  claimants = [],
  claimOnlySessions = [],
  leases = [],
} = {}) {
  const rootPath = '/ws-invite-' + Math.random().toString(36).slice(2)
  const calls = { startActivation: [], sendMessage: [], updateTask: [], interrupt: [] }
  const board = tasks.map(t => ({
    id: t.id, subject: t.subject ?? ('Task ' + t.id), description: 'Do ' + t.id,
    status: t.status ?? 'pending', writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'],
    revision: t.revision ?? 1, ready: t.ready ?? true, blockedBy: t.blockedBy ?? [],
    ...(t.ownerId !== undefined ? { ownerId: t.ownerId } : {}),
  }))
  const rootAgent = makeRootAgent(INVITE_ROOT, rootPath)
  const extraAgents = [
    ...claimants.map(c => makeSessionAgent(c.sessionId, INVITE_ROOT, rootPath)),
    ...claimOnlySessions.map(c => makeSessionAgent(c.sessionId, INVITE_ROOT, rootPath)),
  ]
  const activated = []
  const liveAgents = () => [rootAgent, ...extraAgents, ...activated]
  const hooks = { beforeReassign: undefined, afterReassign: undefined, reassignNoBump: false }
  const ctx = {
    get() { return undefined },
    workingDirectory: { defaultDirectory: rootPath, get: () => rootPath, async ensure() { return rootPath } },
    agents: { get: id => liveAgents().find(a => a.id === id), list: () => liveAgents() },
    subagents: {
      rootOf: () => rootAgent,
      maxActiveSubagents: 20,
      async startActivation(req) {
        calls.startActivation.push(req)
        const child = makeSessionAgent(req.childId, INVITE_ROOT, rootPath)
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_root, childId, content) {
        calls.sendMessage.push({ childId, text: content?.[0]?.text })
      },
      interrupt(id, authority) { calls.interrupt.push({ id, authority }) },
    },
    agentTeams: makeBoardDouble({ board, calls, hooks }),
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }
  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(INVITE_ROOT, rootPath)
  for (const t of tasks) {
    applyPlan(rec.state, {
      taskId: t.id, mode: 'manual', criteria: [{ id: 'c1', description: 'feature works' }],
      writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'], role: t.role ?? 'builder',
      domainTags: t.domainTags ?? ['ui'],
      subjectSnapshot: String(t.subject ?? ('Task ' + t.id)), descriptionSnapshot: 'Do ' + t.id, taskStatus: t.status ?? 'pending',
    })
  }
  applyLedgerEvent(rec.state, { type: 'pool_config', pullClaim })
  for (const m of members) {
    applyLedgerEvent(rec.state, { type: 'pool_member', memberId: m.id, role: m.role, domainTags: m.domainTags ?? [], taskCount: 0 })
  }
  for (const c of claimants) {
    applyLedgerEvent(rec.state, { type: 'member_role', sessionId: c.sessionId, role: c.role ?? 'builder', taskId: c.taskId ?? 't1', memberId: c.memberId })
  }
  for (const c of claimOnlySessions) {
    applyLedgerEvent(rec.state, { type: 'member_role', sessionId: c.sessionId, role: c.role ?? 'builder', taskId: c.taskId ?? 't0', memberId: c.memberId, claimOnly: true })
    applyLedgerEvent(rec.state, { type: 'pool_member', memberId: c.memberId, role: c.role ?? 'builder', lastSessionId: c.sessionId })
  }
  for (const l of leases) {
    applyLedgerEvent(rec.state, {
      type: 'dispatch_lease', taskId: l.taskId, status: l.status ?? 'acked', sessionId: l.sessionId ?? 'worker-x',
      role: l.role ?? 'builder', ...(l.memberId !== undefined ? { memberId: l.memberId } : {}),
      dispatchKey: l.dispatchKey ?? 'EFT-DK:' + l.taskId + ':1:1:abcdef12', workEpoch: 1,
      writeScopes: l.writeScopes ?? ['src/' + l.taskId + '.js'], leaseExpiresAt: Date.now() + 60_000,
    })
  }
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  const memberBySession = Object.fromEntries(extraAgents.map(a => [a.id, a]))
  return { tool, ledgerStore, rec, roles, board, rootAgent, extraAgents, memberBySession, calls, activated, rootPath, ctx }
}

function inviteMessages(f) {
  return f.calls.sendMessage.filter(m => typeof m.text === 'string' && m.text.includes('[EFT-INVITE '))
}

test('advance with pullClaim=true invites at most two idle matching members with advisory text and no board/lease/write change', async () => {
  const f = setupInviteFixture()
  try {
    const boardBefore = JSON.stringify(f.board)
    const res = await f.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(f.rootAgent))
    const invites = inviteMessages(f)
    assert.equal(invites.length, 2, 'at most two invitations per task and pass: ' + JSON.stringify(f.calls.sendMessage))
    assert.equal(invites.length, MAX_INVITES_PER_TASK)
    assert.match(res.text, /- Invited builder-1 for t1 \(invitation session [0-9a-f]{8}, expires at \d+; advisory only — no lease, no write grant, board unchanged\)/)
    assert.match(res.text, /- Invited builder-3 for t1/)
    assert.ok(!res.text.includes('Invited builder-2'), 'domainTags affinity ranks the ui-tagged member ahead of the api-tagged one')
    for (const m of invites) {
      assert.ok(m.text.includes('[EFT-INVITE task=t1 revision=1 expiresAt='))
      assert.ok(m.text.includes('Build login UI'), 'invitation carries a short subject excerpt')
      assert.ok(m.text.includes('team_orchestrate(action:"claim", taskId:"t1", expectedRevision:1)'))
      assert.ok(m.text.includes('NO write permission'))
      assert.ok(!m.text.includes('[EFT-DISPATCH '), 'an invitation is not a dispatch brief')
      assert.ok(!m.text.includes('[report taskId='), 'an invitation never imposes the execution report contract')
    }
    assert.equal(JSON.stringify(f.board), boardBefore, 'the official board is untouched')
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.rec.state.dispatches, {}, 'no dispatch lease is created')
    assert.deepEqual(f.rec.state.pool.reservations, {}, 'no claim reservation is created')
    const invitesState = f.rec.state.pool.invites.t1
    assert.deepEqual(Object.keys(invitesState).sort(), ['builder-1', 'builder-3'])
    for (const inv of Object.values(invitesState)) {
      assert.equal(inv.boardRevision, 1)
      assert.equal(inv.expiresAt - inv.invitedAt, INVITE_WINDOW_MS)
      assert.equal(inv.role, 'builder')
      assert.equal(f.rec.state.members[inv.sessionId].claimOnly, true, 'the invitation session is claim/invite-only')
      assert.equal(f.rec.state.members[inv.sessionId].role, 'builder')
    }
    // Invitation-session activations carry the invite label; no dispatch activation happened.
    assert.equal(f.calls.startActivation.length, 2)
    for (const act of f.calls.startActivation) {
      assert.match(act.label, /^invite-builder-/)
      assert.match(act.prompt[0].text, /^You are a teammate in an Environment First Team\. Stand by/)
    }
    // The invitation does not rewrite the logical member's execution history.
    assert.equal(f.rec.state.pool.members['builder-1'].lastSessionId, undefined)
    assert.equal(f.rec.state.pool.members['builder-1'].taskCount, 0)
    // Invitation sessions hold no write permission (M1b/M2a write guards cover them).
    for (const inv of Object.values(invitesState)) {
      assert.match(String(writeGuardFor(f, inv.sessionId)), /claim\/invitation session holds no formal execution lease/)
    }
    assert.equal(writeGuardFor(f, 'builder-1'), undefined, 'the pool member id is not a session id and grants nothing')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('candidate invitations are deduped per task+member, capped by the 60s window, and expiry lets other members be invited', async () => {
  const f = setupInviteFixture()
  try {
    await f.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(f.rootAgent))
    assert.equal(inviteMessages(f).length, 2)
    assert.equal(f.calls.startActivation.length, 2)
    // Same task, next advance round while the two invitations are still active: no repeats and no third invite.
    const second = await f.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(f.rootAgent))
    assert.equal(inviteMessages(f).length, 2)
    assert.equal(f.calls.startActivation.length, 2)
    assert.ok(!/- Invited /.test(second.text))
    assert.deepEqual(Object.keys(f.rec.state.pool.invites.t1).sort(), ['builder-1', 'builder-3'])

    // Let both invitations expire: the records stay for dedupe/audit but are no longer active.
    const expiredAt = Date.now() - 1
    f.rec.state.pool.invites.t1['builder-1'].expiresAt = expiredAt
    f.rec.state.pool.invites.t1['builder-3'].expiresAt = expiredAt
    assert.equal(activeInvitesForTask(f.rec.state, 't1').length, 0)
    const third = await f.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(f.rootAgent))
    const freshInvites = inviteMessages(f).slice(2)
    assert.equal(freshInvites.length, 1, 'only the member never invited before is invited after expiry')
    assert.match(freshInvites[0].text, /^\[EFT-INVITE task=t1 revision=1 expiresAt=/)
    assert.match(third.text, /- Invited builder-2 for t1/)
    assert.deepEqual(Object.keys(f.rec.state.pool.invites.t1).sort(), ['builder-1', 'builder-2', 'builder-3'])
    assert.equal(f.calls.startActivation.length, 3)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('pullClaim=false sends no invitations and leaves no invite state; default stays false', async () => {
  const f = setupInviteFixture({ pullClaim: false })
  try {
    const res = await f.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(f.rootAgent))
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.deepEqual(f.rec.state.pool.invites, {})
    assert.ok(!res.text.includes('Invited'))
    const fresh = createEmptyLedger('invite-defaults')
    const pool = ensurePool(fresh)
    assert.deepEqual(pool.config, { reuseSession: false, pullClaim: false, peerCoord: false, autoScale: false })
    assert.deepEqual(pool.invites, {})
    assert.ok(Object.values(f.rec.state.members).every(m => m.claimOnly !== true), 'no invitation session is registered when invitations are off')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('no invitation when no idle matching member exists, when the task has an active dispatch, or when the task is selected by this advance', async () => {
  // No idle member: the only builder holds another non-terminal lease.
  const busy = setupInviteFixture({
    tasks: [
      { id: 't1', subject: 'Build login UI' },
      { id: 't0', status: 'in_progress', ownerId: 'worker-x', writeScopes: ['src/t0.js'] },
    ],
    members: [{ id: 'builder-1', role: 'builder', domainTags: ['ui'] }],
    leases: [{ taskId: 't0', memberId: 'builder-1', sessionId: 'worker-x', writeScopes: ['src/t0.js'] }],
  })
  try {
    const res = await busy.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(busy.rootAgent))
    assert.deepEqual(busy.calls.startActivation, [])
    assert.deepEqual(inviteMessages(busy), [])
    assert.deepEqual(busy.rec.state.pool.invites, {})
    assert.ok(!/Invited /.test(res.text))
  } finally {
    busy.tool.autoController.dispose()
  }

  // Active dispatch on the task itself: checkTaskDispatchable rejects it, so no invitation.
  const dispatched = setupInviteFixture({
    tasks: [{ id: 't1', status: 'in_progress', ownerId: 'worker-x', subject: 'Build login UI' }],
    members: [{ id: 'builder-1', role: 'builder', domainTags: ['ui'] }],
    leases: [{ taskId: 't1', memberId: 'builder-1', sessionId: 'worker-x', writeScopes: ['src/t1.js'] }],
  })
  try {
    await dispatched.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(dispatched.rootAgent))
    assert.deepEqual(dispatched.calls.startActivation, [])
    assert.deepEqual(inviteMessages(dispatched), [])
    assert.deepEqual(dispatched.rec.state.pool.invites, {})
  } finally {
    dispatched.tool.autoController.dispose()
  }

  // Advance has priority: the task this advance dispatches is not invited.
  const selected = setupInviteFixture({ members: [{ id: 'builder-1', role: 'builder', domainTags: ['ui'] }] })
  try {
    const res = await selected.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(selected.rootAgent))
    assert.match(res.text, /- Started t1/)
    assert.equal(selected.calls.startActivation.length, 1)
    assert.match(selected.calls.startActivation[0].label, /^builder-/)
    assert.equal(inviteMessages(selected).length, 0)
    assert.deepEqual(selected.rec.state.pool.invites, {})
    assert.equal(selected.rec.state.dispatches.t1.claimReservation, undefined)
    assert.ok(selected.calls.sendMessage[0].text.includes('[EFT-DISPATCH '))
  } finally {
    selected.tool.autoController.dispose()
  }
})

test('expired invitations never block a claim by another member or a normal advance dispatch', async () => {
  // Claim by a member that was never invited, while invitations exist/expire.
  const f = setupInviteFixture({
    claimants: [{ sessionId: 'member-c', role: 'builder', memberId: 'builder-4' }],
  })
  try {
    await f.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(f.rootAgent))
    assert.equal(inviteMessages(f).length, 2)
    // Expire the recorded invitations (expiry only makes them inert; claim re-checks every condition itself).
    for (const inv of Object.values(f.rec.state.pool.invites.t1)) inv.expiresAt = Date.now() - 1
    const claim = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-c']))
    assert.match(claim.text, /^Claim accepted for task t1/)
    assert.equal(f.board[0].ownerId, 'member-c')
    assert.equal(f.rec.state.pool.reservations.t1.status, 'committed')
    assert.ok(f.rec.state.pool.invites.t1['builder-1'] !== undefined, 'expiry does not delete the dedupe/audit record')
  } finally {
    f.tool.autoController.dispose()
  }

  // A normal advance still dispatches the invited (now expired) task: invitations never block scheduling.
  const g = setupInviteFixture({ members: [{ id: 'builder-1', role: 'builder', domainTags: ['ui'] }] })
  try {
    await g.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(g.rootAgent))
    for (const inv of Object.values(g.rec.state.pool.invites.t1)) inv.expiresAt = Date.now() - 1
    const res = await g.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(g.rootAgent))
    assert.match(res.text, /- Started t1/)
    assert.equal(g.rec.state.dispatches.t1.status, 'acked')
    assert.equal(inviteMessages(g).length, 1, 'no new invitation is sent on the dispatch pass')
  } finally {
    g.tool.autoController.dispose()
  }
})

test('an existing live idle claim/invitation session is reused for invitations; a non-claim session is never used', async () => {
  const f = setupInviteFixture({
    members: [{ id: 'builder-1', role: 'builder', domainTags: ['ui'] }],
    claimOnlySessions: [{ sessionId: 'inv-claim-1', memberId: 'builder-1', role: 'builder', taskId: 't0' }],
  })
  try {
    const res = await f.tool.execute({ action: 'advance', maxParallel: 0 }, execFor(f.rootAgent))
    assert.match(res.text, /- Invited builder-1 for t1 \(invitation session inv-clai/)
    assert.deepEqual(f.calls.startActivation, [], 'the live claim-only session receives the invitation; no new session')
    assert.equal(f.calls.sendMessage.length, 1)
    assert.equal(f.calls.sendMessage[0].childId, 'inv-claim-1')
    assert.equal(f.rec.state.pool.invites.t1['builder-1'].sessionId, 'inv-claim-1')
    assert.equal(f.rec.state.members['inv-claim-1'].claimOnly, true)
    assert.match(String(writeGuardFor(f, 'inv-claim-1')), /claim\/invitation session holds no formal execution lease/)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('planCandidateInvites is pure: no invites for excluded/dispatched/unready tasks, and it never mutates its inputs', () => {
  const state = createEmptyLedger('invite-plan')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }], writeScopes: ['src/t1.js'], domainTags: ['ui'], role: 'builder' })
  applyPlan(state, { taskId: 't2', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }], writeScopes: ['src/t2.js'], role: 'builder' })
  applyPlan(state, { taskId: 't3', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }], writeScopes: ['src/t3.js'], role: 'critic' })
  applyLedgerEvent(state, { type: 'pool_config', pullClaim: true })
  applyLedgerEvent(state, { type: 'pool_member', memberId: 'builder-1', role: 'builder', domainTags: ['ui'] })
  const board = [
    { id: 't1', status: 'pending', ready: true, revision: 7, subject: 'UI task', writeScopes: ['src/t1.js'] },
    { id: 't2', status: 'pending', ready: false, revision: 1, subject: 'Blocked', writeScopes: ['src/t2.js'] },
    { id: 't3', status: 'pending', ready: true, revision: 1, subject: 'Review', writeScopes: ['src/t3.js'] },
  ]
  const snapshot = JSON.stringify({ state, board })
  const targets = planCandidateInvites({ boardTasks: board, ledgerState: state, root: '/ws', excludeTaskIds: [], now: 1000 })
  assert.deepEqual(targets.map(t => [t.taskId, t.memberId]), [['t1', 'builder-1']])
  assert.equal(targets[0].boardRevision, 7)
  assert.equal(targets[0].subject, 'UI task')
  assert.equal(targets[0].windowMs, INVITE_WINDOW_MS)
  assert.deepEqual(planCandidateInvites({ boardTasks: board, ledgerState: state, root: '/ws', excludeTaskIds: ['t1'], now: 1000 }), [])
  assert.equal(JSON.stringify({ state, board }), snapshot, 'planCandidateInvites must not mutate board or ledger state')

  // A recorded invite (even expired) stays deduped; an unrelated task still invites the same member.
  applyLedgerEvent(state, {
    type: 'pool_invite', taskId: 't1', memberId: 'builder-1', role: 'builder', sessionId: 'inv-1',
    boardRevision: 7, invitedAt: 0, expiresAt: 60_000,
  })
  assert.deepEqual(planCandidateInvites({ boardTasks: board, ledgerState: state, root: '/ws', now: 1000 }), [])
  assert.deepEqual(planCandidateInvites({ boardTasks: board, ledgerState: state, root: '/ws', now: 120_000 }).map(t => t.taskId), [])
  assert.equal(planCandidateInvites({ boardTasks: board, ledgerState: state, root: '/ws', now: 120_000 }).length, 0, 'the only builder is already invited for t1 and no other invitable task exists')
})

test('pool_invite ledger events validate shape, dedupe task+member, never invite critics, and expire without deletion', () => {
  const state = createEmptyLedger('invite-events')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }], writeScopes: ['src/t1.js'] })
  const event = {
    type: 'pool_invite', taskId: 't1', memberId: 'builder-1', role: 'builder', sessionId: 's-invite',
    boardRevision: 1, invitedAt: 1000, expiresAt: 61_000, subject: 'Do t1',
  }
  assert.equal(applyLedgerEvent(state, event, 1000), true)
  assert.equal(state.pool.invites.t1['builder-1'].sessionId, 's-invite')
  assert.equal(applyLedgerEvent(state, event, 1001), false, 'duplicate task+member invitations are rejected by the ledger')
  assert.equal(applyLedgerEvent(state, { ...event, memberId: 'builder-2', expiresAt: 1000 }, 1000), false, 'expiry must be after invite time')
  assert.equal(applyLedgerEvent(state, { ...event, memberId: 'builder-2', role: 'critic' }, 1000), false, 'critics are never invited')
  assert.equal(applyLedgerEvent(state, { ...event, memberId: 'builder-2', sessionId: '' }, 1000), false)
  assert.equal(applyLedgerEvent(state, { ...event, memberId: 'builder-2', boardRevision: '1' }, 1000), false)
  assert.equal(applyLedgerEvent(state, { ...event, memberId: 'builder-2' }, 1000), true)
  assert.equal(activeInvitesForTask(state, 't1', 2000).length, 2)
  assert.equal(activeInvitesForTask(state, 't1', 61_000).length, 0, 'expired invitations are inert')
  assert.equal(state.pool.invites.t1['builder-1'].expiresAt, 61_000, 'expiry never deletes the dedupe record')
  // Legacy ledgers without pool.invites load as "no invitations".
  const legacy = createEmptyLedger('invite-legacy')
  legacy.pool = { config: { reuseSession: false, pullClaim: true, peerCoord: false, autoScale: false }, members: {}, reservations: {} }
  assert.deepEqual(ensurePool(legacy).invites, {})
})
