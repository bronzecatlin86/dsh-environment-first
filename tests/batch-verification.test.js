import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { apply } from '../index.js'
import { checkCompleteGuard, workspaceFingerprint } from '../lib/acceptance.js'
import { createTeamAcceptanceTool } from '../lib/acceptance-tool.js'
import { sharedLedgerStore } from '../lib/ledger.js'
import { createHostDouble } from './host-double.js'

function setupBatch({ onShell } = {}) {
  const rootSessionId = 'lead-batch'
  const wsDir = '/tmp/ef-batch-' + process.pid + '-' + Math.random().toString(36).slice(2)
  mkdirSync(join(wsDir, 'src/a'), { recursive: true })
  mkdirSync(join(wsDir, 'src/b'), { recursive: true })
  writeFileSync(join(wsDir, 'src/a/file.txt'), 'a before\n')
  writeFileSync(join(wsDir, 'src/b/file.txt'), 'b before\n')
  writeFileSync(join(wsDir, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node --test' } }))

  const host = createHostDouble({
    approval: 'allowed-once',
    approvalPolicy: 'ask',
    shellResult: (spec, calls) => {
      if (typeof onShell === 'function') onShell(spec, calls, wsDir)
      return { exitCode: 0, stdout: { text: 'ok 1 - passing\n# tests 1\n# pass 1\n# fail 0\n' }, stderr: { text: '' } }
    },
  })
  const tools = new Map()
  const guards = []
  const rootAgent = { id: rootSessionId, session: { id: rootSessionId, header: { cwd: wsDir }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } }, model: { current: () => ({ provider: 'p', model: 'm' }) } }
  const board = []
  const ctx = {
    ...host.ctx,
    get(name) {
      if (name === 'approval') return host.ctx.get('approval')
      if (name === 'subagentModelSelection') return undefined
      return host.ctx.get(name)
    },
    tools: {
      register(def) { tools.set(def.name, def); return () => tools.delete(def.name) },
      guard(fn) { guards.push(fn); return () => {} },
      execute: async () => ({ results: [] }),
    },
    on() {},
    workingDirectory: { get: () => wsDir, ensure: async () => wsDir, defaultDirectory: wsDir },
    agents: { get: id => (id === rootSessionId ? rootAgent : undefined), list: () => [rootAgent] },
    subagents: {
      rootOf: a => a,
      namesOf: () => ({ parent: 'lead', self: 'lead' }),
      maxActiveSubagents: 8,
      async sendMessage() {},
      async startActivation() { throw new Error('batch tests must not dispatch workers') },
    },
    agentTeams: {
      listTasks: () => board,
      getTask: (_a, id) => {
        const t = board.find(x => x.id === id)
        if (!t) throw new Error('not found')
        return t
      },
      async updateTask() {},
    },
    logger: { warn() {} },
  }
  apply(ctx)
  const ledgerStore = sharedLedgerStore(ctx.logger)
  ledgerStore.ensure(rootSessionId, wsDir)
  tools.set('team_acceptance', createTeamAcceptanceTool({ ctx, ledgerStore, enabled: () => true }))
  board.push(
    { id: 't1', subject: 'Task A', description: 'change src/a', status: 'in_progress', writeScopes: ['src/a'], revision: 1, blockedBy: [] },
    { id: 't2', subject: 'Task B', description: 'change src/b', status: 'in_progress', writeScopes: ['src/b'], revision: 1, blockedBy: [] },
  )
  const exec = { agent: rootAgent, signal: new AbortController().signal }
  async function call(name, args) {
    return tools.get(name).execute(args, { ...exec, callId: 'c-' + Math.random() })
  }
  function completeDenial(taskId) {
    const rec = ledgerStore.ensure(rootSessionId, wsDir)
    return checkCompleteGuard({ rec, root: wsDir, args: { task_id: taskId, action: 'complete' }, getWorkspace: scopes => workspaceFingerprint(wsDir, scopes) })
  }
  async function enroll() {
    for (const id of ['t1', 't2']) {
      const res = await call('team_acceptance', { action: 'plan', taskId: id, mode: 'machine', checkIds: ['test'], criteria: [{ id: 'c1', description: 'unit passes', checkIds: ['test'] }] })
      assert.match(res.text, /Enrolled/, 'enroll ' + id + ': ' + res.text)
    }
  }
  function cleanup() { rmSync(wsDir, { recursive: true, force: true }) }
  return { wsDir, tools, calls: host.calls, rootAgent, call, completeDenial, enroll, cleanup }
}

test('batch verify_environment signs each task at its own writeScopes snapshot so both complete guards open', async () => {
  const h = setupBatch()
  try {
    await h.enroll()
    const res = await h.call('verify_environment', { taskIds: ['t1', 't2'], checkIds: ['test'] })
    assert.match(res.text, /PASS/)
    assert.match(res.text, /Recorded real machine verification results for task\(s\) t1, t2/)
    assert.equal(h.calls.shell.length, 1, 'the batch must execute the selected check only once')
    assert.equal(h.completeDenial('t1'), undefined, 't1 complete guard must allow after its own snapshot passed: ' + h.completeDenial('t1'))
    assert.equal(h.completeDenial('t2'), undefined, 't2 complete guard must allow after its own snapshot passed: ' + h.completeDenial('t2'))
  } finally { h.cleanup() }
})

test('after a batch verify, editing only src/a invalidates t1 credentials while t2 stays valid', async () => {
  const h = setupBatch()
  try {
    await h.enroll()
    const res = await h.call('verify_environment', { taskIds: ['t1', 't2'], checkIds: ['test'] })
    assert.match(res.text, /PASS/)
    assert.equal(h.completeDenial('t1'), undefined)
    assert.equal(h.completeDenial('t2'), undefined)

    writeFileSync(join(h.wsDir, 'src/a/file.txt'), 'a changed after batch\n')
    assert.match(String(h.completeDenial('t1')), /cannot be marked completed/, 't1 credentials must go stale when its own scope changes')
    assert.equal(h.completeDenial('t2'), undefined, 't2 credentials must survive an unrelated scope change: ' + h.completeDenial('t2'))
  } finally { h.cleanup() }
})

test('a task whose own scope changes while the batch check runs receives no PASS credential', async () => {
  // The check command itself mutates t1's scope during the run.
  const h = setupBatch({ onShell: (_spec, _calls, wsDir) => { writeFileSync(join(wsDir, 'src/a/file.txt'), 'a mutated mid-run\n') } })
  try {
    await h.enroll()
    const res = await h.call('verify_environment', { taskIds: ['t1', 't2'], checkIds: ['test'] })
    assert.match(res.text, /No verification credentials recorded: workspace snapshot changed/)
    assert.match(String(h.completeDenial('t1')), /cannot be marked completed/)
    assert.match(String(h.completeDenial('t2')), /cannot be marked completed/, 'overall snapshot instability must suppress every task credential for this run')
  } finally { h.cleanup() }
})
