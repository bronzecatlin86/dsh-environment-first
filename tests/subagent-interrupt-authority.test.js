import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createWorkspace, createHostDouble } from './host-double.js'
import { apply as applyEnv } from '../index.js'
import { apply as applyTeam } from '../team.js'
import { sharedLedgerStore } from '../lib/ledger.js'

const UNAUTHORIZED = 'subagent "child-1" is not a live descendant of this root: UNAUTHORIZED'

function buildHarness(root, { sessionId, interrupt, child } = {}) {
  const host = createHostDouble({ approval: 'allowed-once' })
  const tools = new Map()
  const guards = []
  const handlers = new Map()
  const tasks = new Map()
  const warnings = []
  const interruptCalls = []
  const rootAgent = {
    id: 'root-agent',
    status: 'idle',
    session: { id: sessionId, header: { origin: 'ui', cwd: root, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } } },
    steered: [],
    steer(message) { this.steered.push(message) },
  }
  const agents = new Map([[rootAgent.id, rootAgent]])
  if (child !== undefined) agents.set(child.id, child)
  const ctx = {
    ...host.ctx,
    workingDirectory: { defaultDirectory: root, get: () => root, ensure: async () => root },
    tools: { register(def) { tools.set(def.name, def); return () => {} }, guard(fn) { guards.push(fn); return () => {} } },
    agentTeams: {
      isEnabled: () => true,
      setEnabled() {},
      listTasks: () => [...tasks.values()],
      getTask: (_agent, id) => tasks.get(id),
    },
    subagents: {
      rootOf: (a) => (a === rootAgent ? rootAgent : rootAgent),
      interrupt(id, authority) {
        interruptCalls.push({ sessionId: id, authority })
        if (typeof interrupt === 'function') return interrupt(id, authority)
        return undefined
      },
    },
    agents: { list: () => [...agents.values()], get: (id) => agents.get(id) },
    systemPrompt: { getSectionOrder: () => 600, section() { return () => {} } },
    logger: { warn(message) { warnings.push(String(message)) } },
    on(name, handler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
      return () => {}
    },
  }
  applyEnv(ctx)
  applyTeam(ctx)
  async function call(name, args) {
    for (const g of guards) {
      const denial = g({ name, arguments: args, agent: rootAgent })
      if (denial !== undefined) return { text: String(denial) }
    }
    return tools.get(name).execute(args, { agent: rootAgent, signal: new AbortController().signal, callId: 'call-' + Math.random() })
  }
  async function planTask(ws, taskId = 't1') {
    tasks.set(taskId, { id: taskId, subject: 'Task A', description: 'run unit', status: 'in_progress', ownerId: 'child-1', writeScopes: ['src/a.js'], revision: 1, blockedBy: [] })
    await call('team_acceptance', { action: 'plan', taskId, criteria: [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }] })
    sharedLedgerStore().commit(rootAgent.session.id, ws.root, {
      type: 'dispatch_lease', taskId, attempt: 1, workEpoch: 1, sessionId: 'child-1', dispatchKey: 'DK-1', status: 'acked', writeScopes: ['src/a.js'], leaseExpiresAt: Date.now() + 60_000,
    })
    warnings.length = 0
  }
  return { rootAgent, tasks, warnings, interruptCalls, call, planTask, store: sharedLedgerStore() }
}

function makeWorkspace() {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  mkdirSync(join(ws.root, '.dsh'), { recursive: true })
  writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, guard: { enabled: false, mode: 'off' }, checks: [{ id: 'unit', command: 'node a.js', kind: 'custom' }] }))
  return ws
}

function assertInterruptAuthority(call, rootAgent) {
  assert.equal(call.sessionId, 'child-1')
  assert.deepEqual(call.authority, { kind: 'ancestor', agent: rootAgent })
  assert.equal(call.authority.agent, rootAgent, 'authority.agent must be the exact live root Agent reference')
  assert.notEqual(call.authority, rootAgent, 'must not pass the bare Agent (kind would be undefined)')
}

test('team_orchestrate retry passes ancestor authority to subagents.interrupt and continues the stop flow', async () => {
  const ws = makeWorkspace()
  try {
    const child = { id: 'child-1', status: 'idle' }
    const h = buildHarness(ws.root, { sessionId: 'root-retry-authority', child })
    await h.planTask(ws)

    const result = await h.call('team_orchestrate', { action: 'retry', taskIds: ['t1'], note: 'retest' })

    assert.equal(h.interruptCalls.length, 1)
    assertInterruptAuthority(h.interruptCalls[0], h.rootAgent)
    assert.match(result.text, /^team_orchestrate retry/)
    assert.doesNotMatch(result.text, /halted|reconciliation_required/, 'a successful interrupt must not leave the task frozen or halt retry')
    assert.equal(h.store.ensure(h.rootAgent.session.id, ws.root).state.dispatches.t1.status, 'cancelled')
  } finally { ws.remove() }
})

test('team_orchestrate cancel passes ancestor authority to subagents.interrupt', async () => {
  const ws = makeWorkspace()
  try {
    const h = buildHarness(ws.root, { sessionId: 'root-cancel-authority' })
    await h.planTask(ws)

    const result = await h.call('team_orchestrate', { action: 'cancel', taskIds: ['t1'] })

    assert.equal(h.interruptCalls.length, 1)
    assertInterruptAuthority(h.interruptCalls[0], h.rootAgent)
    assert.match(result.text, /lease cancelled/)
    assert.match(result.text, /worker interrupted/)
    assert.equal(h.store.ensure(h.rootAgent.session.id, ws.root).state.dispatches.t1.status, 'cancelled')
  } finally { ws.remove() }
})

test('retry interrupt failure is logged as a warning and never spawns a replacement worker', async () => {
  const ws = makeWorkspace()
  try {
    const child = { id: 'child-1', status: 'idle' }
    const h = buildHarness(ws.root, {
      sessionId: 'root-retry-unauthorized',
      child,
      interrupt: () => { throw new Error(UNAUTHORIZED) },
    })
    await h.planTask(ws)

    const result = await h.call('team_orchestrate', { action: 'retry', taskIds: ['t1'] })

    const warn = h.warnings.find(line => line.includes(UNAUTHORIZED))
    assert.ok(warn, 'interrupt failure must be observable through the logger')
    assert.match(warn, /retry/)
    assert.match(warn, /child-1/)
    assert.match(result.text, /reconciliation_required/)
    assert.doesNotMatch(result.text, /retried with FRESH worker/)
    assert.doesNotMatch(result.text, /halted/)
    assert.equal(h.store.ensure(h.rootAgent.session.id, ws.root).state.dispatches.t1.status, 'reconciliation_required')
  } finally { ws.remove() }
})

test('cancel interrupt failure is logged and never claims the worker was interrupted', async () => {
  const ws = makeWorkspace()
  try {
    const h = buildHarness(ws.root, {
      sessionId: 'root-cancel-unauthorized',
      interrupt: () => { throw new Error(UNAUTHORIZED) },
    })
    await h.planTask(ws)

    const result = await h.call('team_orchestrate', { action: 'cancel', taskIds: ['t1'] })

    const warn = h.warnings.find(line => line.includes(UNAUTHORIZED))
    assert.ok(warn, 'interrupt failure must be observable through the logger')
    assert.match(warn, /cancel/)
    assert.match(warn, /child-1/)
    assert.match(result.text, /lease cancelled/)
    assert.doesNotMatch(result.text, /worker interrupted/)
    assert.doesNotMatch(result.text, /halted/)
    assert.equal(h.store.ensure(h.rootAgent.session.id, ws.root).state.dispatches.t1.status, 'cancelled')
  } finally { ws.remove() }
})
