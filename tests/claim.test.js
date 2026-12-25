import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLedgerStore, applyPlan, applyLedgerEvent, createEmptyLedger, isExternalOwnerChange } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createRoleRegistry } from '../lib/roles.js'
import { ensurePool, nextMemberId, RESERVATION_STATUSES } from '../lib/member-pool.js'
import { checkTaskDispatchable, planAdvance } from '../lib/orchestrator.js'
import { checkTurnLeaseWriteGuard } from '../lib/dispatch.js'

const ROOT_ID = 'lead-claim'

function setupFixture({
  tasks = [{ id: 't1' }],
  unenrolled = [],
  members = [{ sessionId: 'member-a', role: 'builder', memberId: 'builder-1' }],
  pullClaim = true,
} = {}) {
  const rootPath = '/ws-claim-' + Math.random().toString(36).slice(2)
  const calls = { startActivation: [], sendMessage: [], updateTask: [], interrupt: [] }
  const activated = []
  const hooks = { beforeReassign: undefined, afterReassign: undefined }
  const board = tasks.map(t => {
    const task = {
      id: t.id,
      subject: 'Task ' + t.id,
      description: 'Do ' + t.id,
      status: t.status ?? 'pending',
      writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'],
      revision: t.revision ?? 1,
      ready: t.ready ?? true,
      blockedBy: t.blockedBy ?? [],
    }
    if (t.ownerId !== undefined) task.ownerId = t.ownerId
    return task
  })
  const rootAgent = {
    id: ROOT_ID,
    status: 'idle',
    session: { id: ROOT_ID, header: { origin: 'ui', cwd: rootPath }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    model: { current: () => ({ provider: 'provider-a', model: 'model-a' }) },
  }
  const memberAgents = members.map(m => ({
    id: m.sessionId,
    status: 'idle',
    session: { id: m.sessionId, header: { origin: 'subagent', parentSession: ROOT_ID, cwd: rootPath }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
  }))
  const liveAgents = () => [rootAgent, ...memberAgents, ...activated]
  const ctx = {
    get() { return undefined },
    workingDirectory: { defaultDirectory: rootPath, get: () => rootPath, async ensure() { return rootPath } },
    agents: { get: id => liveAgents().find(a => a.id === id), list: () => liveAgents() },
    subagents: {
      rootOf: () => rootAgent,
      namesOf: () => ({ parent: 'lead', self: 'builder-1' }),
      maxActiveSubagents: 20,
      async startActivation(req) {
        calls.startActivation.push(req)
        const child = {
          id: req.childId, status: 'idle',
          session: { id: req.childId, header: { origin: 'subagent', parentSession: ROOT_ID, cwd: rootPath }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
        }
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_root, childId, content) {
        calls.sendMessage.push({ childId, text: content?.[0]?.text })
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
        calls.updateTask.push({ ...req })
        const task = board.find(t => t.id === req.taskId)
        if (!task) throw new Error('not found: ' + req.taskId)
        if (req.action !== 'reassign') throw new Error('unsupported action: ' + req.action)
        if (typeof hooks.beforeReassign === 'function') await hooks.beforeReassign({ task, req })
        if (task.revision !== req.expectedRevision) {
          throw Object.assign(new Error('revision conflict: expected ' + req.expectedRevision + ' got ' + task.revision), { code: 'REVISION_CONFLICT' })
        }
        if (task.status !== 'pending' || task.ownerId !== undefined) {
          throw Object.assign(new Error('status conflict: task ' + task.id + ' is ' + task.status + ' owned by ' + String(task.ownerId)), { code: 'STATUS_CONFLICT' })
        }
        task.ownerId = req.owner
        task.status = 'in_progress'
        task.revision += 1
        if (typeof hooks.afterReassign === 'function') await hooks.afterReassign({ task, req })
        return task
      },
    },
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }
  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(ROOT_ID, rootPath)
  for (const t of tasks) {
    if (unenrolled.includes(t.id)) continue
    applyPlan(rec.state, {
      taskId: t.id, mode: 'manual', criteria: [{ id: 'c1', description: 'feature works' }],
      writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'],
      role: t.role ?? 'builder',
      subjectSnapshot: 'Task ' + t.id, descriptionSnapshot: 'Do ' + t.id, taskStatus: t.status ?? 'pending',
    })
  }
  applyLedgerEvent(rec.state, { type: 'pool_config', pullClaim })
  for (const m of members) {
    applyLedgerEvent(rec.state, { type: 'member_role', sessionId: m.sessionId, role: m.role, memberId: m.memberId })
  }
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  const memberBySession = Object.fromEntries(memberAgents.map(a => [a.id, a]))
  return { tool, ledgerStore, rec, roles, board, rootAgent, memberAgents, memberBySession, calls, activated, hooks, rootPath, ctx }
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

function boardSnapshot(board) {
  return JSON.stringify(board)
}

function writeGuardFor(f, sessionId, toolName = 'write', path = 'src/t1.js') {
  return checkTurnLeaseWriteGuard({
    state: f.rec.state,
    sessionId,
    callId: 'call-claim-guard',
    toolName,
    args: { file_path: path },
    root: f.rootPath,
    tasks: f.board,
  })
}

test('claim is refused by default pullClaim=false, by the root Lead, and for another session id', async () => {
  const disabled = setupFixture({ pullClaim: false })
  try {
    const boardBefore = boardSnapshot(disabled.board)
    const ledgerBefore = JSON.stringify(disabled.rec.state)
    const res = await disabled.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(disabled.memberBySession['member-a']))
    assert.match(res.text, /Claim rejected: pullClaim is disabled/)
    const decline = await disabled.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1, decline: true }, execFor(disabled.memberBySession['member-a']))
    assert.match(decline.text, /Claim rejected: pullClaim is disabled/)
    assert.equal(boardSnapshot(disabled.board), boardBefore)
    assert.equal(JSON.stringify(disabled.rec.state), ledgerBefore)
    assert.deepEqual(disabled.calls.updateTask, [])
    assert.deepEqual(disabled.calls.startActivation, [])
    assert.deepEqual(disabled.calls.sendMessage, [])
  } finally {
    disabled.tool.autoController.dispose()
  }

  const f = setupFixture()
  try {
    const boardBefore = boardSnapshot(f.board)
    const ledgerBefore = JSON.stringify(f.rec.state)
    const root = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.rootAgent))
    assert.match(root.text, /action "claim" is for non-root members only/)
    const spoof = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1, sessionId: 'someone-else' }, execFor(f.memberBySession['member-a']))
    assert.match(spoof.text, /sessionId is bound to the calling member session/)
    assert.equal(boardSnapshot(f.board), boardBefore)
    assert.equal(JSON.stringify(f.rec.state), ledgerBefore)
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.deepEqual(f.rec.state.pool.reservations, {})
  } finally {
    f.tool.autoController.dispose()
  }
})

test('concurrent claims for the same task and revision: exactly one succeeds, the other gets a conflict', async () => {
  const f = setupFixture({
    tasks: [{ id: 't1' }],
    members: [
      { sessionId: 'member-a', role: 'builder', memberId: 'builder-1' },
      { sessionId: 'member-b', role: 'builder', memberId: 'builder-2' },
    ],
  })
  try {
    const [ra, rb] = await Promise.all([
      f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-a'])),
      f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-b'])),
    ])
    const texts = [ra.text, rb.text]
    assert.equal(texts.filter(t => /^Claim accepted/.test(t)).length, 1, 'exactly one concurrent claim must be accepted: ' + JSON.stringify(texts))
    const conflict = texts.find(t => /^Claim conflict/.test(t))
    assert.ok(conflict, 'the loser must receive a conflict: ' + JSON.stringify(texts))
    assert.match(conflict, /already has an owner|does not match the current official board revision/)
    assert.equal(f.board[0].revision, 2)
    assert.equal(f.board[0].status, 'in_progress')
    assert.equal(f.calls.updateTask.length, 1, 'only the winner reached official reassign')
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.sendMessage.length, 1)
    assert.equal(f.rec.state.dispatches.t1.status, 'acked')
    assert.equal(f.rec.state.pool.reservations.t1.status, 'committed')
    const winner = f.board[0].ownerId
    const loser = winner === 'member-a' ? f.memberBySession['member-b'] : f.memberBySession['member-a']
    assert.equal(f.rec.state.members[loser.session.id].claimOnly, undefined, 'the losing member role is untouched')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('two different tasks with overlapping writeScopes: the first claim succeeds, the second is rejected', async () => {
  const f = setupFixture({
    tasks: [
      { id: 't1', writeScopes: ['src/shared.js'] },
      { id: 't2', writeScopes: ['src/shared.js'] },
    ],
    members: [
      { sessionId: 'member-a', role: 'builder', memberId: 'builder-1' },
      { sessionId: 'member-b', role: 'builder', memberId: 'builder-2' },
    ],
  })
  try {
    const first = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(first.text, /^Claim accepted/)
    const second = await f.tool.execute({ action: 'claim', taskId: 't2', expectedRevision: 1 }, execFor(f.memberBySession['member-b']))
    assert.match(second.text, /Claim rejected for task t2: writeScopes overlap active: src\/shared\.js/)
    assert.equal(f.board.find(t => t.id === 't2').ownerId, undefined)
    assert.equal(f.board.find(t => t.id === 't2').status, 'pending')
    assert.equal(f.rec.state.dispatches.t2, undefined)
    assert.equal(f.rec.state.pool.reservations.t2, undefined)
    assert.equal(f.calls.updateTask.length, 1)
    assert.equal(f.calls.startActivation.length, 1)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('claim rejects when upstream is incomplete, the task is unenrolled, or upstream credentials are invalid', async () => {
  const f = setupFixture({
    tasks: [
      { id: 't1', writeScopes: ['src/t1.js'] },
      { id: 't2', blockedBy: ['t1'], writeScopes: ['src/t2.js'] },
      { id: 't3', writeScopes: ['src/t3.js'] },
      { id: 't5', status: 'completed', writeScopes: ['src/t5.js'] },
      { id: 't4', blockedBy: ['t5'], writeScopes: ['src/t4.js'] },
    ],
    unenrolled: ['t3'],
  })
  try {
    const boardBefore = boardSnapshot(f.board)
    const ledgerBefore = JSON.stringify(f.rec.state)
    const incomplete = await f.tool.execute({ action: 'claim', taskId: 't2', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(incomplete.text, /Claim rejected for task t2: upstream credentials missing\/stale: t1/)
    const missingCredential = await f.tool.execute({ action: 'claim', taskId: 't4', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(missingCredential.text, /Claim rejected for task t4: upstream credentials missing\/stale: t5/)
    const unenrolled = await f.tool.execute({ action: 'claim', taskId: 't3', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(unenrolled.text, /Claim rejected for task t3: not enrolled/)
    assert.equal(boardSnapshot(f.board), boardBefore)
    assert.equal(JSON.stringify(f.rec.state), ledgerBefore)
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
  } finally {
    f.tool.autoController.dispose()
  }
})

test('claim rejects when the calling member already holds an active dispatch lease', async () => {
  const f = setupFixture({
    tasks: [
      { id: 't0', writeScopes: ['src/t0.js'] },
      { id: 't1', writeScopes: ['src/t1.js'] },
    ],
  })
  try {
    const boardT0 = f.board.find(t => t.id === 't0')
    boardT0.status = 'in_progress'
    boardT0.ownerId = 'member-a'
    boardT0.revision = 2
    f.rec.state.dispatches.t0 = {
      taskId: 't0', status: 'acked', sessionId: 'member-a', dispatchKey: 'EFT-DK:t0:1:1:abcdef12',
      workEpoch: 1, attempt: 1, writeScopes: ['src/t0.js'], leaseExpiresAt: Date.now() + 60_000,
    }
    const before = boardSnapshot(f.board)
    const res = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(res.text, /Claim rejected for task t1: member builder-1 already holds an active dispatch lease \(t0\)/)
    assert.equal(boardSnapshot(f.board), before)
    assert.equal(f.rec.state.pool.reservations.t1, undefined)
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.startActivation, [])
  } finally {
    f.tool.autoController.dispose()
  }
})

test('decline records a no-penalty mismatch note without touching the board, revision, member role, or leases', async () => {
  const f = setupFixture({ tasks: [{ id: 't1' }, { id: 't2', blockedBy: ['t1'] }] })
  try {
    const boardBefore = boardSnapshot(f.board)
    const ledgerBefore = JSON.stringify(f.rec.state)
    const beforeRoles = structuredClone(f.rec.state.members['member-a'])
    // Deliberately stale expectedRevision and a blocked task: decline is a reference note, not an acceptance gate.
    const res = await f.tool.execute({ action: 'claim', taskId: 't2', expectedRevision: 99, decline: true, note: 'not my area; needs backend context' }, execFor(f.memberBySession['member-a']))
    assert.match(res.text, /^Decline recorded for task t2 by member builder-1/)
    assert.match(res.text, /no penalty applies/)
    assert.equal(boardSnapshot(f.board), boardBefore, 'official task status and revision must not change')
    assert.equal(f.rec.state.tasks.t2.workEpoch, 1)
    assert.deepEqual(f.rec.state.members['member-a'], beforeRoles, 'decline must not rewrite the member role')
    assert.deepEqual(f.rec.state.dispatches, {}, 'decline must not write a lease')
    assert.deepEqual(f.rec.state.pool.reservations, {}, 'decline is not a reservation')
    assert.notEqual(JSON.stringify(f.rec.state), ledgerBefore, 'the decline note is persisted in the ledger')
    const note = f.rec.state.pool.declines.t2['member-a']
    assert.equal(note.note, 'not my area; needs backend context')
    assert.equal(note.memberId, 'builder-1')
    assert.equal(note.role, 'builder')
    assert.equal(note.expectedRevision, 99)
    assert.equal(note.boardRevision, 1)
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    // The task can still be claimed normally after the decline (no penalty/block).
    const claim = await f.tool.execute({ action: 'claim', taskId: 't2', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(claim.text, /^Claim rejected for task t2: upstream credentials missing\/stale: t1/)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('successful claim: official reassign, workEpoch-bound lease with new dispatchKey/briefId, and a separate execution session receives the formal brief', async () => {
  const f = setupFixture({ tasks: [{ id: 't1' }] })
  try {
    const res = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(res.text, /^Claim accepted for task t1 \(workEpoch 1, official revision 2\)/)
    assert.equal(f.board[0].ownerId, 'member-a')
    assert.equal(f.board[0].status, 'in_progress')
    assert.equal(f.board[0].revision, 2)
    assert.equal(f.calls.updateTask.length, 1)
    assert.equal(f.calls.updateTask[0].action, 'reassign')
    assert.equal(f.calls.updateTask[0].expectedRevision, 1)
    assert.equal(f.calls.updateTask[0].owner, 'member-a')
    assert.equal(f.rec.state.tasks.t1.workEpoch, 1, 'a normal claim must not bump the plan workEpoch')
    assert.equal(isExternalOwnerChange(f.rec.state, f.rec.state.tasks.t1, 'member-a', 't1'), false, 'the pre-committed member_role must make the claim reassign an internal owner assignment')

    const reservation = f.rec.state.pool.reservations.t1
    assert.equal(reservation.status, 'committed')
    assert.equal(reservation.sessionId, 'member-a')
    assert.equal(reservation.memberId, 'builder-1')
    assert.equal(reservation.expectedRevision, 1)
    assert.equal(reservation.prevBoard.ownerId, undefined)
    assert.equal(reservation.prevBoard.status, 'pending')
    assert.equal(reservation.prevBoard.revision, 1)
    assert.equal(reservation.prevMemberRecord.role, 'builder')
    assert.equal(reservation.prevMemberRecord.memberId, 'builder-1')
    assert.equal(reservation.prevMemberRecord.claimOnly, undefined)
    assert.equal(reservation.prevMemberRecord.taskId, undefined)
    assert.equal(reservation.workEpoch, 1)
    assert.equal(reservation.casRevision, 2)
    const briefId = reservation.briefId
    const lease = f.rec.state.dispatches.t1
    assert.equal(lease.status, 'acked')
    assert.equal(lease.workEpoch, 1)
    assert.equal(lease.attempt, 1)
    assert.match(lease.dispatchKey, /^EFT-DK:t1:1:1:[0-9a-f]{8}$/)
    assert.equal(lease.briefId, briefId)
    assert.equal(lease.claimedBy, 'member-a')
    assert.equal(lease.claimReservation, true)
    assert.deepEqual(lease.writeScopes, ['src/t1.js'])
    assert.equal(reservation.dispatchKey, lease.dispatchKey)
    assert.equal(reservation.executionSessionId, lease.sessionId)
    assert.notEqual(lease.sessionId, 'member-a', 'the claim session must not own the formal execution lease')

    const childId = lease.sessionId
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.startActivation[0].childId, childId)
    assert.match(f.calls.startActivation[0].prompt[0].text, /^You are a teammate in an Environment First Team\. Stand by/)
    assert.equal(f.calls.startActivation[0].parent, f.rootAgent)
    assert.equal(f.calls.sendMessage.length, 1)
    assert.equal(f.calls.sendMessage[0].childId, childId, 'the formal brief goes to the new execution session, not the claim session')
    const brief = f.calls.sendMessage[0].text
    assert.ok(brief.includes('[EFT-DISPATCH ' + lease.dispatchKey + ']'))
    assert.ok(brief.includes('[brief-id:' + briefId + ']'))
    assert.ok(brief.includes('[report taskId=t1 dispatchKey=' + lease.dispatchKey + ' epoch=1]'))
    assert.match(brief, /Assignment for official Team task t1: Task t1/)

    assert.equal(f.rec.state.members['member-a'].claimOnly, true)
    assert.equal(f.rec.state.members['member-a'].taskId, 't1')
    assert.equal(f.rec.state.members[childId].role, 'builder')
    assert.equal(f.rec.state.members[childId].taskId, 't1')
    assert.equal(f.rec.state.members[childId].memberId, 'builder-1')
    assert.equal(f.rec.state.members[childId].claimOnly, undefined)
    assert.equal(f.rec.state.pool.members['builder-1'].lastTaskId, 't1')
    assert.equal(f.rec.state.pool.members['builder-1'].lastSessionId, childId)
    assert.equal(f.rec.state.pool.members['builder-1'].taskCount, 1)

    // The claim/invitation session has no write right; the briefed execution session does.
    assert.match(String(writeGuardFor(f, 'member-a')), /claim\/invitation session holds no formal execution lease/)
    assert.equal(writeGuardFor(f, childId), undefined)
    assert.match(String(writeGuardFor(f, childId, 'write', 'src/other.js')), /outside the formal claim lease writeScopes \(src\/t1\.js\)/)
    assert.match(String(writeGuardFor(f, 'member-a', 'write', 'src/t1.js')), /claim\/invitation session/)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('explicit CAS conflict rolls back member_role to the previous snapshot and marks the reservation rolled_back', async () => {
  const f = setupFixture({ tasks: [{ id: 't1' }] })
  try {
    const beforeMember = structuredClone(f.rec.state.members['member-a'])
    f.hooks.beforeReassign = async ({ task }) => { task.revision += 1 }
    const res = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(res.text, /^Claim conflict for task t1: official reassign was rejected as a revision\/status conflict/)
    assert.match(res.text, /member role restored to the pre-claim snapshot and reservation rolled_back/)
    assert.equal(f.calls.updateTask.length, 1)
    const reservation = f.rec.state.pool.reservations.t1
    assert.equal(reservation.status, 'rolled_back')
    assert.match(reservation.rollbackReason, /CAS conflict/)
    assert.equal(f.rec.state.dispatches.t1, undefined, 'no formal lease on a rolled-back claim')
    assert.deepEqual(f.rec.state.members['member-a'], beforeMember, 'member_role must be restored exactly')
    assert.equal(f.rec.state.members['member-a'].claimOnly, undefined)
    assert.equal(f.rec.state.members['member-a'].taskId, undefined)
    assert.equal(f.board[0].ownerId, undefined)
    assert.equal(f.board[0].status, 'pending')
    assert.equal(f.board[0].revision, 2, 'the concurrent official revision bump is preserved')
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
  } finally {
    f.tool.autoController.dispose()
  }
})

test('unrecognized reassign failure marks reconciling, keeps the reservation/member role, writes no lease, and freezes writes', async () => {
  const f = setupFixture({ tasks: [{ id: 't1' }] })
  try {
    const beforeMember = structuredClone(f.rec.state.members['member-a'])
    f.hooks.beforeReassign = async () => { throw new Error('transport reset while reassigning') }
    const res = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(res.text, /^Claim result unknown for task t1/)
    assert.match(res.text, /reservation marked reconciling/)
    assert.match(res.text, /no formal execution lease was written/)
    assert.equal(f.calls.updateTask.length, 1)
    const reservation = f.rec.state.pool.reservations.t1
    assert.equal(reservation.status, 'reconciling')
    assert.match(reservation.reconcilingReason, /result unknown/)
    assert.equal(reservation.rollbackReason, undefined)
    assert.equal(f.rec.state.members['member-a'].claimOnly, true, 'member_role is NOT rolled back')
    assert.equal(f.rec.state.members['member-a'].taskId, 't1')
    assert.equal(f.rec.state.members['member-a'].role, beforeMember.role)
    assert.equal(f.rec.state.dispatches.t1, undefined, 'no formal dispatch lease')
    assert.equal(f.board[0].ownerId, undefined)
    assert.equal(f.board[0].status, 'pending')
    assert.equal(f.board[0].revision, 1)
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])

    // Write guard freezes the claimant session (and the unresolvable task stays out of advance).
    assert.match(String(writeGuardFor(f, 'member-a')), /claim reservation for task t1 is unreconciled \(reconciling\)/)
    const plan = planAdvance({ boardTasks: f.board, ledgerState: f.rec.state, root: f.rootPath, maxParallel: 3 })
    assert.equal(plan.selected.some(x => x.taskId === 't1'), false)
    assert.match(plan.skipped.find(x => x.taskId === 't1')?.reason ?? '', /unreconciled claim reservation \(reconciling\)/)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('reassign success with an invalidated plan epoch becomes awaiting-replan with no lease/brief and stays blocked before orphan recovery', async () => {
  const f = setupFixture({ tasks: [{ id: 't1' }] })
  try {
    f.hooks.afterReassign = async ({ task }) => {
      assert.equal(task.ownerId, 'member-a')
      applyLedgerEvent(f.rec.state, { type: 'epoch', taskId: 't1', reason: 'official-owner-change' })
    }
    const res = await f.tool.execute({ action: 'claim', taskId: 't1', expectedRevision: 1 }, execFor(f.memberBySession['member-a']))
    assert.match(res.text, /awaiting-replan/)
    assert.match(res.text, /plan\/workEpoch changed during the claim \(epoch 1 -> 2\)/)
    assert.equal(f.calls.updateTask.length, 1)
    const reservation = f.rec.state.pool.reservations.t1
    assert.equal(reservation.status, 'awaiting-replan')
    assert.equal(reservation.planEpochBefore, 1)
    assert.equal(reservation.planEpochAfter, 2)
    assert.equal(f.rec.state.dispatches.t1, undefined, 'no formal lease when the plan is no longer valid')
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.equal(f.board[0].ownerId, 'member-a')
    assert.equal(f.board[0].status, 'in_progress')
    assert.equal(f.rec.state.members['member-a'].claimOnly, true)

    // The board now looks like an orphan (in_progress, no dispatch) but the reservation check wins first.
    const gate = checkTaskDispatchable({ boardTasks: f.board, ledgerState: f.rec.state, taskId: 't1', root: f.rootPath })
    assert.equal(gate.dispatchable, false)
    assert.match(gate.reason, /unreconciled claim reservation \(awaiting-replan\)/)
    const plan = planAdvance({ boardTasks: f.board, ledgerState: f.rec.state, root: f.rootPath, maxParallel: 3 })
    assert.equal(plan.selected.length, 0)
    assert.match(plan.skipped[0].reason, /unreconciled claim reservation \(awaiting-replan\)/)
    assert.match(String(writeGuardFor(f, 'member-a', 'write', 'src/t1.js')), /claim reservation for task t1 is unreconciled \(awaiting-replan\)/)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('pool_reservation ledger events validate transitions, survive missing legacy state, and decline notes are valid events', () => {
  // A pre-M2a ledger lacks pool.reservations entirely: it must load as "no reservations".
  const state = createEmptyLedger('legacy-root')
  state.pool = { config: { reuseSession: false, pullClaim: true, peerCoord: false, autoScale: false }, members: {} }
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }], writeScopes: ['src/t1.js'] })
  const before = checkTaskDispatchable({ boardTasks: [{ id: 't1', status: 'pending', ready: true, writeScopes: ['src/t1.js'] }], ledgerState: state, taskId: 't1', root: '/ws' })
  assert.equal(before.dispatchable, true)
  const reserving = {
    type: 'pool_reservation', taskId: 't1', sessionId: 'member-a', memberId: 'builder-1', expectedRevision: 1,
    prevMemberRecord: { sessionId: 'member-a', role: 'builder', taskId: undefined, rolePreset: undefined, memberId: 'builder-1', cancelled: false },
    prevBoard: { ownerId: undefined, status: 'pending', revision: 1 }, status: 'reserving', briefId: 'brief-1', createdAt: 100,
  }
  assert.equal(applyLedgerEvent(state, reserving), true)
  assert.equal(ensurePool(state).reservations.t1.status, 'reserving')
  // Creation is only allowed as reserving: a fresh task cannot skip straight to committed.
  assert.equal(applyLedgerEvent(state, { ...reserving, taskId: 't2', status: 'committed' }), false)
  assert.equal(applyLedgerEvent(state, { type: 'pool_reservation', taskId: 't1', status: 'committed' }), true)
  assert.equal(ensurePool(state).reservations.t1.status, 'committed')
  assert.equal(applyLedgerEvent(state, { type: 'pool_reservation', taskId: 't1', status: 'reserving' }), false, 'committed cannot go back to reserving')
  assert.equal(applyLedgerEvent(state, { type: 'pool_reservation', taskId: 't1', status: 'rolled_back' }), false, 'committed cannot be rolled back after formal completion')
  assert.equal(applyLedgerEvent(state, { type: 'pool_reservation', taskId: 't1', status: 'frozen', sessionId: 'other-session' }), false, 'claimant session id is immutable')
  assert.deepEqual(RESERVATION_STATUSES, ['reserving', 'committed', 'rolled_back', 'reconciling', 'frozen', 'awaiting-replan'])
  // Building a new ledger with a reservation and reading it again still sees no stale reservation for another task.
  assert.equal(state.pool.reservations.t2, undefined)
  assert.equal(applyLedgerEvent(state, { type: 'pool_decline', taskId: 't1', sessionId: 'member-a', memberId: 'builder-1', note: 'mismatch' }), true)
  assert.equal(state.pool.declines.t1['member-a'].note, 'mismatch')
  // nextMemberId is unaffected by reservations/declines (they are not logical members).
  assert.equal(nextMemberId(state, 'builder'), 'builder-1')
})

test('persisted ledgers without pool reservations load normally, and a committed-reservation event round-trips through JSONL', () => {
  const root = mkdtempSync(join(tmpdir(), 'eft-claim-ledger-'))
  try {
    const first = createLedgerStore({ persist: true })
    const firstRec = first.ensure('legacy-root', root)
    const res = first.commit('legacy-root', root, {
      type: 'plan', taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'legacy plan' }],
      checkIds: [], writeScopes: ['src/t1.js'], subjectSnapshot: 'Task t1', descriptionSnapshot: 'Do t1',
      taskStatus: 'pending', role: 'builder',
    })
    assert.equal(res.ok, true)
    assert.equal(firstRec.healthy, true)

    // An older JSONL ledger simply has no pool_reservation events; it must open as "no reservations".
    const second = createLedgerStore({ persist: true })
    const secondRec = second.ensure('legacy-root', root)
    assert.equal(secondRec.loadedFromDisk, true)
    assert.equal(secondRec.healthy, true)
    assert.deepEqual(secondRec.state.pool.reservations, {})
    assert.deepEqual(secondRec.state.pool.declines, {})
    assert.equal(checkTaskDispatchable({ boardTasks: [{ id: 't1', status: 'pending', ready: true, writeScopes: ['src/t1.js'] }], ledgerState: secondRec.state, taskId: 't1', root }).dispatchable, true)

    const r2 = second.commit('legacy-root', root, {
      type: 'pool_reservation', taskId: 't1', sessionId: 'member-a', memberId: 'builder-1', role: 'builder',
      expectedRevision: 3, prevMemberRecord: { sessionId: 'member-a', role: 'builder', memberId: 'builder-1', cancelled: false },
      prevBoard: { status: 'pending', revision: 3 }, status: 'reserving', briefId: 'brief-persist-1', workEpoch: 1, createdAt: 123,
    })
    assert.equal(r2.ok, true)
    assert.equal(second.commit('legacy-root', root, { type: 'pool_reservation', taskId: 't1', status: 'committed', dispatchKey: 'dk-1', executionSessionId: 'child-1', casRevision: 4 }).ok, true)
    assert.equal(second.commit('legacy-root', root, { type: 'pool_decline', taskId: 't1', sessionId: 'member-b', memberId: 'builder-2', note: 'persisted note' }).ok, true)

    const third = createLedgerStore({ persist: true })
    const thirdRec = third.ensure('legacy-root', root)
    assert.equal(thirdRec.loadedFromDisk, true)
    const reservation = thirdRec.state.pool.reservations.t1
    assert.equal(reservation.status, 'committed')
    assert.equal(reservation.sessionId, 'member-a')
    assert.equal(reservation.memberId, 'builder-1')
    assert.equal(reservation.expectedRevision, 3)
    assert.equal(reservation.briefId, 'brief-persist-1')
    assert.equal(reservation.prevBoard.status, 'pending')
    assert.equal(reservation.prevBoard.revision, 3)
    assert.equal(reservation.prevMemberRecord.role, 'builder')
    assert.equal(reservation.dispatchKey, 'dk-1')
    assert.equal(reservation.executionSessionId, 'child-1')
    assert.equal(reservation.casRevision, 4)
    assert.equal(thirdRec.state.pool.declines.t1['member-b'].note, 'persisted note')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('checkTaskDispatchable treats an unresolved delivery_unknown lease scope as occupied, just like a frozen reconciliation', () => {
  const state = createEmptyLedger('unresolved-delivery')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }], writeScopes: ['src/shared.js'] })
  applyPlan(state, { taskId: 't2', mode: 'manual', criteria: [{ id: 'c1', description: 'y' }], writeScopes: ['src/shared.js'] })
  state.dispatches.t1 = { taskId: 't1', status: 'delivery_unknown', sessionId: 'sess-unknown', writeScopes: ['src/shared.js'] }
  const board = [
    { id: 't1', status: 'in_progress', ready: false, writeScopes: ['src/shared.js'] },
    { id: 't2', status: 'pending', ready: true, writeScopes: ['src/shared.js'] },
  ]
  const gate = checkTaskDispatchable({ boardTasks: board, ledgerState: state, taskId: 't2', root: '/ws' })
  assert.equal(gate.dispatchable, false)
  assert.match(gate.reason, /writeScopes overlap active: src\/shared\.js/)
  const plan = planAdvance({ boardTasks: board, ledgerState: state, root: '/ws', maxParallel: 3 })
  assert.equal(plan.selected.some(x => x.taskId === 't2'), false)
  assert.match(plan.skipped.find(x => x.taskId === 't2')?.reason ?? '', /writeScopes overlap active/)
})
