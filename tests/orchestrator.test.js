import test from 'node:test'
import assert from 'node:assert/strict'
import { planAdvance, buildAssignmentMessage } from '../lib/orchestrator.js'
import { createEmptyLedger, applyPlan } from '../lib/ledger.js'

test('planAdvance only dispatches enrolled tasks and blocks on invalid upstream credentials or overlapping writeScopes', () => {
  const state = createEmptyLedger('root')
  applyPlan(state, { taskId: 't-up', mode: 'manual', criteria: [{ id: 'c1', description: 'reviewed' }], writeScopes: ['src/a'] })
  applyPlan(state, { taskId: 't-down', mode: 'manual', criteria: [{ id: 'c1', description: 'reviewed' }], writeScopes: ['src/b'] })
  applyPlan(state, { taskId: 't-overlap', mode: 'manual', criteria: [{ id: 'c1', description: 'reviewed' }], writeScopes: ['src/a'] })
  const board = [
    { id: 't-unenrolled', status: 'pending', ready: true, writeScopes: ['src/z'] },
    { id: 't-up', status: 'pending', ready: true, writeScopes: ['src/a'] },
    { id: 't-down', status: 'pending', ready: false, blockedBy: ['t-up'], writeScopes: ['src/b'] },
  ]
  const r1 = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 2 })
  assert.deepEqual(r1.selected.map(x => x.taskId), ['t-up'])
  assert.equal(r1.skipped.some(s => s.taskId === 't-unenrolled' && /not enrolled/.test(s.reason)), true)

  // Pretend t-up was marked completed on the board without Lead manual credential -> t-down must NOT be unlocked.
  board[0].status = 'completed'
  board[1].status = 'completed'
  board[2].ready = true
  const r2 = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 3 })
  assert.equal(r2.selected.some(x => x.taskId === 't-down'), false)
  assert.equal(r2.skipped.some(s => s.taskId === 't-down' && /upstream credentials/.test(s.reason)), true)
})
test('checkWriteGuard revokes file writes from a cancelled lease holder and blocks concurrent leases on overlapping scopes', async () => {
  const { checkWriteGuard } = await import('../lib/acceptance.js')
  const state = {
    tasks: { 't1': { taskId: 't1', writeScopes: ['src/mod.js'] } },
    dispatches: { 't1': { taskId: 't1', sessionId: 'sess-worker-1', status: 'cancelled', leaseExpiresAt: Date.now() + 60000 } },
  }
  const board = [{ id: 't1', ownerId: 'agent-1', status: 'in_progress', writeScopes: ['src/mod.js'] }]
  const denied = checkWriteGuard({ state, tasks: board, agentId: 'agent-1', agentSessionId: 'sess-worker-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/mod.js' } })
  assert.match(denied, /cancelled or superseded/)
  // A different active lease holder on overlapping task blocks this writer too
  state.dispatches.t1.status = 'acked'
  state.dispatches.t1.sessionId = 'sess-worker-other'
  const overlapDenied = checkWriteGuard({ state, tasks: board, agentId: 'agent-1', agentSessionId: 'sess-worker-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/mod.js' } })
  assert.match(overlapDenied, /leased to another active worker session/)
})

test('checkWriteGuard denies a cancelled lease holder even after the board task is reassigned away', async () => {
  const { checkWriteGuard } = await import('../lib/acceptance.js')
  const state = {
    tasks: { t1: { taskId: 't1', writeScopes: ['src/mod.js'] } },
    dispatches: { t1: { taskId: 't1', sessionId: 'sess-old', status: 'cancelled', writeScopes: ['src/mod.js'], leaseExpiresAt: Date.now() + 60_000 } },
  }
  // Board owner moved to a different member, so the old holder owns no in-progress task scope.
  const board = [{ id: 't1', ownerId: 'agent-new', status: 'in_progress', writeScopes: ['src/mod.js'] }]
  const denied = checkWriteGuard({ state, tasks: board, agentId: 'agent-old', agentSessionId: 'sess-old', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/mod.js' } })
  assert.match(String(denied), /cancelled or superseded/)
})

test('checkWriteGuard denies a cancelled lease holder when the board lookup returned no tasks', async () => {
  const { checkWriteGuard } = await import('../lib/acceptance.js')
  const state = {
    tasks: { t1: { taskId: 't1', writeScopes: ['src/mod.js'] } },
    dispatches: { t1: { taskId: 't1', sessionId: 'sess-old', status: 'cancelled', leaseExpiresAt: Date.now() + 60_000 } },
  }
  const denied = checkWriteGuard({ state, tasks: [], agentId: 'agent-old', agentSessionId: 'sess-old', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/mod.js' } })
  assert.match(String(denied), /cancelled or superseded/)
})

test('checkWriteGuard allows the live lease holder to write its own scope and unenrolled members keep their normal writes', async () => {
  const { checkWriteGuard } = await import('../lib/acceptance.js')
  const state = {
    tasks: { t1: { taskId: 't1', writeScopes: ['src/a.js'] } },
    dispatches: { t1: { taskId: 't1', sessionId: 'sess-live', status: 'acked', writeScopes: ['src/a.js'], leaseExpiresAt: Date.now() + 60_000 } },
  }
  const board = [{ id: 't1', ownerId: 'agent-live', status: 'in_progress', writeScopes: ['src/a.js'] }]
  assert.equal(checkWriteGuard({ state, tasks: board, agentId: 'agent-live', agentSessionId: 'sess-live', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/a.js' } }), undefined)
  // Unenrolled task: no ledger entry, no lease -> ordinary member keeps the pre-existing allow semantics.
  assert.equal(checkWriteGuard({ state, tasks: [{ id: 'u1', ownerId: 'agent-plain', status: 'in_progress', writeScopes: ['src/u.js'] }], agentId: 'agent-plain', agentSessionId: 'sess-plain', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/u.js' } }), undefined)
})

test('checkWriteGuard treats reconciliation_required as an unresolved lease: old session and overlapping takers are denied', async () => {
  const { checkWriteGuard } = await import('../lib/acceptance.js')
  const state = {
    tasks: {
      t1: { taskId: 't1', writeScopes: ['src/rec.js'] },
      t2: { taskId: 't2', writeScopes: ['src/other.js'] },
    },
    dispatches: {
      t1: { taskId: 't1', sessionId: 'sess-old', status: 'reconciliation_required', writeScopes: ['src/rec.js'], leaseExpiresAt: Date.now() - 1 },
      t2: { taskId: 't2', sessionId: 'sess-live', status: 'acked', writeScopes: ['src/other.js'], leaseExpiresAt: Date.now() + 60_000 },
    },
  }
  const board = [
    { id: 't1', ownerId: 'agent-old', status: 'in_progress', writeScopes: ['src/rec.js'] },
    { id: 't2', ownerId: 'agent-live', status: 'in_progress', writeScopes: ['src/other.js'] },
  ]
  // The uncertain old worker must not write; its expired lease clock does not release the scope.
  const oldDenied = checkWriteGuard({ state, tasks: board, agentId: 'agent-old', agentSessionId: 'sess-old', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/rec.js' } })
  assert.match(String(oldDenied), /reconciliation_required/)
  // A different session taking over the overlapping scope while reconciliation is pending is refused too.
  const takerDenied = checkWriteGuard({ state, tasks: board, agentId: 'agent-taker', agentSessionId: 'sess-taker', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/rec.js' } })
  assert.match(String(takerDenied), /reconciliation_required/)
  // The healthy lease holder on an unrelated scope is not collateral damage.
  assert.equal(checkWriteGuard({ state, tasks: board, agentId: 'agent-live', agentSessionId: 'sess-live', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/other.js' } }), undefined)
  // Once the Lead resolves the reconciliation (lease no longer frozen), the scope opens again.
  state.dispatches.t1.status = 'done'
  assert.equal(checkWriteGuard({ state, tasks: board, agentId: 'agent-taker', agentSessionId: 'sess-taker', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/rec.js' } }), undefined)
})

test('planAdvance treats nested write scopes as overlapping', () => {
  const state = createEmptyLedger('root')
  applyPlan(state, { taskId: 't-active', mode: 'manual', criteria: [{ id: 'c1', description: 'reviewed' }], writeScopes: ['src'] })
  applyPlan(state, { taskId: 't-next', mode: 'manual', criteria: [{ id: 'c1', description: 'reviewed' }], writeScopes: ['src/a.js'] })
  state.dispatches['t-active'] = { taskId: 't-active', status: 'acked', writeScopes: ['src'] }
  const board = [
    { id: 't-active', status: 'in_progress', ready: false, ownerId: 'w1', writeScopes: ['src'] },
    { id: 't-next', status: 'pending', ready: true, writeScopes: ['src/a.js'] },
  ]
  const result = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 2 })
  assert.equal(result.selected.some(item => item.taskId === 't-next'), false)
  assert.match(result.skipped.find(item => item.taskId === 't-next')?.reason ?? '', /writeScopes overlap active/)
})

test('read-only role assignment reports with send_message and leaves completion to the Lead', () => {
  const entry = {
    taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'findings', checkIds: [] }],
    workEpoch: 1, attempts: [], writeScopes: ['src'], subjectSnapshot: 'research',
  }
  const scout = buildAssignmentMessage({ dk: 'EFT-DK:t1:1:1:abc', taskId: 't1', subject: 'research', entry, root: '/ws', role: 'scout' })
  assert.match(scout, /send_message\(\{ agent: "lead"/)
  assert.match(scout, /Do not call team_task_update\(action:"complete"\)/)
  assert.doesNotMatch(scout, /then team_task_update\(action:"complete"/)
  const builder = buildAssignmentMessage({ dk: 'EFT-DK:t1:1:1:abc', taskId: 't1', subject: 'impl', entry, root: '/ws', role: 'builder' })
  assert.match(builder, /send_message\(\{ agent: "lead"/)
  assert.match(builder, /do NOT call team_task_update\(action:"complete"\)/i)
  assert.match(builder, /Lead runs verify_environment/)
  assert.doesNotMatch(builder, /then team_task_update\(action:"complete"/)
})
test('buildUpstreamHandoffText includes completed upstream summaries within budget and marks context-only status', async () => {
  const { buildUpstreamHandoffText } = await import('../lib/orchestrator.js')
  const state = createEmptyLedger('root')
  applyPlan(state, { taskId: 'up1', mode: 'manual', criteria: [{ id: 'c1', description: 'ok' }], writeScopes: ['src/mod-a'] })
  applyPlan(state, { taskId: 'down1', mode: 'machine', criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }], writeScopes: ['src/mod-b'] })
  state.tasks.up1.lastSummary = 'Implemented parser interface parseConfig(opts) in src/mod-a/parser.js with caching.'
  state.tasks.up1.lastSummaryAt = 1700000000000
  state.tasks.down1.attempts = [{ epoch: 0, note: 'prior attempt failed on undefined options', at: 1 }]
  const board = [{ id: 'down1', status: 'pending', blockedBy: ['up1'] }, { id: 'up1', status: 'completed' }]
  const text = buildUpstreamHandoffText('down1', board, state, state.tasks.down1)
  assert.match(text, /\[EFT-UPSTREAM task=up1 status=completed epoch=1/)
  assert.match(text, /parseConfig\(opts\)/)
  assert.match(text, /summaries are context only/)
  assert.match(text, /Prior attempt epoch 0 failure context: prior attempt failed on undefined options/)
  assert.equal(text.length <= 16000, true)
})

test('read-only role guard restricts send_message to Lead only and blocks peer messaging', async () => {
  const { createRoleRegistry } = await import('../lib/roles.js')
  const { createLedgerStore } = await import('../lib/ledger.js')
  const store = createLedgerStore({ persist: false })
  store.commit('root-session', undefined, { type: 'member_role', sessionId: 'sess-scout', role: 'scout', taskId: 't1' })
  const reg = createRoleRegistry({ ledgerStore: store, ctx: { subagents: { namesOf: () => ({ parent: 'lead' }) } } })
  const scout = { id: 'scout', session: { id: 'sess-scout', header: {} } }
  assert.equal(reg.guardExecution({ agent: scout, name: 'send_message', arguments: { agent: 'lead', message: 'report' } }), undefined)
  assert.equal(reg.guardExecution({ agent: scout, name: 'send_message', arguments: { agent: 'other-builder', message: 'hi' } }), undefined ? 'bad' : reg.guardExecution({ agent: scout, name: 'send_message', arguments: { agent: 'other-builder', message: 'hi' } }))
  assert.match(reg.guardExecution({ agent: scout, name: 'send_message', arguments: { agent: 'other-builder', message: 'hi' } }), /only send_message to the Lead/)
  assert.match(reg.guardExecution({ agent: scout, name: 'bash', arguments: { command: 'ls' } }), /strictly read-only/)
})
test('cancelled task gated by an owner-decision dependency is never redispatched by planAdvance until gate and prior blockers complete', async () => {
  const { signManualCriterion } = await import('../lib/acceptance.js')
  const { applyLedgerEvent } = await import('../lib/ledger.js')
  const { mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const wsRoot = '/tmp/ef-gate-test-' + Date.now()
  mkdirSync(wsRoot, { recursive: true })
  try {
    writeFileSync(wsRoot + '/decision.md', 'pending')
    const state = createEmptyLedger('root')
    applyPlan(state, { taskId: 'up', mode: 'manual', criteria: [{ id: 'c1', description: 'prior blocker' }], writeScopes: ['src/up'] })
    applyPlan(state, { taskId: 'worker', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/worker'] })
    applyPlan(state, { taskId: 'gate', mode: 'manual', criteria: [{ id: 'c1', description: 'owner decided' }], writeScopes: [] })
    // Simulate worker cancelled mid-flight while official board still lists it in_progress.
    state.dispatches['worker'] = { taskId: 'worker', status: 'cancelled' }

    // Merge existing blocker ('up') with decision gate instead of replacing list.
    const merged = ['up', 'gate']
    const board = [
      { id: 'up', status: 'pending', ready: true, blockedBy: [], writeScopes: ['src/up'] },
      // Board ready flag is stale-true: badUpstream must still protect even before recompute.
      { id: 'worker', status: 'in_progress', ready: true, blockedBy: merged, writeScopes: ['src/worker'] },
      { id: 'gate', status: 'pending', ready: true, blockedBy: [], writeScopes: [] },
    ]
    const r1 = planAdvance({ boardTasks: board, ledgerState: state, root: wsRoot, maxParallel: 3 })
    assert.equal(r1.selected.some(x => x.taskId === 'worker'), false)
    assert.equal(r1.skipped.some(s => s.taskId === 'worker' && /upstream credentials/.test(s.reason)), true)

    // Owner decision gate closes, but prior upstream 'up' is still unfinished -> still blocked.
    const gateSign = signManualCriterion(state, 'gate', 'c1', { evidence: 'Owner chose option B on 2026-12-26', signedById: 'lead', root: wsRoot, scopes: [] })
    applyLedgerEvent(state, gateSign.event)
    board.find(t => t.id === 'gate').status = 'completed'
    const r2 = planAdvance({ boardTasks: board, ledgerState: state, root: wsRoot, maxParallel: 3 })
    assert.equal(r2.selected.some(x => x.taskId === 'worker'), false, 'prior upstream must still block even after gate completes')

    // Complete prior upstream with real manual credential -> now redispatch of worker becomes eligible.
    const upSign = signManualCriterion(state, 'up', 'c1', { evidence: 'Prior blocker verified with evidence', signedById: 'lead', root: wsRoot, scopes: ['src/up'] })
    applyLedgerEvent(state, upSign.event)
    board.find(t => t.id === 'up').status = 'completed'
    const r3 = planAdvance({ boardTasks: board, ledgerState: state, root: wsRoot, maxParallel: 3 })
    assert.equal(r3.selected.some(x => x.taskId === 'worker'), true)

    // Deleted tasks never come back even if cancelled.
    board.find(t => t.id === 'worker').status = 'deleted'
    const r4 = planAdvance({ boardTasks: board, ledgerState: state, root: wsRoot, maxParallel: 3 })
    assert.equal(r4.selected.some(x => x.taskId === 'worker'), false)
  } finally {
    rmSync(wsRoot, { recursive: true, force: true })
  }
})

test('decision gate credential blocks redispatch even when prior upstream finishes first', async () => {
  const { signManualCriterion } = await import('../lib/acceptance.js')
  const { applyLedgerEvent } = await import('../lib/ledger.js')
  const wsRoot = '/tmp/ef-gate-order-' + Date.now()
  const { mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  mkdirSync(wsRoot, { recursive: true })
  try {
    writeFileSync(wsRoot + '/work.txt', 'base')
    const state = createEmptyLedger('root')
    applyPlan(state, { taskId: 'up', mode: 'manual', criteria: [{ id: 'c1', description: 'prior' }], writeScopes: ['src/up'] })
    applyPlan(state, { taskId: 'gate', mode: 'manual', criteria: [{ id: 'c1', description: 'owner decision' }], writeScopes: [] })
    applyPlan(state, { taskId: 'worker', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/worker'] })
    state.dispatches['worker'] = { taskId: 'worker', status: 'cancelled' }
    const board = [
      { id: 'up', status: 'completed', ready: true, blockedBy: [], writeScopes: ['src/up'] },
      { id: 'gate', status: 'pending', ready: true, blockedBy: [], writeScopes: [] },
      // Board prematurely marks in_progress worker ready with only merged blockers; up is already completed.
      { id: 'worker', status: 'in_progress', ready: true, blockedBy: ['up', 'gate'], writeScopes: ['src/worker'] },
    ]
    const upSign = signManualCriterion(state, 'up', 'c1', { evidence: 'Original upstream evidence accepted', signedById: 'lead', root: wsRoot, scopes: ['src/up'] })
    applyLedgerEvent(state, upSign.event)

    // 1) up completed + gate still pending -> must not redispatch.
    let r = planAdvance({ boardTasks: board, ledgerState: state, root: wsRoot, maxParallel: 3 })
    assert.equal(r.selected.some(x => x.taskId === 'worker'), false)

    // 2) Owner marks gate completed on board WITHOUT Lead manual credential -> still must not redispatch.
    board.find(t => t.id === 'gate').status = 'completed'
    r = planAdvance({ boardTasks: board, ledgerState: state, root: wsRoot, maxParallel: 3 })
    assert.equal(r.selected.some(x => x.taskId === 'worker'), false)

    // 3) Gate signed with real manual credential on unchanged workspace -> now redispatch is eligible.
    const gateSign = signManualCriterion(state, 'gate', 'c1', { evidence: 'Owner explicitly chose B', signedById: 'lead', root: wsRoot, scopes: [] })
    applyLedgerEvent(state, gateSign.event)
    r = planAdvance({ boardTasks: board, ledgerState: state, root: wsRoot, maxParallel: 3 })
    assert.equal(r.selected.some(x => x.taskId === 'worker'), true)
  } finally {
    rmSync(wsRoot, { recursive: true, force: true })
  }
})

test('unenrolled owner-decision gate can never be dispatched even on full or targeted advance, yet blocks workers until completed', async () => {
  const { signManualCriterion } = await import('../lib/acceptance.js')
  const { applyLedgerEvent } = await import('../lib/ledger.js')
  const state = createEmptyLedger('root')
  applyPlan(state, { taskId: 'up', mode: 'manual', criteria: [{ id: 'c1', description: 'prior' }], writeScopes: ['src/up'] })
  applyPlan(state, { taskId: 'worker', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/worker'] })
  applyPlan(state, { taskId: 'other', mode: 'manual', criteria: [{ id: 'c1', description: 'unrelated' }], writeScopes: ['src/other'] })
  // Decision gate intentionally NOT enrolled in ledger -> structurally non-dispatchable by advance.
  state.dispatches['worker'] = { taskId: 'worker', status: 'cancelled' }
  const board = [
    { id: 'up', status: 'completed', ready: true, blockedBy: [], writeScopes: ['src/up'] },
    { id: 'gate', status: 'pending', ready: true, blockedBy: [], writeScopes: [] },
    { id: 'worker', status: 'in_progress', ready: true, blockedBy: ['up', 'gate'], writeScopes: ['src/worker'] },
    { id: 'other', status: 'pending', ready: true, blockedBy: [], writeScopes: ['src/other'] },
  ]
  // Full board advance: gate skipped as not enrolled, worker blocked by uncompleted gate, unrelated 'other' advances.
  const full = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 5 })
  assert.deepEqual(full.selected.map(x => x.taskId), ['other'])
  assert.equal(full.skipped.some(s => s.taskId === 'gate' && /not enrolled/.test(s.reason)), true)
  assert.equal(full.skipped.some(s => s.taskId === 'worker' && /upstream credentials/.test(s.reason)), true)

  // Even if a caller explicitly passes taskIds: ['gate'] to advance (filterIds=['gate']), gate is still skipped.
  const targetedIds = ['gate']
  const targetedBoard = board.filter(t => targetedIds.includes(t.id))
  const targeted = planAdvance({ boardTasks: targetedBoard, ledgerState: state, root: '/tmp', maxParallel: 5 })
  assert.equal(targeted.selected.length, 0)
  assert.equal(targeted.skipped[0].reason.includes('not enrolled'), true)

  // Control variable: sign prior upstream 'up' FIRST so ONLY gate remains unfinished.
  const upSign = signManualCriterion(state, 'up', 'c1', { evidence: 'Prior upstream verified', signedById: 'lead', root: '/tmp', scopes: ['src/up'] })
  applyLedgerEvent(state, upSign.event)
  const onlyGatePending = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 5 })
  assert.equal(onlyGatePending.selected.some(x => x.taskId === 'worker'), false, 'gate alone must block worker')
  assert.equal(onlyGatePending.skipped.some(x => x.taskId === 'worker' && x.reason === 'upstream credentials missing/stale: gate'), true)
  assert.equal(onlyGatePending.selected.some(x => x.taskId === 'other'), true)
  assert.equal(onlyGatePending.selected.some(x => x.taskId === 'gate'), false)

  // Now close ONLY gate; worker must become dispatchable immediately.
  board.find(t => t.id === 'gate').status = 'completed'
  const after = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 5 })
  assert.equal(after.selected.some(x => x.taskId === 'worker'), true)
  assert.equal(after.selected.some(x => x.taskId === 'gate'), false)
})

test('active lease conflict detection follows the official board scope after a scope shrink', async () => {
  const { checkWriteGuard } = await import('../lib/acceptance.js')
  const state = createEmptyLedger('root-b1')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/old'], subjectSnapshot: 'T1', descriptionSnapshot: 'd1' })
  state.dispatches.t1 = { taskId: 't1', sessionId: 'sess-owner', status: 'acked', writeScopes: ['src/old'], leaseExpiresAt: Date.now() + 60_000 }
  const board = [
    { id: 't1', ownerId: 'agent-owner', status: 'in_progress', writeScopes: ['src/new'] },
    { id: 't2', ownerId: 'agent-other', status: 'in_progress', writeScopes: ['src/old'] },
  ]
  // The new official owner of the released src/old path must not be blocked by t1's stale lease scope.
  const released = checkWriteGuard({ state, tasks: board, agentId: 'agent-other', agentSessionId: 'sess-other', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/old/file.js' } })
  assert.equal(released, undefined, 'released scope must be writable by its new official owner: ' + released)
  // The current official t1 scope (src/new) is still protected while the lease is active.
  const overlapping = checkWriteGuard({
    state,
    tasks: [board[0], { id: 't2', ownerId: 'agent-other', status: 'in_progress', writeScopes: ['src/new'] }],
    agentId: 'agent-other', agentSessionId: 'sess-other', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/new/file.js' },
  })
  assert.match(String(overlapping), /leased to another active worker session/)
})

test('official board writeScopes [] wins over stale ledger scopes, with ledger fallback only when the board entry is unusable', async () => {
  const { checkWriteGuard } = await import('../lib/acceptance.js')
  const state = createEmptyLedger('root-b2')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/old'], subjectSnapshot: 'T', descriptionSnapshot: 'd', ownerId: 'agent-1', taskStatus: 'in_progress' })
  const board = [{ id: 't1', ownerId: 'agent-1', status: 'in_progress', writeScopes: [] }]
  // Old fallback refilled ownedScopes from ledger ['src/old'] and denied anything else.
  const unrelated = checkWriteGuard({ state, tasks: board, agentId: 'agent-1', agentSessionId: 'sess-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/elsewhere/file.js' } })
  assert.equal(unrelated, undefined, 'explicit [] must not resurrect the stale ledger scope: ' + unrelated)
  assert.equal(checkWriteGuard({ state, tasks: board, agentId: 'agent-1', agentSessionId: 'sess-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/old/file.js' } }), undefined)
  // Board entry unavailable: ledger owner/status/scopes remain the fallback.
  assert.equal(checkWriteGuard({ state, tasks: [], agentId: 'agent-1', agentSessionId: 'sess-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/old/file.js' } }), undefined)
  assert.match(String(checkWriteGuard({ state, tasks: [], agentId: 'agent-1', agentSessionId: 'sess-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/elsewhere/file.js' } })), /outside your assigned task write scopes/)
  // Board entry exists but its writeScopes field is unusable (not an array): ledger scopes fallback applies.
  const unusable = [{ id: 't1', ownerId: 'agent-1', status: 'in_progress' }]
  assert.equal(checkWriteGuard({ state, tasks: unusable, agentId: 'agent-1', agentSessionId: 'sess-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/old/file.js' } }), undefined)
  assert.match(String(checkWriteGuard({ state, tasks: unusable, agentId: 'agent-1', agentSessionId: 'sess-1', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/elsewhere/file.js' } })), /outside your assigned task write scopes/)
})

test('planAdvance treats reconciliation_required leases as frozen write-scope occupancy until resolved', () => {
  const state = createEmptyLedger('root-b3')
  applyPlan(state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/frozen'], subjectSnapshot: 'T1', descriptionSnapshot: 'd1' })
  applyPlan(state, { taskId: 't2', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/frozen'], subjectSnapshot: 'T2', descriptionSnapshot: 'd2' })
  state.dispatches.t1 = { taskId: 't1', status: 'reconciliation_required', sessionId: 'sess-old', writeScopes: ['src/frozen'] }
  const board = [
    { id: 't1', status: 'in_progress', ready: false, writeScopes: ['src/frozen'] },
    { id: 't2', status: 'pending', ready: true, writeScopes: ['src/frozen'] },
  ]
  const r1 = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 3 })
  assert.equal(r1.selected.some(x => x.taskId === 't2'), false, 'an overlapping pending task must not be dispatched into a frozen scope')
  assert.match(r1.skipped.find(x => x.taskId === 't2')?.reason ?? '', /writeScopes overlap active/)
  // Frozen occupancy keeps the lease's issued scope even when the board scope shrank.
  const shrunkBoard = [
    { id: 't1', status: 'in_progress', ready: false, writeScopes: ['src/new'] },
    { id: 't2', status: 'pending', ready: true, writeScopes: ['src/frozen'] },
  ]
  const r2 = planAdvance({ boardTasks: shrunkBoard, ledgerState: state, root: '/tmp', maxParallel: 3 })
  assert.equal(r2.selected.some(x => x.taskId === 't2'), false)
  // Once the reconciliation is resolved (lease no longer frozen), the pending task becomes schedulable.
  state.dispatches.t1.status = 'done'
  const r3 = planAdvance({ boardTasks: shrunkBoard, ledgerState: state, root: '/tmp', maxParallel: 3 })
  assert.equal(r3.selected.some(x => x.taskId === 't2'), true)
})
