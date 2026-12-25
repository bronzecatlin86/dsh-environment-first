import test from 'node:test'
import assert from 'node:assert/strict'

import { formatDispatchHeader, memberSessionContainsDispatchKey } from '../lib/dispatch.js'
import { applyLedgerEvent, applyPlan, createLedgerStore } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createRoleRegistry } from '../lib/roles.js'
import { createHostDouble } from './host-double.js'

const KEY = 'EFT-DK:t1:1:1:abcd1234'
const HEADER = formatDispatchHeader(KEY)

function inboxEvent(inserted) {
  return [{ type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted } }]
}

test('agent/inbox/spliced matches a dispatchKey queued in inserted messages', () => {
  // Real host shape: inserted is UserMessage[] whose content may be a block array or a plain string.
  assert.equal(memberSessionContainsDispatchKey(inboxEvent([{ role: 'user', content: [{ type: 'text', text: HEADER + '\nAssignment for official Team task t1' }] }]), KEY), true)
  assert.equal(memberSessionContainsDispatchKey(inboxEvent([{ role: 'user', content: HEADER + '\nAssignment' }]), KEY), true)
})

test('inbox matching does not mistake unrelated inserted messages or another dispatchKey for the target', () => {
  assert.equal(memberSessionContainsDispatchKey(inboxEvent([{ role: 'user', content: [{ type: 'text', text: 'ordinary queued user message' }] }]), KEY), false)
  assert.equal(memberSessionContainsDispatchKey(inboxEvent([{ role: 'user', content: [{ type: 'text', text: formatDispatchHeader('EFT-DK:t1:1:1:ffffffff') }] }]), KEY), false)
  assert.equal(memberSessionContainsDispatchKey(inboxEvent([]), KEY), false)
  // Legacy shapes must keep working alongside inserted.
  assert.equal(memberSessionContainsDispatchKey([{ type: 'agent/inbox/spliced', data: { items: [{ content: [{ type: 'text', text: HEADER }] }] } }], KEY), true)
  assert.equal(memberSessionContainsDispatchKey([{ type: 'agent/inbox/spliced', data: { messages: [{ content: HEADER }] } }], KEY), true)
})

function setupReconcile(events) {
  const host = createHostDouble()
  const rootSessionId = 'root-inbox'
  const rootAgent = { id: rootSessionId, status: 'idle', session: { id: rootSessionId, header: { origin: 'ui', cwd: '/ws' }, seq: 0, async readEvents() { return [] } } }
  const childAgent = { id: 'child-1', status: 'idle', session: { id: 'child-1', header: { cwd: '/ws' }, async readEvents() { return events } } }
  const sent = []
  const board = [{ id: 't1', subject: 'Task', description: 'desc', status: 'in_progress', ownerId: 'child-1', writeScopes: ['src/a.js'], revision: 1, ready: false, blockedBy: [] }]
  const ctx = {
    ...host.ctx,
    workingDirectory: { defaultDirectory: '/ws', get: () => '/ws', ensure: async () => '/ws' },
    agents: { get: id => (id === rootSessionId ? rootAgent : (id === 'child-1' ? childAgent : undefined)), list: () => [rootAgent, childAgent] },
    subagents: {
      rootOf: a => (a.id === 'child-1' ? rootAgent : a),
      namesOf: () => ({ parent: 'lead', self: 'worker' }),
      async sendMessage(_a, childId, content) { sent.push({ childId, text: content?.[0]?.text }) },
    },
    agentTeams: {
      listTasks: () => board,
      getTask: () => board[0],
      async updateTask() {},
    },
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }
  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(rootSessionId, '/ws')
  applyPlan(rec.state, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'impl' }], writeScopes: ['src/a.js'], subjectSnapshot: 'Task', descriptionSnapshot: 'desc', taskStatus: 'in_progress', ownerId: 'child-1' })
  applyLedgerEvent(rec.state, { type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: rec.state.tasks.t1.workEpoch, sessionId: 'child-1', dispatchKey: KEY, status: 'intent', writeScopes: ['src/a.js'], leaseExpiresAt: Date.now() + 60_000 })
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  return { tool, rootAgent, ledgerStore, rec, sent }
}

test('reconcile acknowledges an intent whose dispatchKey is only queued in the member inbox and never re-delivers it', async () => {
  const h = setupReconcile(inboxEvent([{ role: 'user', content: [{ type: 'text', text: HEADER + '\nAssignment for official Team task t1' }] }]))
  // Pass the startup grace window so absence would deterministically trigger a resend with the same key.
  await new Promise(resolve => setTimeout(resolve, 550))
  const res = await h.tool.execute({ action: 'advance', taskIds: ['t1'] }, { agent: h.rootAgent, signal: new AbortController().signal })
  assert.match(res.text, /confirmed-and-acked/)
  assert.equal(h.rec.state.dispatches.t1.status, 'acked')
  assert.equal(h.sent.length, 0, 'an inbox-queued assignment must not be delivered a second time')
})
