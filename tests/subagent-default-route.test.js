import test from 'node:test'
import assert from 'node:assert/strict'

import { applyPlan, createLedgerStore } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createWorkspace } from './host-double.js'

const SUBAGENT_DEFAULT = { provider: 'opendesign', model: 'deepseek-v4.1-flash-eco-1214' }
const ROOT_MODEL = { provider: 'qunu-minimax', model: 'DeepSeek-Flash' }

function fixture({ defaultRoute, modelPool } = {}) {
  const ws = createWorkspace({})
  const rootSessionId = 'root-subagent-default'
  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(rootSessionId, ws.root)
  applyPlan(rec.state, {
    taskId: 't1',
    mode: 'manual',
    writeScopes: ['.artifacts/out'],
    criteria: [{ id: 'c1', description: 'done' }],
  })
  const boardTask = {
    id: 't1', subject: 'probe', description: 'probe', status: 'pending', ready: true,
    revision: 1, blockedBy: [], writeScopes: ['.artifacts/out'],
  }
  const rootAgent = {
    id: rootSessionId,
    session: { id: rootSessionId, header: { cwd: ws.root } },
    model: { current: () => ROOT_MODEL },
  }
  const activations = []
  const ctx = {
    get(name) {
      if (name === 'subagentModelSelection' && defaultRoute !== undefined) {
        return { defaultRoute: () => defaultRoute }
      }
      return undefined
    },
    agents: { get: id => (id === rootSessionId ? rootAgent : undefined), list: () => [rootAgent] },
    agentTeams: {
      listTasks: () => [boardTask],
      getTask: () => boardTask,
      async updateTask(_agent, request) {
        boardTask.ownerId = request.owner
        boardTask.status = 'in_progress'
        boardTask.revision += 1
        return boardTask
      },
    },
    workingDirectory: { get: () => ws.root, ensure: async () => ws.root },
    subagents: {
      rootOf: () => rootAgent,
      maxActiveSubagents: 9,
      async startActivation(request) {
        activations.push(request)
        return { result: Promise.resolve({}) }
      },
      async sendMessage() {},
    },
    logger: { warn() {} },
  }
  const tool = createTeamOrchestrateTool({
    ctx,
    ledgerStore,
    roles: { bySessionId: new Map(), loadRootMembers() {} },
    enabled: () => true,
  })
  return { ws, tool, rootAgent, activations, modelPool }
}

test('team_orchestrate uses the host Default Subagent model when no route is configured', async () => {
  const f = fixture({ defaultRoute: SUBAGENT_DEFAULT })
  try {
    const result = await f.tool.execute(
      { action: 'advance', taskIds: ['t1'] },
      { agent: f.rootAgent, signal: new AbortController().signal },
    )
    assert.equal(f.activations.length, 1)
    assert.deepEqual(f.activations[0].agentOptions, SUBAGENT_DEFAULT)
    assert.match(result.text, /opendesign\/deepseek-v4\.1-flash-eco-1214/)
  } finally {
    f.ws.remove()
  }
})

test('team_orchestrate falls back to the root model when no Default Subagent model is configured', async () => {
  const f = fixture()
  try {
    await f.tool.execute(
      { action: 'advance', taskIds: ['t1'] },
      { agent: f.rootAgent, signal: new AbortController().signal },
    )
    assert.equal(f.activations.length, 1)
    assert.deepEqual(f.activations[0].agentOptions, ROOT_MODEL)
  } finally {
    f.ws.remove()
  }
})

test('team_orchestrate modelPool still overrides the Default Subagent model', async () => {
  const f = fixture({ defaultRoute: SUBAGENT_DEFAULT })
  try {
    await f.tool.execute(
      { action: 'advance', taskIds: ['t1'], modelPool: [{ provider: 'pool', model: 'pool-model' }] },
      { agent: f.rootAgent, signal: new AbortController().signal },
    )
    assert.equal(f.activations.length, 1)
    assert.deepEqual(f.activations[0].agentOptions, { provider: 'pool', model: 'pool-model' })
  } finally {
    f.ws.remove()
  }
})
