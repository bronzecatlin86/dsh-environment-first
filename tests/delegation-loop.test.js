import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { apply } from '../index.js'
import { createLedgerStore, applyLedgerEvent } from '../lib/ledger.js'
import { createTeamAcceptanceTool } from '../lib/acceptance-tool.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createRoleRegistry } from '../lib/roles.js'
import { checkCompleteGuard, workspaceFingerprint } from '../lib/acceptance.js'
import { sharedLedgerStore } from '../lib/ledger.js'
import { createHostDouble } from './host-double.js'

function setupLoop({ approval = 'allowed-once', approvalPolicy = 'ask' } = {}) {
  const rootSessionId = 'lead-p3-loop'
  const wsFiles = {
    'package.json': JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }),
  }
  const wsDir = '/tmp/ef-p3-loop-' + process.pid + '-' + Math.random().toString(36).slice(2)
  const fs = requireFs()
  fs.mkdirSync(join(wsDir, 'src'), { recursive: true })
  fs.writeFileSync(join(wsDir, 'package.json'), wsFiles['package.json'])

  const { ctx: baseCtx } = createHostDouble({
    approval,
    approvalPolicy,
    shellResult: () => ({ exitCode: 0, stdout: { text: 'ok 1 - passing\n# tests 1\n# pass 1\n# fail 0\n' }, stderr: { text: '' } }),
  })
  const tools = new Map()
  const guards = []
  const activated = []
  const sentMessages = []
  const rootAgent = { id: rootSessionId, session: { id: rootSessionId, header: { cwd: wsDir }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const board = []

  const ctx = {
    ...baseCtx,
    get(name) {
      if (name === 'approval') return baseCtx.get('approval')
      if (name === 'subagentModelSelection') return undefined
      return baseCtx.get(name)
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      guard(fn) { guards.push(fn); return () => {} },
      execute: async () => ({ results: [] }),
    },
    on() {},
    workingDirectory: { get: () => wsDir, ensure: async () => wsDir, defaultDirectory: wsDir },
    agents: { get: id => (id === rootSessionId ? rootAgent : activated.find(a => a.id === id)), list: () => [rootAgent, ...activated] },
    subagents: {
      rootOf: a => (a.id === rootSessionId ? a : rootAgent),
      namesOf: () => ({ parent: 'lead', self: 'worker' }),
      maxActiveSubagents: 8,
      async startActivation(req) {
        const child = { id: req.childId, session: { id: req.childId, header: { cwd: wsDir } }, status: 'idle' }
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_a, childId, content) {
        sentMessages.push({ childId, text: content?.[0]?.text })
      },
    },
    agentTeams: {
      listTasks: () => board,
      getTask: (_a, id) => {
        const t = board.find(x => x.id === id)
        if (!t) throw new Error('not found')
        return t
      },
      async updateTask(_a, req) {
        const t = board.find(x => x.id === req.taskId)
        if (req.action === 'reassign') { t.ownerId = req.owner; t.status = 'in_progress' }
        if (req.action === 'complete') t.status = 'completed'
        t.revision += 1
        return t
      },
    },
    logger: { warn() {} },
  }

  // Simulate strict Lead tool guard: reject direct subagent/read/bash/edit for the root Lead.
  guards.push(execution => {
    if (execution.agent?.id === rootSessionId && ['subagent', 'subagent_fork', 'read', 'bash', 'edit', 'write', 'grep', 'glob'].includes(execution.name)) {
      return 'denied for strict Lead'
    }
    return undefined
  })

  apply(ctx)
  const ledgerStore = sharedLedgerStore(ctx.logger)
  ledgerStore.ensure(rootSessionId, wsDir)
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const accTool = createTeamAcceptanceTool({ ctx, ledgerStore, enabled: () => true })
  const orchTool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  tools.set(accTool.name, accTool)
  tools.set(orchTool.name, orchTool)

  // Simulate official board's team_task_create (Lead uses it, allowed).
  const createBoardTask = (args) => {
    const t = { id: 'task-' + (board.length + 1), subject: args.subject, description: args.description, status: 'pending', ready: true, revision: 1, blockedBy: [], writeScopes: args.write_scopes ?? [] }
    board.push(t)
    return t
  }
  return { wsDir, tools, guards, rootAgent, board, ledgerStore, createBoardTask, activated, sentMessages, fs }
}

function requireFs() {
  return {
    mkdirSync: (p, o) => process.getBuiltinModule('node:fs').mkdirSync(p, o),
    writeFileSync: (p, c) => process.getBuiltinModule('node:fs').writeFileSync(p, c),
    rmSync: (p, o) => process.getBuiltinModule('node:fs').rmSync(p, o),
  }
}

test('full dispatch-to-verified-completion loop works for Lead without subagent/read/bash/edit tools', async () => {
  const f = setupLoop({ approvalPolicy: 'ask', approval: 'allowed-once' })
  try {
    const task = f.createBoardTask({ subject: 'Implement feature A', description: 'Change src/a.txt and pass unit', write_scopes: ['src/a.txt'] })
    const exec = { agent: f.rootAgent, signal: new AbortController().signal }

    // Sanity: direct hands-on tools are denied by the simulated Lead guard.
    const guardsDenySub = f.guards.some(fn => fn({ agent: f.rootAgent, name: 'subagent', arguments: {} }) !== undefined)
    assert.equal(guardsDenySub, true)

    const planRes = await f.tools.get('team_acceptance').execute({ action: 'plan', taskId: task.id, role: 'builder', mode: 'machine', checkIds: ['test'], criteria: [{ id: 'c1', description: 'unit passes', checkIds: ['test'] }] }, exec)
    assert.match(planRes.text, /Enrolled/)

    const advRes = await f.tools.get('team_orchestrate').execute({ action: 'advance', taskIds: [task.id] }, exec)
    assert.match(advRes.text, /Dispatched|dispatched|started|advanced|1/i)
    assert.equal(f.activated.length, 1)
    const childId = f.activated[0].id
    assert.equal(task.ownerId, childId)
    assert.equal(task.status, 'in_progress')

    // Member edits a file in workspace and reports via send_message (captured into ledger last_summary).
    writeFileSync(join(f.wsDir, 'src/a.txt'), 'implemented\n')
    const rec = f.ledgerStore.ensure(f.rootAgent.id, f.wsDir)
    applyLedgerEvent(rec.state, { type: 'last_summary', taskId: task.id, text: 'Changed src/a.txt, local npm test passes. Evidence: src/a.txt:1' })
    applyLedgerEvent(rec.state, { type: 'last_summary_meta', taskId: task.id, summaryEpoch: rec.state.tasks[task.id].workEpoch })

    // Before verification: complete guard MUST refuse.
    const beforeVerdict = checkCompleteGuard({ rec, root: f.wsDir, args: { task_id: task.id, action: 'complete' }, getWorkspace: scopes => workspaceFingerprint(f.wsDir, scopes) })
    assert.ok(beforeVerdict, 'cannot complete before verify_environment')

    // Lead inspects instead of reading files directly.
    const inspectRes = await f.tools.get('team_acceptance').execute({ action: 'inspect', taskId: task.id }, exec)
    assert.match(inspectRes.text, /Changed src\/a\.txt/)
    assert.match(inspectRes.text, /MISSING OR STALE/)

    // Lead runs verify_environment on the registered checkIds (mock approval allowed-once).
    const verifyRes = await f.tools.get('verify_environment').execute({ taskId: task.id, checkIds: ['test'] }, exec)
    assert.match(verifyRes.text, /PASS/)

    // Now complete guard allows completion on the official board.
    const afterVerdict = checkCompleteGuard({ rec, root: f.wsDir, args: { task_id: task.id, action: 'complete' }, getWorkspace: scopes => workspaceFingerprint(f.wsDir, scopes) })
    assert.equal(afterVerdict, undefined, 'complete guard should pass after real verify: ' + afterVerdict)
    task.status = 'completed'
    task.revision += 1
    assert.equal(task.status, 'completed')
  } finally {
    f.fs.rmSync(f.wsDir, { recursive: true, force: true })
  }
})

test('under never policy verify_environment returns BLOCKED, grants no credential, and complete guard stays shut', async () => {
  const f = setupLoop({ approvalPolicy: 'never' })
  try {
    const task = f.createBoardTask({ subject: 'Never task', description: 'check', write_scopes: ['src/a.txt'] })
    const exec = { agent: f.rootAgent, signal: new AbortController().signal }
    await f.tools.get('team_acceptance').execute({ action: 'plan', taskId: task.id, role: 'builder', mode: 'machine', checkIds: ['test'], criteria: [{ id: 'c1', description: 'unit', checkIds: ['test'] }] }, exec)
    await f.tools.get('team_orchestrate').execute({ action: 'advance', taskIds: [task.id] }, exec)
    writeFileSync(join(f.wsDir, 'src/a.txt'), 'implemented\n')
    const rec = f.ledgerStore.ensure(f.rootAgent.id, f.wsDir)

    const verifyRes = await f.tools.get('verify_environment').execute({ taskId: task.id, checkIds: ['test'] }, exec)
    assert.match(verifyRes.text, /BLOCKED/)
    assert.match(verifyRes.text, /"never"/)

    const verdict = checkCompleteGuard({ rec, root: f.wsDir, args: { task_id: task.id, action: 'complete' }, getWorkspace: scopes => workspaceFingerprint(f.wsDir, scopes) })
    assert.ok(verdict, 'complete must still be refused under never policy')

    // Repeated verify calls never issue a passing credential.
    for (let i = 0; i < 3; i++) {
      await f.tools.get('verify_environment').execute({ taskId: task.id, checkIds: ['test'] }, exec)
    }
    const verdictAfter = checkCompleteGuard({ rec, root: f.wsDir, args: { task_id: task.id, action: 'complete' }, getWorkspace: scopes => workspaceFingerprint(f.wsDir, scopes) })
    assert.ok(verdictAfter)
  } finally {
    f.fs.rmSync(f.wsDir, { recursive: true, force: true })
  }
})
