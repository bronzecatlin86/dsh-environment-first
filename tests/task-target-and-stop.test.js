import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createWorkspace, createHostDouble } from './host-double.js'
import { apply as applyEnv } from '../index.js'
import { apply as applyTeam } from '../team.js'
import { sharedLedgerStore } from '../lib/ledger.js'

function buildHarness(root) {
  const host = createHostDouble({ approval: 'allowed-once', shellResult: { exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } } })
  const tools = new Map()
  const guards = []
  const handlers = new Map()
  const tasks = new Map()
  const rootAgent = {
    id: 'root-agent',
    status: 'idle',
    session: { id: 'root-session', header: { origin: 'ui', cwd: root }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    steered: [],
    steer(message) { this.steered.push(message) },
  }
  const ctx = {
    ...host.ctx,
    workingDirectory: { defaultDirectory: root, get: () => root, ensure: async () => root },
    tools: { register(def) { tools.set(def.name, def); return () => {} }, guard(fn) { guards.push(fn); return () => {} } },
    agentTeams: {
      isEnabled: () => true, setEnabled() {},
      listTasks: () => [...tasks.values()],
      getTask: (_a, id) => tasks.get(id),
    },
    subagents: { rootOf: (a) => (a === rootAgent ? rootAgent : rootAgent) },
    agents: { list: () => [rootAgent], get: (id) => (id === rootAgent.id ? rootAgent : undefined) },
    systemPrompt: { getSectionOrder: () => 600, section() { return () => {} } },
    logger: { warn() {} },
    on(name, handler) {
      const list = handlers.get(name) ?? []
      list.push(handler)
      handlers.set(name, list)
      return () => {}
    },
  }
  applyEnv(ctx)
  applyTeam(ctx)
  async function emit(name, ...args) {
    for (const handler of handlers.get(name) ?? []) await handler(...args)
  }
  function guard(name, args) {
    for (const g of guards) {
      const d = g({ name, arguments: args, agent: rootAgent })
      if (d !== undefined) return d
    }
    return undefined
  }
  async function call(name, args) {
    const denial = guard(name, args)
    if (denial !== undefined) return { text: denial }
    return tools.get(name).execute(args, { agent: rootAgent, signal: new AbortController().signal, callId: 'c-' + Math.random() })
  }
  return { rootAgent, tools, tasks, ctx, emit, guard, call }
}

test('live complete guard denies after official task subject/description edit even before a session event is processed', async () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    mkdirSync(join(ws.root, '.dsh'), { recursive: true })
    writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, guard: { enabled: false, mode: 'off' }, checks: [{ id: 'unit', command: 'node a.js', kind: 'custom' }] }))
    const h = buildHarness(ws.root)
    h.tasks.set('t1', { id: 't1', subject: 'Original task', description: 'run unit only', status: 'in_progress', ownerId: h.rootAgent.id, writeScopes: ['src/a.js'], revision: 1, blockedBy: [] })
    await h.call('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }] })
    await h.call('verify_environment', { mode: 'current', taskId: 't1' })
    assert.equal(h.guard('team_task_update', { task_id: 't1', action: 'complete' }), undefined)
    // Edit only subject/description; status and owner remain unchanged.
    h.tasks.set('t1', { ...h.tasks.get('t1'), subject: 'Different task', description: 'different acceptance criteria', revision: 2 })
    const denial = h.guard('team_task_update', { task_id: 't1', action: 'complete' })
    assert.match(String(denial), /cannot be marked completed/)
  } finally { ws.remove() }
})

test('Stop guard does not re-steer the Lead on every new turn for the same unchanged task state', async () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    mkdirSync(join(ws.root, '.dsh'), { recursive: true })
    writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, guard: { enabled: false, mode: 'off' }, checks: [{ id: 'unit', command: 'node a.js', kind: 'custom' }] }))
    const h = buildHarness(ws.root)
    h.tasks.set('t1', { id: 't1', subject: 'Task A', description: 'run unit', status: 'in_progress', ownerId: h.rootAgent.id, writeScopes: ['src/a.js'], revision: 1, blockedBy: [] })
    await h.call('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }] })
    await h.call('verify_environment', { mode: 'current', taskId: 't1' })
    // Seed an active dispatch so the stop guard's dispatch loop covers this task even when touched is cleared at the next turn.
    const store = sharedLedgerStore()
    store.commit(h.rootAgent.session.id, ws.root, { type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: 1, sessionId: 'child-1', dispatchKey: 'DK', status: 'acked', writeScopes: ['src/a.js'], leaseExpiresAt: Date.now() + 60_000 })

    await h.emit('session/event', h.rootAgent.session, { type: 'turn/start', data: { turn: 1 } })
    await h.emit('agent/turn-stopping', { agent: h.rootAgent, turn: 1, signal: new AbortController().signal })
    assert.equal(h.rootAgent.steered.length, 1, 'first stop should remind once that valid credentials await complete')

    // New turn: touched resets, but task state/signature is unchanged -> must NOT steer again (would otherwise auto-loop).
    await h.emit('session/event', h.rootAgent.session, { type: 'turn/start', data: { turn: 2 } })
    await h.emit('agent/turn-stopping', { agent: h.rootAgent, turn: 2, signal: new AbortController().signal })
    assert.equal(h.rootAgent.steered.length, 1, 'same task state must not re-steer on a new turn')
  } finally { ws.remove() }
})
