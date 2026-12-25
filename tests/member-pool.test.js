import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createLedgerStore, createEmptyLedger, applyPlan, applyLedgerEvent } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createTeamAcceptanceTool } from '../lib/acceptance-tool.js'
import { createRoleRegistry } from '../lib/roles.js'
import { collectPoolMetrics } from '../lib/pool-metrics.js'
import {
  canSpawnMore, ensurePool, memberIsBusy, rankMembersForTask, rebuildMemberPool, selectPoolMember,
} from '../lib/member-pool.js'

const ROOT_ID = 'lead-pool'

function setupFixture({ taskIds = ['t1'], plans = {}, unplanned = [], maxActiveSubagents = 20, persist = false, rootPath } = {}) {
  const rootPathValue = rootPath ?? ('/ws-member-pool-' + Math.random().toString(36).slice(2))
  const calls = { startActivation: [], sendMessage: [], updateTask: [], interrupt: [] }
  const activated = []
  const board = taskIds.map(id => ({
    id, subject: 'Task ' + id, description: 'Do ' + id, status: 'pending',
    writeScopes: ['src/' + id + '.js'], revision: 1, ready: true, blockedBy: [],
  }))
  const rootAgent = {
    id: ROOT_ID,
    status: 'idle',
    session: { id: ROOT_ID, header: { origin: 'ui', cwd: rootPathValue }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    model: { current: () => ({ provider: 'provider-a', model: 'model-a' }) },
  }
  const memberAgent = {
    id: 'member-x',
    status: 'idle',
    session: { id: 'member-x', header: { origin: 'subagent', parentSession: ROOT_ID, cwd: rootPathValue }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
  }
  const liveAgents = () => [rootAgent, ...activated]
  const ctx = {
    get() { return undefined },
    workingDirectory: { defaultDirectory: rootPathValue, get: () => rootPathValue, async ensure() { return rootPathValue } },
    agents: { get: id => liveAgents().find(a => a.id === id), list: () => liveAgents() },
    subagents: {
      rootOf: () => rootAgent,
      namesOf: () => ({ parent: 'lead', self: 'builder-1' }),
      maxActiveSubagents,
      async startActivation(req) {
        calls.startActivation.push(req)
        const child = {
          id: req.childId, status: 'running',
          session: { id: req.childId, header: { origin: 'subagent', parentSession: ROOT_ID, cwd: rootPathValue }, async readEvents() { return [] } },
        }
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_root, childId, content) { calls.sendMessage.push({ childId, text: content?.[0]?.text }) },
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
        if (req.action === 'reopen') { task.status = 'in_progress'; task.ownerId = undefined }
        task.revision += 1
        return task
      },
    },
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }
  const ledgerStore = createLedgerStore({ persist })
  const rec = ledgerStore.ensure(ROOT_ID, rootPathValue)
  for (const id of taskIds) {
    if (unplanned.includes(id)) continue
    const opts = plans[id] ?? {}
    applyPlan(rec.state, {
      taskId: id, mode: 'manual', criteria: [{ id: 'c1', description: 'feature works' }],
      writeScopes: ['src/' + id + '.js'], domainTags: opts.domainTags, role: opts.role ?? 'builder',
      subjectSnapshot: 'Task ' + id, descriptionSnapshot: 'Do ' + id, taskStatus: 'pending',
    })
  }
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  const acceptance = createTeamAcceptanceTool({ ctx, ledgerStore, enabled: () => true })
  return { tool, acceptance, ledgerStore, rec, roles, board, rootAgent, memberAgent, calls, activated, rootPath: rootPathValue, ctx }
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

test('same role identity is reused with a fresh execution session after the previous task completed', async () => {
  const f = setupFixture({ taskIds: ['t1', 't2'], plans: { t1: { domainTags: ['ui'] }, t2: { domainTags: ['ui'] } } })
  try {
    const first = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
    assert.match(first.text, /Started t1/)
    const child1 = f.calls.startActivation[0].childId
    assert.equal(f.rec.state.pool.members['builder-1'].role, 'builder')
    assert.equal(f.rec.state.pool.members['builder-1'].lastTaskId, 't1')
    assert.equal(f.rec.state.pool.members['builder-1'].lastSessionId, child1)
    assert.deepEqual(f.rec.state.pool.members['builder-1'].domainTags, ['ui'])
    assert.equal(f.rec.state.dispatches.t1.memberId, 'builder-1')
    assert.equal(f.rec.state.members[child1].memberId, 'builder-1')

    const metricsAfterFirst = collectPoolMetrics(f.rec.state, { boardTasks: f.board, now: Date.now() })
    assert.equal(metricsAfterFirst.sessionStarts, 1)
    assert.equal(metricsAfterFirst.taskWait.measured, 1)
    assert.ok(metricsAfterFirst.taskWait.samples[0].waitMs >= 0 || metricsAfterFirst.taskWait.samples[0].seqWait > 0)
    assert.equal(metricsAfterFirst.members.busy, 1)

    f.board.find(t => t.id === 't1').status = 'completed'
    const second = await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
    assert.match(second.text, /Started t2/)
    assert.equal(f.rec.state.dispatches.t1.status, 'done')
    const child2 = f.calls.startActivation[1].childId
    assert.notEqual(child2, child1, 'reuseSession=false still opens a fresh execution session')
    assert.equal(f.rec.state.dispatches.t2.memberId, 'builder-1', 'the same logical member identity handles the second task')
    assert.deepEqual(Object.keys(f.rec.state.pool.members), ['builder-1'], 'no second logical member is created')
    assert.equal(f.rec.state.pool.members['builder-1'].lastTaskId, 't2')
    assert.equal(f.rec.state.pool.members['builder-1'].lastSessionId, child2)
    assert.equal(f.rec.state.pool.members['builder-1'].taskCount, 2)
    assert.equal(f.rec.state.members[child2].memberId, 'builder-1')
    assert.equal(f.calls.startActivation.length, 2)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('a member whose task is still in_progress after reporting is not idle and is not reused for another task', async () => {
  const f = setupFixture({ taskIds: ['t1', 't2'] })
  try {
    await f.tool.execute({ action: 'advance', maxParallel: 1 }, execFor(f.rootAgent))
    const child1 = f.calls.startActivation[0].childId
    applyLedgerEvent(f.rec.state, { type: 'last_summary_meta', taskId: 't1', summaryEpoch: f.rec.state.tasks.t1.workEpoch })
    applyLedgerEvent(f.rec.state, { type: 'last_summary', taskId: 't1', text: 'report: implementation done' })
    assert.equal(f.rec.state.dispatches.t1.status, 'acked')

    const second = await f.tool.execute({ action: 'advance', maxParallel: 2 }, execFor(f.rootAgent))
    assert.match(second.text, /Started t2/)
    const child2 = f.calls.startActivation[1].childId
    assert.notEqual(child2, child1)
    assert.equal(f.rec.state.dispatches.t2.memberId, 'builder-2', 'busy reported member is skipped')
    assert.deepEqual(Object.keys(f.rec.state.pool.members).sort(), ['builder-1', 'builder-2'])
    assert.equal(f.rec.state.pool.members['builder-1'].lastTaskId, 't1')
    assert.equal(f.rec.state.members[child2].memberId, 'builder-2')

    const metrics = collectPoolMetrics(f.rec.state, { boardTasks: f.board, now: Date.now() })
    assert.equal(metrics.members.total, 2)
    assert.equal(metrics.members.busy, 2)
    assert.equal(metrics.acceptanceBacklog.count, 1, 'reported-but-uncompleted task counts as acceptance backlog')
    assert.equal(metrics.acceptanceBacklog.tasks[0].taskId, 't1')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('pool capacity skips with an explicit reason, then reuses an idle member instead of growing the pool', async () => {
  const taskIds = ['t1', 't2', 't3', 't4', 't5', 't6', 't7']
  const f = setupFixture({ taskIds, maxActiveSubagents: 20 })
  try {
    const full = await f.tool.execute({ action: 'advance', maxParallel: 7 }, execFor(f.rootAgent))
    assert.equal(f.calls.startActivation.length, 6)
    assert.equal(f.calls.updateTask.length, 6)
    assert.equal(Object.keys(f.rec.state.pool.members).length, 6)
    assert.match(full.text, /- Skipped\(capacity\) t7: member pool capacity reached \(6\/6 active logical members\)/)
    assert.equal(f.board.find(t => t.id === 't7').status, 'pending', 'capacity skip must not touch the official board')
    assert.equal(f.board.find(t => t.id === 't7').ownerId, undefined)
    assert.equal(f.rec.state.dispatches.t7, undefined)

    f.board.find(t => t.id === 't3').status = 'completed'
    const reused = await f.tool.execute({ action: 'advance', maxParallel: 7 }, execFor(f.rootAgent))
    assert.match(reused.text, /Started t7/)
    assert.doesNotMatch(reused.text, /Skipped\(capacity\) t7/)
    assert.equal(f.calls.startActivation.length, 7)
    assert.equal(f.rec.state.dispatches.t7.memberId, 'builder-3', 'the idle logical member is reused')
    assert.equal(Object.keys(f.rec.state.pool.members).length, 6, 'reusing an idle member must not create builder-7')
    assert.equal(f.rec.state.pool.members['builder-7'], undefined)
    const oldSession = f.rec.state.dispatches.t3.sessionId
    assert.notEqual(f.rec.state.dispatches.t7.sessionId, oldSession, 'fresh session for the reused logical member')
    assert.equal(f.rec.state.pool.members['builder-3'].lastSessionId, f.rec.state.dispatches.t7.sessionId)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('domainTags affinity ranks same-role members, and an unmatched task still picks a cross-domain member', async () => {
  const f = setupFixture({
    taskIds: ['t1', 't2', 't3', 't4'],
    plans: {
      t1: { domainTags: ['ui'] },
      t2: { domainTags: ['api'] },
      t3: { domainTags: ['api'] },
      t4: { domainTags: ['docs'] },
    },
  })
  try {
    await f.tool.execute({ action: 'advance', maxParallel: 2 }, execFor(f.rootAgent))
    assert.equal(f.rec.state.dispatches.t1.memberId, 'builder-1')
    assert.equal(f.rec.state.dispatches.t2.memberId, 'builder-2')
    assert.deepEqual(f.rec.state.pool.members['builder-1'].domainTags, ['ui'])
    assert.deepEqual(f.rec.state.pool.members['builder-2'].domainTags, ['api'])

    f.board.find(t => t.id === 't1').status = 'completed'
    f.board.find(t => t.id === 't2').status = 'completed'
    await f.tool.execute({ action: 'advance', maxParallel: 3 }, execFor(f.rootAgent))

    assert.equal(f.rec.state.dispatches.t3.memberId, 'builder-2', 'domain-affinity member wins over an older idle member')
    assert.equal(f.rec.state.dispatches.t4.memberId, 'builder-1', 'no domain match still assigns the idle same-role member')
    assert.equal(f.rec.state.dispatches.t4.status, 'acked')
    assert.equal(Object.keys(f.rec.state.pool.members).length, 2)
    assert.equal(f.calls.startActivation.length, 4)
    assert.deepEqual(f.rec.state.tasks.t3.domainTags, ['api'])
  } finally {
    f.tool.autoController.dispose()
  }
})

test('plan accepts and strictly validates optional domainTags (1-3 short strings)', async () => {
  const f = setupFixture({ taskIds: ['t9'], unplanned: ['t9'] })
  try {
    const invalidCount = await f.acceptance.execute({
      action: 'plan', taskId: 't9', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], domainTags: ['a', 'b', 'c', 'd'],
    }, execFor(f.rootAgent))
    assert.match(invalidCount.text, /plan refused: domainTags must contain 1-3 short strings/)
    assert.equal(f.rec.state.tasks.t9, undefined, 'rejected plan must not enroll the task')

    const invalidType = await f.acceptance.execute({
      action: 'plan', taskId: 't9', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], domainTags: 'ui',
    }, execFor(f.rootAgent))
    assert.match(invalidType.text, /plan refused: domainTags must be an array of 1-3 short strings/)
    assert.equal(f.rec.state.tasks.t9, undefined)

    const invalidLong = await f.acceptance.execute({
      action: 'plan', taskId: 't9', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], domainTags: ['x'.repeat(25)],
    }, execFor(f.rootAgent))
    assert.match(invalidLong.text, /plan refused: each domainTag must be 1-24 characters/)
    assert.equal(f.rec.state.tasks.t9, undefined)

    const ok = await f.acceptance.execute({
      action: 'plan', taskId: 't9', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], domainTags: [' ui ', 'api'],
    }, execFor(f.rootAgent))
    assert.match(ok.text, /Enrolled task t9 in EFT verification\. Domain tags: ui, api\./)
    assert.deepEqual(f.rec.state.tasks.t9.domainTags, ['ui', 'api'])
  } finally {
    f.tool.autoController.dispose()
  }
})

test('set_pool_config is Lead-only, defaults all false, merges patches and persists', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'eft-pool-config-'))
  const f = setupFixture({ taskIds: ['t1'], persist: true, rootPath: dir })
  try {
    assert.deepEqual(f.rec.state.pool.config, { reuseSession: false, pullClaim: false, peerCoord: false, autoScale: false })
    const ledgerBefore = JSON.stringify(f.rec.state)
    const boardBefore = JSON.stringify(f.board)
    const denied = await f.tool.execute({ action: 'set_pool_config', reuseSession: true }, execFor(f.memberAgent))
    assert.equal(denied.text, 'team_orchestrate action "set_pool_config" is restricted to the Team Lead. Members may only call action "status" or "claim".')
    assert.equal(JSON.stringify(f.rec.state), ledgerBefore)
    assert.equal(JSON.stringify(f.board), boardBefore)
    assert.deepEqual(f.calls.startActivation, [])

    const first = await f.tool.execute({ action: 'set_pool_config', reuseSession: true, autoScale: true }, execFor(f.rootAgent))
    assert.match(first.text, /Pool config updated: reuseSession=true pullClaim=false peerCoord=false autoScale=true/)
    assert.match(first.text, /reuseSession is ON/)
    assert.deepEqual(f.rec.state.pool.config, { reuseSession: true, pullClaim: false, peerCoord: false, autoScale: true })

    const second = await f.tool.execute({ action: 'set_pool_config', pullClaim: true, peerCoord: true }, execFor(f.rootAgent))
    assert.match(second.text, /Pool config updated: reuseSession=true pullClaim=true peerCoord=true autoScale=true/)
    assert.deepEqual(f.rec.state.pool.config, { reuseSession: true, pullClaim: true, peerCoord: true, autoScale: true })

    const seqBeforeNonBool = f.rec.state.seq
    const nonBool = await f.tool.execute({ action: 'set_pool_config', reuseSession: 'yes' }, execFor(f.rootAgent))
    assert.match(nonBool.text, /Pool config unchanged/)
    assert.equal(f.rec.state.seq, seqBeforeNonBool, 'non-boolean values are ignored and must not write a ledger event')

    const seqBefore = f.rec.state.seq
    const noop = await f.tool.execute({ action: 'set_pool_config' }, execFor(f.rootAgent))
    assert.match(noop.text, /Pool config unchanged/)
    assert.equal(f.rec.state.seq, seqBefore, 'a patch with no boolean keys must not append a ledger event')

    const reloaded = createLedgerStore({ persist: true }).ensure(ROOT_ID, dir)
    assert.equal(reloaded.healthy, true)
    assert.deepEqual(reloaded.state.pool.config, { reuseSession: true, pullClaim: true, peerCoord: true, autoScale: true })
  } finally {
    f.tool.autoController.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('scheduling baseline metrics report waits, session starts, Lead interventions and acceptance backlog', () => {
  const t0 = 1_700_000_000_000
  const state = createEmptyLedger('metrics-root')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], writeScopes: ['src/a.js'], domainTags: ['ui'] }, t0)
  assert.equal(state.tasks.t1.plannedAt, t0)
  assert.deepEqual(state.tasks.t1.domainTags, ['ui'])
  applyLedgerEvent(state, { type: 'pool_config', pullClaim: true }, t0 + 1)
  applyLedgerEvent(state, { type: 'member_role', sessionId: 'sess-a', role: 'builder', taskId: 't1', memberId: 'builder-1' }, t0 + 2)
  applyLedgerEvent(state, { type: 'dispatch_lease', taskId: 't1', status: 'intent', sessionId: 'sess-a', role: 'builder', memberId: 'builder-1', startedAt: t0 + 5000 }, t0 + 5000)
  applyLedgerEvent(state, { type: 'dispatch_lease', taskId: 't1', status: 'acked' }, t0 + 5001)
  applyPlan(state, { taskId: 't2', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], writeScopes: ['src/b.js'] }, t0 + 2000)
  applyLedgerEvent(state, { type: 'last_summary_meta', taskId: 't2', summaryEpoch: state.tasks.t2.workEpoch }, t0 + 3000)
  applyLedgerEvent(state, { type: 'last_summary', taskId: 't2', text: 'ready for review' }, t0 + 3000)

  applyLedgerEvent(state, { type: 'epoch', taskId: 't1', reason: 'lead-retry' }, t0 + 6000)
  applyLedgerEvent(state, { type: 'dispatch_lease', taskId: 't1', status: 'cancelled' }, t0 + 6001)
  applyLedgerEvent(state, { type: 'dispatch_lease', taskId: 't1', status: 'reconciliation_required' }, t0 + 6002)
  applyLedgerEvent(state, { type: 'dispatch_lease', taskId: 't1', status: 'reconciliation_required' }, t0 + 6003)
  applyLedgerEvent(state, { type: 'epoch', taskId: 't1', reason: 'official-reopen' }, t0 + 6004)
  applyLedgerEvent(state, { type: 'epoch', taskId: 't1', reason: 'official-target-change' }, t0 + 6005)
  applyLedgerEvent(state, { type: 'epoch', taskId: 't1', reason: 'orchestrate-dead-member-takeover' }, t0 + 6006)
  applyLedgerEvent(state, { type: 'member_role', sessionId: 'sess-b', role: 'builder', taskId: 't1', memberId: 'builder-1' }, t0 + 6007)

  rebuildMemberPool(state)
  assert.equal(state.pool.members['builder-1'].role, 'builder')
  assert.deepEqual(state.pool.members['builder-1'].domainTags, ['ui'])
  assert.equal(state.pool.members['builder-1'].taskCount, 1)
  assert.deepEqual([...state.pool.members['builder-1'].sessionIds].sort(), ['sess-a', 'sess-b'])
  assert.equal(state.pool.config.pullClaim, true, 'rebuild preserves pool config')

  const metrics = collectPoolMetrics(state, {
    boardTasks: [{ id: 't1', status: 'in_progress' }, { id: 't2', status: 'in_progress' }],
    now: t0 + 10000,
  })
  assert.equal(metrics.taskWait.count, 1)
  assert.equal(metrics.taskWait.measured, 1)
  assert.equal(metrics.taskWait.samples[0].taskId, 't1')
  assert.equal(metrics.taskWait.samples[0].waitMs, 5000)
  assert.ok(metrics.taskWait.samples[0].seqWait > 0, 'seq-based wait is also available')
  assert.equal(metrics.taskWait.averageMs, 5000)
  assert.equal(metrics.taskWait.maxMs, 5000)
  assert.equal(metrics.sessionStarts, 2)
  assert.deepEqual(metrics.leadInterventions, { total: 6, reopen: 1, edit: 1, cancel: 1, retry: 1, reassign: 0, reconcile: 2 })
  assert.equal(metrics.acceptanceBacklog.count, 1)
  assert.equal(metrics.acceptanceBacklog.tasks[0].taskId, 't2')
  assert.equal(metrics.acceptanceBacklog.maxDurationMs, 7000)
  assert.equal(metrics.members.total, 1)
  assert.equal(metrics.members.busy, 1)
  assert.equal(metrics.members.idle, 0)
  assert.doesNotThrow(() => JSON.stringify(metrics))
})

test('canSpawnMore enforces the soft limit and host slots', () => {
  const state = createEmptyLedger('cap-root')
  ensurePool(state)
  for (let i = 1; i <= 6; i++) {
    applyLedgerEvent(state, { type: 'pool_member', memberId: 'builder-' + i, role: 'builder', domainTags: [], taskCount: 1 })
  }
  const full = canSpawnMore({ state, slotBudget: 5 })
  assert.equal(full.ok, false)
  assert.match(full.reason, /member pool capacity reached \(6\/6 active logical members\)/)
  assert.equal(full.activeMembers, 6)

  applyLedgerEvent(state, { type: 'pool_member', memberId: 'builder-6', role: 'builder', retired: true })
  const noSlot = canSpawnMore({ state, slotBudget: 0 })
  assert.equal(noSlot.ok, false)
  assert.match(noSlot.reason, /host slot budget exhausted/)
  assert.equal(noSlot.activeMembers, 5)
  const ok = canSpawnMore({ state, slotBudget: 1 })
  assert.equal(ok.ok, true)
  assert.equal(ok.reason, undefined)

  assert.equal(
    applyLedgerEvent(state, { type: 'pool_member', memberId: 'critic-1', role: 'critic', domainTags: ['api'] }),
    false,
    'critic identities are ephemeral and never recorded in the reusable roster',
  )
  assert.equal(selectPoolMember(state, { role: 'critic' }), undefined, 'critic must never be reused')
  assert.ok(selectPoolMember(state, { role: 'builder' }) !== undefined, 'idle builder remains selectable')

  const ranked = rankMembersForTask([
    { id: 'builder-1', role: 'builder', domainTags: ['ui'], taskCount: 3 },
    { id: 'builder-2', role: 'builder', domainTags: ['api', 'ui'], taskCount: 7 },
    { id: 'builder-3', role: 'builder', domainTags: ['docs'], taskCount: 0 },
  ], ['api'])
  assert.deepEqual(ranked.map(m => m.id), ['builder-2', 'builder-3', 'builder-1'])
})

test('critic sessions stay ephemeral and never exhaust the reusable member pool', async () => {
  const plans = {}
  for (let i = 1; i <= 6; i++) plans['t' + i] = { role: 'critic' }
  plans.t7 = { role: 'builder' }
  const f = setupFixture({
    taskIds: ['t1', 't2', 't3', 't4', 't5', 't6', 't7'], plans, maxActiveSubagents: 20,
  })
  try {
    const res = await f.tool.execute({ action: 'advance', maxParallel: 7 }, execFor(f.rootAgent))
    assert.doesNotMatch(res.text, /Skipped\(capacity\)/)
    assert.equal(f.calls.startActivation.length, 7)
    for (let i = 1; i <= 6; i++) {
      const d = f.rec.state.dispatches['t' + i]
      assert.equal(d.status, 'acked')
      assert.equal(d.memberId, undefined, 'critic dispatch is not attached to a logical roster member')
      assert.equal(f.rec.state.members[d.sessionId].role, 'critic')
      assert.equal(f.rec.state.members[d.sessionId].memberId, undefined)
    }
    assert.deepEqual(Object.keys(f.rec.state.pool.members), ['builder-1'], 'only the builder task creates a roster member')
    assert.equal(f.rec.state.dispatches.t7.memberId, 'builder-1')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('the roster is rebuilt on load from session memberships and dispatches, keeping an older unresolved lease busy', () => {
  const dir = mkdtempSync(join(tmpdir(), 'eft-pool-rebuild-'))
  try {
    const store = createLedgerStore({ persist: true })
    store.commit(ROOT_ID, dir, { type: 'plan', taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }], domainTags: ['ui'] })
    store.commit(ROOT_ID, dir, { type: 'plan', taskId: 't2', mode: 'manual', criteria: [{ id: 'c1', description: 'works' }] })
    store.commit(ROOT_ID, dir, { type: 'member_role', sessionId: 'sess-load', role: 'builder', taskId: 't1', memberId: 'builder-loaded' })
    store.commit(ROOT_ID, dir, { type: 'dispatch_lease', taskId: 't1', status: 'acked', sessionId: 'sess-load', role: 'builder', memberId: 'builder-loaded', startedAt: Date.now() })
    store.commit(ROOT_ID, dir, { type: 'member_role', sessionId: 'sess-load-2', role: 'builder', taskId: 't2', memberId: 'builder-loaded' })
    store.commit(ROOT_ID, dir, { type: 'dispatch_lease', taskId: 't2', status: 'acked', sessionId: 'sess-load-2', role: 'builder', memberId: 'builder-loaded', startedAt: Date.now() })
    store.commit(ROOT_ID, dir, { type: 'dispatch_lease', taskId: 't2', status: 'done' })
    const rec = createLedgerStore({ persist: true }).ensure(ROOT_ID, dir)
    assert.equal(rec.healthy, true)
    assert.equal(rec.state.pool.members['builder-loaded'].role, 'builder')
    assert.equal(rec.state.pool.members['builder-loaded'].taskCount, 2)
    assert.deepEqual([...rec.state.pool.members['builder-loaded'].sessionIds].sort(), ['sess-load', 'sess-load-2'])
    assert.deepEqual(rec.state.pool.members['builder-loaded'].domainTags, ['ui'])
    assert.equal(memberIsBusy(rec.state, 'builder-loaded'), true, 't1 still holds an unresolved lease even though t2 is done')
    assert.deepEqual(rec.state.pool.config, { reuseSession: false, pullClaim: false, peerCoord: false, autoScale: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
