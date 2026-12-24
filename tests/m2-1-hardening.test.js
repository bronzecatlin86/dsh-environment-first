import test from 'node:test'
import assert from 'node:assert/strict'
import { createEmptyLedger, applyPlan, effectiveScopes, applyLedgerEvent } from '../lib/ledger.js'
import { planAdvance } from '../lib/orchestrator.js'
import { extractLatestReportText } from '../lib/dispatch.js'

test('M2.1 A: per-task role stored on ledger and planAdvance dispatches mixed-role DAG without role batching', () => {
  const state = createEmptyLedger('s')
  applyPlan(state, { taskId: 'sc1', mode: 'manual', role: 'scout', criteria: [{ id: 'c1', description: 'find' }] })
  applyPlan(state, { taskId: 'b1', mode: 'machine', role: 'builder', criteria: [{ id: 'c1', description: 'impl', checkIds: ['unit'] }] })
  applyPlan(state, { taskId: 'c1t', mode: 'manual', role: 'critic', criteria: [{ id: 'c1', description: 'review' }] })
  const board = [
    { id: 'sc1', status: 'pending', ready: true },
    { id: 'b1', status: 'pending', ready: true },
    { id: 'c1t', status: 'pending', ready: true },
  ]
  const r = planAdvance({ boardTasks: board, ledgerState: state, root: '/tmp', maxParallel: 3 })
  assert.deepEqual(r.selected.map(x => [x.taskId, x.role]), [['sc1', 'scout'], ['b1', 'builder'], ['c1t', 'critic']])
})

test('M2.1 C: effectiveScopes prefers live official board writeScopes over stale ledger entry for overlap and snapshot', () => {
  const state = createEmptyLedger('s')
  applyPlan(state, { taskId: 't1', mode: 'machine', role: 'builder', criteria: [{ id: 'c', description: 'x', checkIds: ['u'] }], writeScopes: ['src/old'] })
  applyPlan(state, { taskId: 't2', mode: 'machine', role: 'builder', criteria: [{ id: 'c', description: 'x', checkIds: ['u'] }], writeScopes: ['src/new'] })
  // Official board edited t1.writeScopes to src/new overlapping t2
  state.dispatches = { 't1': { taskId: 't1', status: 'acked', writeScopes: ['src/old'] } }
  // Note: activeDispatches use lease writeScopes recorded at dispatch time; once reconciled to board it matches. Verify direct effectiveScopes:
  assert.deepEqual(effectiveScopes({ writeScopes: ['src/edited-live'] }, state.tasks.t1), ['src/edited-live'])
  assert.deepEqual(effectiveScopes(undefined, state.tasks.t1), ['src/old'])
})

test('M2.1 B: extractLatestReportText prefers structured send_message argument over trailing assistant small talk', () => {
  const events = [
    { type: 'assistant/message', time: 100, data: { message: { content: [{ type: 'text', text: 'Let me report to the lead now.' }] } } },
    { type: 'tool/call', time: 120, data: { name: 'send_message', arguments: JSON.stringify({ agent: 'lead', message: 'Found root cause at src/parser.js:42; fix is to guard null opts.' }) } },
    { type: 'tool/result', time: 130, data: {} },
    { type: 'assistant/message', time: 140, data: { message: { content: [{ type: 'text', text: 'Report sent, standing by.' }] } } },
  ]
  const found = extractLatestReportText(events)
  assert.equal(found.source, 'send_message')
  assert.equal(found.text, 'Found root cause at src/parser.js:42; fix is to guard null opts.')
  // Fallback to assistant message when no send_message exists
  const onlyText = extractLatestReportText([{ type: 'assistant/message', time: 10, data: { message: { content: [{ type: 'text', text: 'Direct answer' }] } } }])
  assert.equal(onlyText.text, 'Direct answer')
})
