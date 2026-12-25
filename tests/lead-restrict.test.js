import test from 'node:test'
import assert from 'node:assert/strict'

import { apply } from '../team.js'
import { leadToolDenial, LEAD_RESTRICT_DENY } from '../lib/team.js'

function fixture(initialTeamOn = true) {
  const enabledSet = new Set()
  const handlers = new Map()
  const guards = []
  const sections = []
  const agentsList = []
  const calls = { restrict: [], disposed: [] }
  let teamFlag = initialTeamOn
  enabledSet.valueOf()

  function makeAgent(id) {
    const restrictions = []
    const agent = {
      id,
      session: { id, header: {}, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
      steered: [],
      steer(m) { agent.steered.push(m) },
      ctx: {
        tools: {
          restrict(filter) {
            restrictions.push(filter)
            calls.restrict.push([id, filter])
            return () => { restrictions.splice(restrictions.indexOf(filter), 1); calls.disposed.push(id) }
          },
        },
        systemPrompt: { section() {} },
      },
      restrictions,
    }
    agentsList.push(agent)
    return agent
  }

  const root = makeAgent('root')
  const builder = makeAgent('builder')
  const roots = new Map([['builder', root]])
  if (teamFlag) enabledSet.add('root')

  const ctx = {
    agentTeams: {
      isEnabled(a) { return enabledSet.has(a.id) },
      async setEnabled(a, val) {
        if (val) enabledSet.add(a.id); else enabledSet.delete(a.id)
      },
      listTasks: () => [],
      getTask: () => { throw new Error('no task') },
    },
    subagents: { rootOf(a) { return roots.get(a.id) ?? a } },
    agents: { get: id => agentsList.find(a => a.id === id), list: () => agentsList },
    tools: {
      register() {},
      guard(fn) { guards.push(fn); return () => {} },
    },
    systemPrompt: { getSectionOrder: () => 600, section(s) { sections.push(s); return () => {} } },
    logger: { warn() {} },
    on(name, handler) {
      const arr = handlers.get(name) ?? []
      arr.push(handler)
      handlers.set(name, arr)
      return () => {}
    },
    effect(fn) { ctx._cleanup = fn() },
  }

  apply(ctx)
  async function emit(name, ...args) {
    for (const h of handlers.get(name) ?? []) await h(...args)
  }
  return { root, builder, roots, ctx, guards, calls, emit, enabledSet, setTeam: v => (v ? enabledSet.add('root') : enabledSet.delete('root')) }
}

test('leadToolDenial denies hands-on tools and scaffold apply, allows coordination and verification', () => {
  for (const t of ['bash', 'read', 'grep', 'glob', 'edit', 'write', 'apply_patch', 'subagent', 'run_code']) {
    assert.match(leadToolDenial(t, {}), /Team Lead does not directly/)
  }
  assert.match(leadToolDenial('environment_scaffold', { dryRun: false }), /dryRun/)
  assert.equal(leadToolDenial('environment_scaffold', { dryRun: true }), undefined)
  for (const t of ['team_task_create', 'team_task_update', 'team_orchestrate', 'team_acceptance', 'verify_environment', 'environment_audit', 'send_message', 'skill']) {
    assert.equal(leadToolDenial(t, {}), undefined, t + ' should remain allowed')
  }
  assert.ok(!LEAD_RESTRICT_DENY.includes('run_code'), 'restrict deny must never name reserved run_code')
})

test('guard denies Lead hands-on execution in Team but never restricts members, and disposers follow Team toggles', async () => {
  const f = fixture(true)
  const runGuard = (agent, name, args = {}) => {
    for (const g of f.guards) {
      const r = g({ agent, name, arguments: args })
      if (r !== undefined) return r
    }
    return undefined
  }

  // Initially root in Team: restrict applied once on creation via agent/created emit.
  await f.emit('agent/created', { agent: f.root, source: 'startup' })
  assert.equal(f.root.restrictions.length, 1)
  assert.deepEqual(f.root.restrictions[0].deny.includes('bash'), true)

  // Idempotent: reconciling again or repeating events does not stack duplicate restrictions.
  await f.emit('agent/created', { agent: f.root, source: 'resume' })
  assert.equal(f.root.restrictions.length, 1)

  assert.ok(runGuard(f.root, 'bash', { command: 'npm test' }))
  assert.ok(runGuard(f.root, 'read', { file_path: 'a.js' }))
  assert.ok(runGuard(f.root, 'edit', { file_path: 'a.js' }))
  assert.ok(runGuard(f.root, 'environment_scaffold', { dryRun: false }))

  // Members are NOT restricted by Lead policy.
  assert.equal(runGuard(f.builder, 'bash', { command: 'npm test' }), undefined)
  assert.equal(runGuard(f.builder, 'read', { file_path: 'src/a.js' }), undefined)
  assert.equal(f.builder.restrictions.length, 0)

  // Disable Team -> restrict disposer lifted and guard stops intercepting Lead.
  f.setTeam(false)
  await f.emit('session/event', f.root.session, { type: 'team/mode', data: { enabled: false } })
  assert.equal(f.root.restrictions.length, 0)
  assert.equal(runGuard(f.root, 'read', { file_path: 'a.js' }), undefined)

  // Re-enable Team -> re-applied on next reconcile.
  f.setTeam(true)
  await f.emit('session/event', f.root.session, { type: 'team/mode', data: { enabled: true } })
  assert.equal(f.root.restrictions.length, 1)

  // Dispose agent -> restriction lifted.
  await f.emit('agent/disposed', { agent: f.root })
  assert.equal(f.root.restrictions.length, 0)
})
