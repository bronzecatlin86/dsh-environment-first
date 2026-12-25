import test from 'node:test'
import assert from 'node:assert/strict'

import { checkWriteGuard } from '../lib/acceptance.js'
import { applyPlan, createEmptyLedger } from '../lib/ledger.js'
import { runChecks } from '../lib/run.js'
import { createAgent, createHostDouble, createWorkspace } from './host-double.js'

test('maintainer direct manifest write requires maintainer identity + enrolled in_progress scoped task, and never allows ledger writes', () => {
  const state = createEmptyLedger('root-session')
  applyPlan(state, { taskId: 'm1', mode: 'manual', criteria: [{ id: 'c1', description: 'update config' }], writeScopes: ['.dsh/verify.json'] })

  // Ledger is never directly writable, even for the root maintainer.
  assert.match(
    checkWriteGuard({ state, tasks: [], agentId: 'root-session', rootId: 'root-session', root: '/ws', toolName: 'write', args: { file_path: '.dsh/team-ledger/a.json' } }),
    /team-ledger/,
  )

  // Member maintainer explicitly designated.
  state.maintainerId = 'maint-sess'
  const board = [
    { id: 'm1', ownerId: 'maint-sess', status: 'in_progress', writeScopes: ['.dsh/verify.json'] },
    { id: 'other', ownerId: 'member-sess', status: 'in_progress', writeScopes: ['.dsh/verify.json'] },
  ]

  // Non-maintainer member rejected.
  assert.match(
    checkWriteGuard({ state, tasks: board, agentId: 'member-sess', rootId: 'root-session', root: '/ws', toolName: 'write', args: { file_path: '.dsh/verify.json' } }),
    /designated environment maintainer/,
  )

  // Maintainer without an enrolled in_progress scoped task is rejected (task 'other' is not enrolled).
  assert.match(
    checkWriteGuard({ state, tasks: [{ id: 'm1', ownerId: 'other-sess', status: 'pending', writeScopes: ['.dsh/verify.json'] }, board[1]], agentId: 'maint-sess', rootId: 'root-session', root: '/ws', toolName: 'edit', args: { file_path: '.dsh/verify.json' } }),
    /in-progress enrolled maintenance task/,
  )

  // Maintainer with enrolled + owned + in_progress + matching scope allowed.
  assert.equal(
    checkWriteGuard({ state, tasks: board, agentId: 'maint-sess', rootId: 'root-session', root: '/ws', toolName: 'write', args: { file_path: '.dsh/verify.json' } }),
    undefined,
  )
})

test('never approval policy executes zero commands and sends zero approval requests with actionable unblock hint', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({ approvalPolicy: 'never' })
    const check = { id: 't', kind: 'test', command: 'npm test', cwd: '.', timeoutMs: 5000, cost: 'quick', scope: 'local' }
    const result = await runChecks(ctx, workspace.root, [check], { agent: createAgent() })
    assert.equal(result.status, 'BLOCKED')
    assert.equal(calls.approval.length, 0)
    assert.equal(calls.shell.length, 0)
    assert.match(result.results[0].reason, /switch.*approval policy.*"ask"/)
  } finally {
    workspace.remove()
  }
})

test('ask approval policy runs exactly one command per granted one-shot approval', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({ approval: 'allowed-once', approvalPolicy: 'ask' })
    const check = { id: 't', kind: 'test', command: 'npm test', cwd: '.', timeoutMs: 5000, cost: 'quick', scope: 'local' }
    const result = await runChecks(ctx, workspace.root, [check], { agent: createAgent() })
    assert.equal(result.status, 'PASS')
    assert.equal(calls.approval.length, 1)
    assert.equal(calls.shell.length, 1)
  } finally {
    workspace.remove()
  }
})
