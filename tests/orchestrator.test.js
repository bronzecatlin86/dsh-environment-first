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