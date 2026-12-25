import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { createWorkspace } from './host-double.js'
import { createLedgerStore, applyPlan, applyLedgerEvent, createEmptyLedger } from '../lib/ledger.js'
import { evaluateTaskAcceptance, checkWriteGuard, workspaceFingerprint } from '../lib/acceptance.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'

function writeIn(root, rel, content) {
  const p = join(root, rel)
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, content)
}

test('stale explicit credential with mismatched workspaceHash does not shadow a newer matching checkPool PASS', () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    const state = createEmptyLedger('r1')
    applyPlan(state, { taskId: 't1', mode: 'machine', writeScopes: ['src/a.js'], criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }] })
    const wsHash = workspaceFingerprint(ws.root, ['src/a.js']).hash
    const defFp = 'def-1'
    // Old explicit credential recorded at an older snapshot hash.
    applyLedgerEvent(state, {
      type: 'cred',
      credential: { checkId: 'unit', definitionFingerprint: defFp, workspaceHash: 'stale-hash', outcomeKind: 'pass', status: 'PASS', taskRefs: [{ taskId: 't1', workEpoch: state.tasks.t1.workEpoch }] },
    })
    // A newer matching PASS lands in checkPool (e.g. from another task or Lead verify) at current epochStartedSeq.
    applyLedgerEvent(state, {
      type: 'cred',
      credential: { checkId: 'unit', definitionFingerprint: defFp, workspaceHash: wsHash, outcomeKind: 'pass', status: 'PASS', capturedSeq: state.seq },
    })
    const verdict = evaluateTaskAcceptance(state, 't1', { root: ws.root, definitionFingerprints: new Map([['unit', defFp]]) })
    assert.equal(verdict.ok, true, 'expected pool PASS to satisfy task despite stale explicit slot: ' + verdict.reasons.join('; '))
  } finally { ws.remove() }
})

test('board_seen completed marks active dispatch done so subsequent overlapping scopes are not leased to it', () => {
  const state = createEmptyLedger('r1')
  applyPlan(state, { taskId: 't1', mode: 'machine', writeScopes: ['src/a'], criteria: [{ id: 'c', description: 'ok', checkIds: ['unit'] }] })
  applyLedgerEvent(state, {
    type: 'dispatch_lease',
    taskId: 't1', attempt: 1, workEpoch: 1, sessionId: 'sess-w1', dispatchKey: 'DK1', status: 'acked',
    leaseExpiresAt: Date.now() + 60_000,
  })
  applyLedgerEvent(state, { type: 'board_seen', taskId: 't1', status: 'completed', ownerId: 'agent-w1', revision: 3 })
  assert.equal(state.dispatches.t1.status, 'done')
  // isActiveLeaseOwner must now be false, and a new writer on another overlapping task is not blocked by t1 lease.
  const denial = checkWriteGuard({
    state,
    tasks: [
      { id: 't1', ownerId: 'agent-w1', status: 'completed', writeScopes: ['src/a'] },
      { id: 't2', ownerId: 'agent-w2', status: 'in_progress', writeScopes: ['src/a'] },
    ],
    agentId: 'agent-w2', agentSessionId: 'sess-w2', rootId: 'root', root: '/ws', toolName: 'write', args: { file_path: 'src/a/next.js' },
  })
  assert.equal(denial, undefined)
})

test('set_auto halts once with lead-verification-required when a machine builder reported and waits for Lead verify', async () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 2\n' })
  const notes = []
  try {
    const rootSessionId = 'root-auto-verify'
    const ledgerStore = createLedgerStore({ persist: false })
    const rec = ledgerStore.ensure(rootSessionId, ws.root)
    applyPlan(rec.state, { taskId: 't1', mode: 'machine', writeScopes: ['src/a.js'], criteria: [{ id: 'c1', description: 'unit', checkIds: ['unit'] }], subjectSnapshot: 'impl', descriptionSnapshot: 'Fix src/a.js until unit passes' })
    applyLedgerEvent(rec.state, { type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: 1, sessionId: 'child-1', dispatchKey: 'DK1', status: 'acked', writeScopes: ['src/a.js'] })
    applyLedgerEvent(rec.state, { type: 'last_summary', taskId: 't1', text: 'Implemented fix in src/a.js; local test passes.' })
    applyLedgerEvent(rec.state, { type: 'last_summary_meta', taskId: 't1', summaryEpoch: rec.state.tasks.t1.workEpoch })

    const boardTasks = [{ id: 't1', subject: 'impl', description: 'Fix src/a.js until unit passes', status: 'in_progress', ready: false, ownerId: 'child-1', writeScopes: ['src/a.js'] }]
    const childAgent = { id: 'child-1', session: { id: 'child-1' }, status: 'idle' }
    const rootAgent = {
      id: rootSessionId, session: { id: rootSessionId, header: { cwd: ws.root } }, status: 'idle',
      steer(m) { notes.push({ steer: m }) },
    }
    const ctx = {
      agents: { get: id => (id === rootSessionId ? rootAgent : id === 'child-1' ? childAgent : undefined), list: () => [rootAgent, childAgent] },
      agentTeams: {
        listTasks: () => boardTasks,
        getTask: (_a, id) => boardTasks.find(t => t.id === id),
      },
      workingDirectory: { get: () => ws.root },
      logger: { warn() {} },
    }
    const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles: { bySessionId: new Map(), loadRootMembers() {} }, enabled: () => true })
    tool.autoController.setEnabled(rootSessionId, true, { wallClockMs: 60_000, maxAttempts: 5 })
    tool.autoController.trigger(rootSessionId)
    await new Promise(r => setTimeout(r, 600))
    assert.equal(tool.autoController.getStatus(rootSessionId).enabled, false)
    assert.equal(tool.autoController.getStatus(rootSessionId).pausedReason, 'lead-verification-required')
    const haltNotes = notes.filter(n => JSON.stringify(n).includes('lead-verification-required'))
    assert.equal(haltNotes.length, 1)
  } finally { ws.remove() }
})
