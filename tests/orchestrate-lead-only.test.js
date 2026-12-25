import test from 'node:test'
import assert from 'node:assert/strict'

import { createLedgerStore, applyPlan } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createRoleRegistry } from '../lib/roles.js'

const ROOT_ID = 'lead-root'
const MEMBER_ID = 'builder-member'
const ROOT_PATH = '/ws-orchestrate-lead-only'
const TASK_ID = 't1'

function setupFixture({ resolvableRoot = true } = {}) {
  const calls = { startActivation: [], sendMessage: [], updateTask: [], interrupt: [], ensure: [], listTasks: 0 }
  const activated = []
  const board = [
    {
      id: TASK_ID,
      subject: 'Implement feature',
      description: 'Change src/a.js and report',
      status: 'pending',
      writeScopes: ['src/a.js'],
      revision: 1,
      ready: true,
      blockedBy: [],
    },
  ]
  const rootAgent = {
    id: ROOT_ID,
    status: 'idle',
    session: { id: ROOT_ID, header: { origin: 'ui', cwd: ROOT_PATH }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    model: { current: () => ({ provider: 'provider-a', model: 'model-a' }) },
  }
  const memberAgent = {
    id: MEMBER_ID,
    status: 'idle',
    session: { id: MEMBER_ID, header: { origin: 'subagent', parentSession: ROOT_ID, cwd: ROOT_PATH }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
  }
  const liveAgents = () => (resolvableRoot ? [rootAgent, memberAgent, ...activated] : [memberAgent, ...activated])

  const ctx = {
    get() { return undefined },
    workingDirectory: {
      defaultDirectory: ROOT_PATH,
      get: () => ROOT_PATH,
      async ensure() { calls.ensure.push('ensure'); return ROOT_PATH },
    },
    agents: {
      get: id => liveAgents().find(a => a.id === id),
      list: () => liveAgents(),
    },
    subagents: {
      rootOf: a => (a.id === ROOT_ID ? rootAgent : (resolvableRoot ? rootAgent : undefined)),
      maxActiveSubagents: 8,
      async startActivation(req) {
        calls.startActivation.push(req)
        const child = { id: req.childId, status: 'idle', session: { id: req.childId, header: { origin: 'subagent', parentSession: ROOT_ID, cwd: ROOT_PATH } } }
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_root, childId, content) {
        calls.sendMessage.push({ childId, text: content?.[0]?.text })
      },
      interrupt(id, authority) {
        calls.interrupt.push({ id, authority })
      },
    },
    agentTeams: {
      listTasks: () => { calls.listTasks += 1; return board },
      getTask: (_a, id) => {
        const task = board.find(t => t.id === id)
        if (!task) throw new Error('task not found: ' + id)
        return task
      },
      async updateTask(_a, req) {
        calls.updateTask.push(req)
        const task = board.find(t => t.id === req.taskId)
        if (!task) throw new Error('task not found: ' + req.taskId)
        if (req.action === 'reassign') { task.ownerId = req.owner; task.status = 'in_progress' }
        task.revision += 1
        return task
      },
    },
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }

  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(ROOT_ID, ROOT_PATH)
  applyPlan(rec.state, {
    taskId: TASK_ID,
    mode: 'manual',
    criteria: [{ id: 'c1', description: 'feature works' }],
    writeScopes: ['src/a.js'],
    subjectSnapshot: 'Implement feature',
    descriptionSnapshot: 'Change src/a.js and report',
    role: 'builder',
  })
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled: () => true })
  return { tool, ledgerStore, rec, roles, board, rootAgent, memberAgent, calls }
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

function ledgerSnapshot(rec) {
  return JSON.stringify(rec.state)
}

function boardSnapshot(board) {
  return JSON.stringify(board)
}

test('member calls to advance, retry, cancel and set_auto are rejected with no side effects', async () => {
  const f = setupFixture()
  try {
    const ledgerBefore = ledgerSnapshot(f.rec)
    const boardBefore = boardSnapshot(f.board)
    const attempts = [
      { action: 'advance' },
      { action: 'advance', taskIds: [TASK_ID], maxParallel: 1 },
      { action: 'retry', taskIds: [TASK_ID], note: 'member retry' },
      { action: 'cancel', taskIds: [TASK_ID] },
      { action: 'set_auto', enabled: true, wallClockMs: 60_000, maxAttempts: 1 },
    ]
    for (const args of attempts) {
      const res = await f.tool.execute(args, execFor(f.memberAgent))
      assert.equal(
        res.text,
        'team_orchestrate action "' + args.action + '" is restricted to the Team Lead. Members may only call action "status" or "claim".',
        args.action + ' must be rejected for a non-root member',
      )
      assert.deepEqual(f.calls.startActivation, [], args.action + ' must not spawn a member')
      assert.deepEqual(f.calls.sendMessage, [], args.action + ' must not deliver a dispatch')
      assert.deepEqual(f.calls.updateTask, [], args.action + ' must not mutate the official board')
      assert.deepEqual(f.calls.interrupt, [], args.action + ' must not interrupt a worker')
      assert.deepEqual(f.calls.ensure, [], args.action + ' must not touch the workspace directory')
      assert.equal(ledgerSnapshot(f.rec), ledgerBefore, args.action + ' must not mutate the ledger')
      assert.equal(boardSnapshot(f.board), boardBefore, args.action + ' must not mutate the board')
      assert.equal(f.tool.autoController.getStatus(ROOT_ID).enabled, false, args.action + ' must not toggle auto-advance')
    }
  } finally {
    f.tool.autoController.dispose()
  }
})

test('member status is allowed and read-only', async () => {
  const f = setupFixture()
  try {
    const ledgerBefore = ledgerSnapshot(f.rec)
    const res = await f.tool.execute({ action: 'status' }, execFor(f.memberAgent))
    assert.match(res.text, /^team_orchestrate status \(root lead-roo/)
    assert.match(res.text, /Task t1 \[pending\] role=n\/a dispatch=none/)
    assert.match(res.text, /- c1: feature works/)
    assert.equal(ledgerSnapshot(f.rec), ledgerBefore, 'status must not mutate the ledger')
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.sendMessage, [])
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.interrupt, [])
    assert.deepEqual(f.calls.ensure, [], 'member status must not ensure a workspace directory')
    assert.equal(f.roles.bySessionId.size, 0, 'member status must not load roles into the shared registry')
    assert.equal(f.tool.autoController.getStatus(ROOT_ID).enabled, false)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('root Lead keeps advance, retry, cancel, set_auto and status behavior', async () => {
  const f = setupFixture()
  try {
    const advance = await f.tool.execute({ action: 'advance', taskIds: [TASK_ID] }, execFor(f.rootAgent))
    assert.match(advance.text, /Started t1 \(child [0-9a-f]{8}, model provider-a\/model-a, epoch 1, dk EFT-DK:t1:1:1:[0-9a-f]{8}\)/)
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.calls.sendMessage.length, 1)
    assert.equal(f.calls.updateTask.length, 1)
    assert.equal(f.calls.updateTask[0].action, 'reassign')
    assert.equal(f.board[0].status, 'in_progress')
    assert.equal(f.rec.state.dispatches[TASK_ID].status, 'acked')
    assert.equal(f.rec.state.tasks[TASK_ID].workEpoch, 1)

    const status = await f.tool.execute({ action: 'status' }, execFor(f.rootAgent))
    assert.match(status.text, /Task t1 \[in_progress\] role=builder dispatch=acked \(attempt 1\)/)

    const retry = await f.tool.execute({ action: 'retry', taskIds: [TASK_ID], note: 'lead retry' }, execFor(f.rootAgent))
    assert.match(retry.text, /retried with FRESH worker session/)
    assert.equal(f.calls.startActivation.length, 2)
    assert.equal(f.calls.interrupt.length, 1)
    assert.deepEqual(f.calls.interrupt[0].authority, { kind: 'ancestor', agent: f.rootAgent })
    assert.equal(f.rec.state.tasks[TASK_ID].workEpoch, 2)
    assert.equal(f.rec.state.dispatches[TASK_ID].status, 'acked')

    const cancel = await f.tool.execute({ action: 'cancel', taskIds: [TASK_ID] }, execFor(f.rootAgent))
    assert.match(cancel.text, /lease cancelled and worker interrupted/)
    assert.equal(f.calls.interrupt.length, 2)
    assert.equal(f.rec.state.dispatches[TASK_ID].status, 'cancelled')

    const enable = await f.tool.execute({ action: 'set_auto', enabled: true, wallClockMs: 60_000, maxAttempts: 2 }, execFor(f.rootAgent))
    assert.match(enable.text, /Auto-advance ENABLED/)
    assert.equal(f.tool.autoController.getStatus(ROOT_ID).enabled, true)
    const disable = await f.tool.execute({ action: 'set_auto', enabled: false }, execFor(f.rootAgent))
    assert.match(disable.text, /Auto-advance DISABLED/)
    assert.equal(f.tool.autoController.getStatus(ROOT_ID).enabled, false)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('a member whose root cannot be resolved is refused (fail-closed), not treated as Lead', async () => {
  const f = setupFixture({ resolvableRoot: false })
  try {
    const ledgerBefore = ledgerSnapshot(f.rec)
    const advance = await f.tool.execute({ action: 'advance' }, execFor(f.memberAgent))
    assert.match(advance.text, /could not resolve the Team Lead \(root session\) for this caller \(fail-closed\); refusing to act\./)
    const status = await f.tool.execute({ action: 'status' }, execFor(f.memberAgent))
    assert.match(status.text, /could not resolve the Team Lead \(root session\) for this caller \(fail-closed\); refusing to read the team state\./)
    assert.deepEqual(f.calls.startActivation, [])
    assert.deepEqual(f.calls.updateTask, [])
    assert.deepEqual(f.calls.ensure, [])
    assert.equal(ledgerSnapshot(f.rec), ledgerBefore)
    assert.equal(boardSnapshot(f.board), JSON.stringify([{
      id: TASK_ID,
      subject: 'Implement feature',
      description: 'Change src/a.js and report',
      status: 'pending',
      writeScopes: ['src/a.js'],
      revision: 1,
      ready: true,
      blockedBy: [],
    }]))
  } finally {
    f.tool.autoController.dispose()
  }
})
