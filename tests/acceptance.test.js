import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { apply as applyEnv } from '../index.js'
import { apply as applyTeam } from '../team.js'
import { createWorkspace, createHostDouble } from './host-double.js'
import { sharedLedgerStore, ledgerFilePath } from '../lib/ledger.js'

function makeSession(id, cwd) {
  return { id, header: { origin: 'ui', cwd }, inheritedEventCount: 0, seq: 0, async readEvents() { return [] } }
}

function buildHarness({ root, sessionId = 'sess-' + Math.random().toString(36).slice(2, 8), shellResult }) {
  const host = createHostDouble({ approval: 'allowed-once', shellResult })
  const tools = new Map()
  const guards = []
  const handlers = new Map()
  const enabled = new Set()
  const boardTasks = new Map()
  const boardByAgent = new Map()
  const members = new Map()
  const rootSession = makeSession(sessionId, root)
  const rootAgent = { id: 'root-agent', session: rootSession, steered: [], steer(m) { this.steered.push(m) } }
  enabled.add(rootAgent.id)

  const ctx = {
    ...host.ctx,
    workingDirectory: { defaultDirectory: root, ensure: async () => root },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      guard(fn) { guards.push(fn); return () => {} },
    },
    agentTeams: {
      isEnabled(agent) { return enabled.has(agent.id) || enabled.has(sessionId) },
      setEnabled() {},
      listTasks() { return [...boardTasks.values()] },
      getTask(_caller, id) {
        const task = boardTasks.get(id)
        if (!task) throw new Error('unknown task ' + id)
        return task
      },
    },
    subagents: { rootOf(agent) { return members.get(agent.id)?.root ?? rootAgent } },
    agents: { get(id) { return [...members.values()].find(m => m.agent.id === id)?.agent ?? (rootAgent.id === id ? rootAgent : undefined) } },
    systemPrompt: { getSectionOrder() { return 600 }, section() { return () => {} } },
    logger: { warn() {} },
    on(name, handler) {
      const list = handlers.get(name) ?? []
      list.push({ handler })
      handlers.set(name, list)
      return () => {}
    },
  }

  applyEnv(ctx)
  applyTeam(ctx)

  function addMember(id) {
    const session = makeSession('child-sess-' + id, root)
    session.header.origin = 'subagent'
    const agent = { id, session, steered: [], steer(m) { this.steered.push(m) } }
    members.set(id, { agent, root: rootAgent })
    enabled.add(id)
    return agent
  }

  function checkTool(toolName, args, agent = rootAgent) {
    for (const guard of guards) {
      const denial = guard({ name: toolName, arguments: args, agent })
      if (denial !== undefined) return denial
    }
    return undefined
  }

  async function callTool(name, args, agent = rootAgent) {
    return tools.get(name).execute(args, { agent, signal: new AbortController().signal, callId: 'c1' })
  }

  return { root, rootAgent, addMember, boardTasks, members, tools, guards, handlers, checkTool, callTool, ctx }
}

test('machine acceptance: complete is hard-gated until verify_environment records real PASS credentials, and stale snapshots are rejected', async () => {
  const ws = createWorkspace({ 'src/a.js': 'export const value = 1\n' })
  try {
    let passNow = true
    const h = buildHarness({
      root: ws.root,
      shellResult: async () => passNow
        ? { exitCode: 0, stdout: { text: '# tests 1\n# pass 1\n' }, stderr: { text: '' } }
        : { exitCode: 1, stdout: { text: 'not ok 1 - broken\n' }, stderr: { text: '' } },
    })
    h.boardTasks.set('t-1', { id: 't-1', subject: 'Change src/a.js', status: 'in_progress', ownerId: 'w1', revision: 1, blockedBy: [], writeScopes: ['src/a.js'] })
    const worker = h.addMember('w1')

    // Unmanaged tasks stay untouched by complete guard.
    assert.equal(h.checkTool('team_task_update', { task_id: 'other', action: 'complete' }, worker), undefined)

    mkdirSync(join(ws.root, '.dsh'), { recursive: true })
    writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node check.js', kind: 'lint' }] }) + '\n')
    const plan = await h.callTool('team_acceptance', {
      action: 'plan', taskId: 't-1', criteria: [{ id: 'c1', description: 'check passes', checkIds: ['unit'] }], writeScopes: ['src/a.js'],
    })
    assert.match(plan.text, /Enrolled task t-1/)

    const denial = h.checkTool('team_task_update', { task_id: 't-1', action: 'complete' }, worker)
    assert.match(denial, /cannot be marked completed/)
    assert.match(denial, /unit/)

    // A FAIL run must NOT issue credentials.
    passNow = false
    const failRun = await h.callTool('verify_environment', { mode: 'current', checkIds: ['unit'], taskId: 't-1' }, worker)
    assert.match(failRun.text, /FAIL/)
    assert.match(h.checkTool('team_task_update', { task_id: 't-1', action: 'complete' }, worker), /cannot be marked completed/)

    // Real PASS on current snapshot issues a credential and unlocks complete.
    passNow = true
    const passRun = await h.callTool('verify_environment', { mode: 'current', checkIds: ['unit'], taskId: 't-1' }, worker)
    assert.match(passRun.text, /Recorded real machine verification results/)
    assert.equal(h.checkTool('team_task_update', { task_id: 't-1', action: 'complete' }, worker), undefined)

    // Changing the workspace after verification invalidates the credential.
    writeFileSync(join(ws.root, 'src/a.js'), 'export const value = 2\n')
    assert.match(h.checkTool('team_task_update', { task_id: 't-1', action: 'complete' }, worker), /cannot be marked completed/)
  } finally {
    ws.remove()
  }
})

test('official reopen and retry advance workEpoch and invalidate prior credentials; manual tasks require Lead sign-off', async () => {
  const ws = createWorkspace({ 'src/b.js': 'ok\n', '.dsh/verify.json': { schema: 2, checks: [{ id: 'unit', command: 'true', kind: 'lint' }] } })
  writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node -e "process.exit(0)"', kind: 'lint' }] }) + '\n')
  try {
    const h = buildHarness({ root: ws.root })
    h.boardTasks.set('m-1', { id: 'm-1', subject: 'Manual task', status: 'in_progress', ownerId: 'w1', revision: 1, blockedBy: [], writeScopes: ['src/b.js'] })
    h.boardTasks.set('r-1', { id: 'r-1', subject: 'Retry task', status: 'in_progress', ownerId: 'w1', revision: 1, blockedBy: [], writeScopes: ['src/b.js'] })
    const worker = h.addMember('w1')

    await h.callTool('team_acceptance', { action: 'plan', taskId: 'm-1', mode: 'manual', criteria: [{ id: 'c1', description: 'docs reviewed' }] })
    const workerTry = await h.callTool('team_acceptance', { action: 'verify', taskId: 'm-1', criterionId: 'c1', evidence: 'worker self approval' }, worker)
    assert.match(workerTry.text, /only be signed by the Team Lead/)
    assert.match(h.checkTool('team_task_update', { task_id: 'm-1', action: 'complete' }, worker), /cannot be marked completed/)
    const leadSign = await h.callTool('team_acceptance', { action: 'verify', taskId: 'm-1', criterionId: 'c1', evidence: 'inspected docs/proposal.md and confirmed claims' })
    assert.match(leadSign.text, /VALID for current snapshot/)
    assert.equal(h.checkTool('team_task_update', { task_id: 'm-1', action: 'complete' }, worker), undefined)

    // Machine task with retry invalidation.
    await h.callTool('team_acceptance', { action: 'plan', taskId: 'r-1', criteria: [{ id: 'c1', description: 'passes', checkIds: ['unit'] }] })
    await h.callTool('verify_environment', { mode: 'current', checkIds: ['unit'], taskId: 'r-1' }, worker)
    assert.equal(h.checkTool('team_task_update', { task_id: 'r-1', action: 'complete' }, worker), undefined)
    const retry = await h.callTool('team_acceptance', { action: 'retry', taskId: 'r-1', note: 'missed edge case' })
    assert.match(retry.text, /Started work epoch 2/)
    assert.match(h.checkTool('team_task_update', { task_id: 'r-1', action: 'complete' }, worker), /cannot be marked completed/)

    // Official board reopen also advances epoch.
    await h.callTool('verify_environment', { mode: 'current', checkIds: ['unit'], taskId: 'r-1' }, worker)
    assert.equal(h.checkTool('team_task_update', { task_id: 'r-1', action: 'complete' }, worker), undefined)
    h.rootAgent.session.inheritedEventCount = 0
    h.rootAgent.session.seq = 0
    h.rootAgent.session.readEvents = async () => [{ type: 'team/mode', data: { enabled: true } }]
    for (const { handler } of h.handlers.get('agent/created')) await handler({ agent: h.rootAgent, source: 'startup' })
    h.boardTasks.get('r-1').status = 'completed'
    for (const { handler: fn } of h.handlers.get('session/event')) fn(h.rootAgent.session, { type: 'team/task', data: { task: h.boardTasks.get('r-1') } })
    h.boardTasks.get('r-1').status = 'pending'
    for (const { handler: fn } of h.handlers.get('session/event')) fn(h.rootAgent.session, { type: 'team/task', data: { task: h.boardTasks.get('r-1') } })
    assert.match(h.checkTool('team_task_update', { task_id: 'r-1', action: 'complete' }, worker), /cannot be marked completed/)
  } finally {
    ws.remove()
  }
})

test('ledger survives a fresh store reload from disk, and write guards block ledger forgery, path escape, maintainer files, and out-of-scope writes', async () => {
  const ws = createWorkspace({ 'src/allowed.js': 'a\n', 'other/out.js': 'b\n', '.dsh/verify.json': JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'true', kind: 'lint' }] }) + '\n' })
  const sessionId = 'sess-persist-fixed-1'
  try {
    const h = buildHarness({ root: ws.root, sessionId })
    h.boardTasks.set('t-1', { id: 't-1', subject: 'Scoped', status: 'in_progress', ownerId: 'w1', revision: 1, blockedBy: [], writeScopes: ['src/allowed.js'] })
    const worker = h.addMember('w1')
    await h.callTool('team_acceptance', { action: 'plan', taskId: 't-1', criteria: [{ id: 'c1', description: 'passes', checkIds: ['unit'] }], writeScopes: ['src/allowed.js'] })

    const forged = h.checkTool('write', { file_path: '.dsh/team-ledger/fake.json' }, worker)
    assert.match(forged, /holds acceptance evidence and cannot be edited/)
    assert.match(h.checkTool('write', { file_path: '.dsh/verify.json' }, worker), /environment maintainer/)
    assert.match(h.checkTool('environment_scaffold', { dryRun: false, planId: 'x' }, worker), /environment maintainer/)
    assert.equal(h.checkTool('environment_scaffold', { dryRun: true }, worker), undefined)
    assert.match(h.checkTool('write', { file_path: '.dsh/verify.json' }, h.rootAgent), /Team Lead does not directly/)
    assert.match(h.checkTool('write', { file_path: 'other/out.js' }, worker), /outside your assigned task write scopes/)
    assert.equal(h.checkTool('edit', { file_path: 'src/allowed.js' }, worker), undefined)
    assert.match(h.checkTool('write', { file_path: '../outside.js' }, worker), /escapes the shared workspace root/)

    const file = ledgerFilePath(ws.root, sessionId)
    assert.equal(existsSync(file), true)
    sharedLedgerStore().records.delete(sessionId)
    const restored = sharedLedgerStore().ensure(sessionId, ws.root)
    assert.equal(restored.healthy, true)
    assert.equal(restored.state.tasks['t-1'].criteria[0].id, 'c1')
  } finally {
    ws.remove()
  }
})