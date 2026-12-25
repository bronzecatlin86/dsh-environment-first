import test from 'node:test'
import assert from 'node:assert/strict'

import { createLedgerStore, applyLedgerEvent } from '../lib/ledger.js'
import { applyPlan } from '../lib/ledger.js'
import { createTeamAcceptanceTool } from '../lib/acceptance-tool.js'
import { createWorkspace } from './host-double.js'

function fixture(policy = 'never') {
  const ws = createWorkspace({})
  const store = createLedgerStore({ persist: false })
  const rootId = 'root-inspect'
  const boardTasks = [
    { id: 't1', subject: 'Task One', description: 'd1', status: 'in_progress', ready: false, revision: 3, blockedBy: [], writeScopes: ['src/a'], ownerId: 'member-1' },
    { id: 't2', subject: 'Task Two', description: 'd2', status: 'pending', ready: true, revision: 1, blockedBy: [], writeScopes: ['src/b'], ownerId: undefined },
  ]
  const ctx = {
    get(name) {
      if (name === 'approval') return { config: { policy }, overrideOf: () => undefined }
      return undefined
    },
    agents: { get: id => (id === rootId ? { id, session: { id, header: { cwd: ws.root } } } : undefined) },
    subagents: { rootOf: a => (a.session.id === rootId ? a : { id: rootId, session: { id: rootId, header: { cwd: ws.root } } }) },
    workingDirectory: { get: () => ws.root, ensure: async () => ws.root },
    agentTeams: {
      getTask: (_a, id) => boardTasks.find(t => t.id === id),
      listTasks: () => boardTasks,
    },
    logger: { warn() {} },
  }
  const rec = store.ensure(rootId, ws.root)
  const tool = createTeamAcceptanceTool({ ctx, ledgerStore: store, enabled: () => true })
  const lead = { id: rootId, session: { id: rootId, header: { cwd: ws.root } } }
  return { ws, store, rec, tool, lead, rootId }
}

test('inspect is read-only, task-scoped, and marks stale member reports across work epochs', async () => {
  const f = fixture('never')
  try {
    applyPlan(f.rec.state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'done' }], writeScopes: ['src/a'] })
    applyPlan(f.rec.state, { taskId: 't2', mode: 'manual', criteria: [{ id: 'c2', description: 'secret two' }], writeScopes: ['src/b'] })
    applyLedgerEvent(f.rec.state, { type: 'last_summary', taskId: 't1', text: 'Report for T1: modified src/a/index.js' }, 1000)
    applyLedgerEvent(f.rec.state, { type: 'last_summary_meta', taskId: 't1', summaryEpoch: 1 })
    applyLedgerEvent(f.rec.state, { type: 'last_summary', taskId: 't2', text: 'Report for T2 private details' }, 1001)

    // Advance work epoch on t1 to simulate retry making earlier report stale.
    applyLedgerEvent(f.rec.state, { type: 'epoch', taskId: 't1', reason: 'retry' })

    const seqBefore = f.rec.state.seq
    const res = await f.tool.execute({ action: 'inspect', taskId: 't1' }, { agent: f.lead })
    assert.equal(f.rec.state.seq, seqBefore, 'inspect must not append ledger events')
    assert.match(res.text, /Task One/)
    assert.match(res.text, /Report for T1/)
    assert.match(res.text, /\[STALE: from earlier workEpoch 1/)
    assert.match(res.text, /unverified member self-report/)
    assert.doesNotMatch(res.text, /Report for T2 private details/)
    assert.match(res.text, /approval policy: never/)
    assert.match(res.text, /Credentials: MISSING OR STALE/)
  } finally {
    f.ws.remove()
  }
})

test('inspect handles unenrolled and missing tasks cleanly without mutating state', async () => {
  const f = fixture('ask')
  try {
    const res = await f.tool.execute({ action: 'inspect', taskId: 't2' }, { agent: f.lead })
    assert.match(res.text, /NOT enrolled/)
    assert.match(res.text, /unenrolled tasks are never dispatched/)
    const missing = await f.tool.execute({ action: 'inspect', taskId: 'does-not-exist' }, { agent: f.lead })
    assert.match(missing.text, /task not found on official board/)
    assert.equal(Object.keys(f.rec.state.tasks).length, 0)
  } finally {
    f.ws.remove()
  }
})
