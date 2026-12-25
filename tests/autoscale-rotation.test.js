import test from 'node:test'
import assert from 'node:assert/strict'

import { createLedgerStore, applyPlan, applyLedgerEvent } from '../lib/ledger.js'
import { createTeamOrchestrateTool } from '../lib/orchestrate-tool.js'
import { createRoleRegistry } from '../lib/roles.js'
import { completedTasksForMember, rotationDecisionForMember, ensurePool } from '../lib/member-pool.js'

const ROOT_ID = 'lead-autoscale'
const BASE_NOW = 1_800_000_000_000

function setupFixture({ tasks = [], maxActiveSubagents = 20, approvalPolicy, contextRatioFor, now = BASE_NOW, events = [] } = {}) {
  const rootPath = '/ws-autoscale-' + Math.random().toString(36).slice(2)
  const clock = { value: now }
  const calls = { startActivation: [], sendMessage: [], updateTask: [], interrupt: [], steer: [] }
  const activated = []
  const board = tasks.map(t => ({
    id: t.id, subject: 'Task ' + t.id, description: 'Do ' + t.id,
    status: t.status ?? 'pending', ready: t.ready !== false,
    writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'],
    revision: t.revision ?? 1, blockedBy: t.blockedBy ?? [],
    ...(t.ownerId !== undefined ? { ownerId: t.ownerId } : {}),
  }))
  const rootAgent = {
    id: ROOT_ID,
    status: 'idle',
    session: { id: ROOT_ID, header: { origin: 'ui', cwd: rootPath }, seq: 0, inheritedEventCount: 0, async readEvents() { return [] } },
    model: { current: () => ({ provider: 'provider-a', model: 'model-a' }) },
    steer(message) { calls.steer.push(message) },
  }
  const liveAgents = () => [rootAgent, ...activated]
  const ctx = {
    get(name) {
      if (name === 'approval') return approvalPolicy === undefined ? undefined : { config: { policy: approvalPolicy } }
      return undefined
    },
    workingDirectory: { defaultDirectory: rootPath, get: () => rootPath, async ensure() { return rootPath } },
    agents: { get: id => liveAgents().find(a => a.id === id), list: () => liveAgents() },
    subagents: {
      rootOf: () => rootAgent,
      namesOf: () => ({ parent: 'lead', self: 'builder-1' }),
      maxActiveSubagents,
      async startActivation(req) {
        calls.startActivation.push(req)
        const child = {
          id: req.childId, status: 'running',
          session: { id: req.childId, header: { origin: 'subagent', parentSession: ROOT_ID, cwd: rootPath }, async readEvents() { return [] } },
        }
        activated.push(child)
        return { result: new Promise(() => {}), childId: req.childId }
      },
      async sendMessage(_root, childId, content) { calls.sendMessage.push({ childId, text: content?.[0]?.text }) },
      interrupt(id, authority) { calls.interrupt.push({ id, authority }) },
    },
    agentTeams: {
      listTasks: () => board,
      getTask: (_a, id) => {
        const task = board.find(t => t.id === id)
        if (!task) throw new Error('not found: ' + id)
        return task
      },
      async updateTask(_a, req) {
        calls.updateTask.push(req)
        const task = board.find(t => t.id === req.taskId)
        if (!task) throw new Error('not found: ' + req.taskId)
        if (req.action === 'reassign') { task.ownerId = req.owner; task.status = 'in_progress' }
        if (req.action === 'complete') task.status = 'completed'
        if (req.action === 'reopen') { task.status = 'in_progress'; task.ownerId = undefined }
        task.revision += 1
        return task
      },
    },
    tools: { execute: async () => ({ results: [] }) },
    logger: { warn() {} },
  }
  const ledgerStore = createLedgerStore({ persist: false })
  const rec = ledgerStore.ensure(ROOT_ID, rootPath)
  for (const t of tasks) {
    applyPlan(rec.state, {
      taskId: t.id, mode: t.mode ?? 'machine', criteria: [{ id: 'c1', description: 'works', checkIds: ['unit'] }],
      writeScopes: t.writeScopes ?? ['src/' + t.id + '.js'], domainTags: t.domainTags, role: t.role ?? 'builder',
      subjectSnapshot: 'Task ' + t.id, descriptionSnapshot: 'Do ' + t.id, taskStatus: t.status ?? 'pending',
      ownerId: t.ownerId, taskRevision: t.revision,
    })
  }
  for (const event of typeof events === 'function' ? events(rec) : events) applyLedgerEvent(rec.state, event)
  const roles = createRoleRegistry({ ledgerStore, ctx })
  const tool = createTeamOrchestrateTool({
    ctx, ledgerStore, roles, enabled: () => true,
    now: () => clock.value, contextRatioFor, autoDebounceMs: 5,
  })
  return { tool, ledgerStore, rec, roles, board, rootAgent, calls, activated, ctx, clock }
}

function execFor(agent) {
  return { agent, signal: new AbortController().signal }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function enableAutoScale(f, { enabled = true } = {}) {
  if (enabled) {
    const res = await f.tool.execute({ action: 'set_pool_config', autoScale: true }, execFor(f.rootAgent))
    assert.match(res.text, /autoScale=true/)
  }
  f.tool.autoController.setEnabled(ROOT_ID, true, { wallClockMs: 600_000, maxAttempts: 5 })
}

async function cycle(f, advanceMs = 0) {
  f.clock.value += advanceMs
  f.tool.autoController.trigger(ROOT_ID)
  await sleep(60)
}

function readyTasks(ids, prefix = 'r') {
  return ids.map(i => {
    const id = prefix + i
    return { id, status: 'pending', ready: true, mode: 'machine', writeScopes: ['src/' + id + '.js'], domainTags: ['ui'] }
  })
}

function seededBusyBuilder(numerator = 't-busy', memberId = 'builder-1') {
  return [
    { type: 'pool_member', memberId, role: 'builder', domainTags: ['ui'] },
    {
      type: 'dispatch_lease', taskId: numerator, attempt: 1, status: 'acked', role: 'builder',
      memberId, sessionId: 'sess-' + memberId, dispatchKey: 'DK-' + numerator,
      writeScopes: ['src/' + numerator + '.js'], startedAt: BASE_NOW - 1000, leaseExpiresAt: BASE_NOW + 30 * 60_000,
    },
  ]
}

test('autoScale adds +1 member per cycle from the autoController path, honours 30s cooldown and stops at the pool soft limit', async () => {
  const tasks = [
    { id: 't-busy', status: 'in_progress', ready: false, ownerId: 'sess-builder-1', mode: 'machine', writeScopes: ['src/t-busy.js'], domainTags: ['ui'] },
    ...readyTasks([1, 2, 3, 4, 5, 6, 7, 8]),
  ]
  const f = setupFixture({ tasks, events: seededBusyBuilder() })
  try {
    assert.equal(ensurePool(f.rec.state).config.autoScale, false, 'autoScale defaults to false')
    await enableAutoScale(f)

    await cycle(f) // cycle 1: advances 2 tasks but cannot create members; autoScale adds builder-2
    const membersAfterFirst = Object.keys(f.rec.state.pool.members).sort()
    assert.deepEqual(membersAfterFirst, ['builder-1', 'builder-2'])
    assert.equal(f.calls.startActivation.length, 1, 'only the auto-scale member enters a fresh session')
    assert.equal(f.rec.state.dispatches.r1.memberId, 'builder-2')
    assert.equal(f.rec.state.dispatches.r1.status, 'acked')
    assert.equal(f.board.find(t => t.id === 'r1').status, 'in_progress')
    assert.equal(f.board.find(t => t.id === 'r2').status, 'pending', 'the advance pass alone must not grow the roster while autoScale is on')

    await cycle(f, 0) // same 5s check window: no new auto-scale evaluation
    assert.deepEqual(Object.keys(f.rec.state.pool.members).sort(), ['builder-1', 'builder-2'])
    assert.equal(f.calls.startActivation.length, 1)

    await cycle(f, 5_000) // cycle 2 inside the 30s cooldown: no second expansion
    assert.deepEqual(Object.keys(f.rec.state.pool.members).sort(), ['builder-1', 'builder-2'])
    assert.equal(f.calls.startActivation.length, 1, 'cooldown suppresses repeat expansion')
    assert.equal(f.rec.state.dispatches.r2, undefined)

    // Four more checks past the cooldown reach the soft limit of 6 active logical members.
    for (let i = 0; i < 4; i++) await cycle(f, 31_000)
    const active = Object.values(f.rec.state.pool.members).filter(m => m.retired !== true)
    assert.equal(active.length, 6, 'pool grows one member per cycle up to the soft limit')
    assert.deepEqual(active.map(m => m.id).sort(), ['builder-1', 'builder-2', 'builder-3', 'builder-4', 'builder-5', 'builder-6'])
    assert.equal(f.calls.startActivation.length, 5)
    for (const id of ['r1', 'r2', 'r3', 'r4', 'r5']) assert.equal(f.rec.state.dispatches[id].memberId, 'builder-' + (Number(id.slice(1)) + 1))

    // At the cap the check must not add a 7th member and must remind the Lead exactly once.
    await cycle(f, 31_000)
    assert.equal(Object.values(f.rec.state.pool.members).filter(m => m.retired !== true).length, 6, 'soft limit is never exceeded')
    assert.equal(f.calls.startActivation.length, 5)
    assert.equal(f.calls.steer.length, 1, 'capacity blocker produces one deduped reminder')
    assert.match(f.calls.steer[0].content[0].text, /member pool capacity reached \(6\/6 active logical members\)/)
    assert.equal(f.calls.steer[0].source.kind, 'environment-first-auto-scale')

    await cycle(f, 5_000) // same unresolved blocker again: no repeat reminder
    assert.equal(f.calls.steer.length, 1, 'the same unresolved reason is not reminded twice')
    assert.equal(Object.values(f.rec.state.pool.members).filter(m => m.retired !== true).length, 6)
    assert.equal(f.tool.autoController.getStatus(ROOT_ID).enabled, true, 'autoScale never pauses the scheduler by itself')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('autoScale applies to the scout role as well (reusable roles builder/scout)', async () => {
  const tasks = [
    { id: 't-busy', status: 'in_progress', ready: false, ownerId: 'sess-scout-1', role: 'scout', mode: 'machine', writeScopes: ['src/t-busy.js'], domainTags: ['audit'] },
    { id: 's1', role: 'scout', mode: 'machine', writeScopes: ['src/s1.js'], domainTags: ['audit'] },
    { id: 's2', role: 'scout', mode: 'machine', writeScopes: ['src/s2.js'], domainTags: ['audit'] },
  ]
  const f = setupFixture({
    tasks,
    events: [
      { type: 'pool_member', memberId: 'scout-1', role: 'scout', domainTags: ['audit'] },
      {
        type: 'dispatch_lease', taskId: 't-busy', attempt: 1, status: 'acked', role: 'scout', memberId: 'scout-1',
        sessionId: 'sess-scout-1', dispatchKey: 'DK-t-busy', writeScopes: ['src/t-busy.js'],
        startedAt: BASE_NOW - 1000, leaseExpiresAt: BASE_NOW + 30 * 60_000,
      },
    ],
  })
  try {
    await enableAutoScale(f)
    await cycle(f)
    assert.deepEqual(Object.keys(f.rec.state.pool.members).sort(), ['scout-1', 'scout-2'])
    assert.equal(f.rec.state.dispatches.s1.memberId, 'scout-2', 'autoScale creates the scout role member it needs')
    assert.equal(f.rec.state.pool.members['scout-2'].role, 'scout')
    assert.equal(f.calls.startActivation.length, 1)
    assert.equal(f.board.find(t => t.id === 's2').status, 'pending')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('autoScale never adds a member under approval policy "never" and reminds the Lead only once', async () => {
  const tasks = [
    { id: 't-busy', status: 'in_progress', ready: false, ownerId: 'sess-builder-1', mode: 'machine', writeScopes: ['src/t-busy.js'], domainTags: ['ui'] },
    ...readyTasks([1, 2, 3]),
  ]
  const f = setupFixture({ tasks, approvalPolicy: 'never', events: seededBusyBuilder() })
  try {
    await enableAutoScale(f)
    await cycle(f)
    assert.equal(f.calls.startActivation.length, 0, 'never policy forbids auto-scale spawns')
    assert.equal(Object.keys(f.rec.state.pool.members).length, 1)
    assert.equal(f.board.find(t => t.id === 'r1').status, 'pending')
    assert.equal(f.calls.steer.length, 1)
    assert.match(f.calls.steer[0].content[0].text, /approval policy is "never"/)
    assert.match(f.calls.steer[0].content[0].text, /auto-scale did not add a member/)

    await cycle(f, 5_000)
    assert.equal(f.calls.steer.length, 1, 'nothing is re-reminded while the same blocker persists')
    assert.equal(f.calls.startActivation.length, 0)
    assert.equal(f.tool.autoController.getStatus(ROOT_ID).enabled, true)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('autoScale is blocked by a >5min acceptance backlog, reminds once, and resumes after the backlog clears', async () => {
  const tasks = [
    { id: 't-busy', status: 'in_progress', ready: false, ownerId: 'sess-builder-1', mode: 'machine', writeScopes: ['src/t-busy.js'], domainTags: ['ui'] },
    { id: 't-rep', status: 'pending', ready: false, mode: 'machine', writeScopes: ['src/t-rep.js'], domainTags: ['ui'] },
    ...readyTasks([1, 2, 3]),
  ]
  const f = setupFixture({
    tasks,
    events: (rec) => [
      ...seededBusyBuilder(),
      { type: 'last_summary_meta', taskId: 't-rep', summaryEpoch: rec.state.tasks['t-rep'].workEpoch },
      { type: 'last_summary', taskId: 't-rep', text: 'reported but still waiting for Lead verification' },
    ],
  })
  try {
    f.rec.state.tasks['t-rep'].lastSummaryAt = f.clock.value - 6 * 60_000
    await enableAutoScale(f)
    await cycle(f)
    assert.equal(f.calls.startActivation.length, 0, 'backlog blocks auto-scale')
    assert.equal(Object.keys(f.rec.state.pool.members).length, 1)
    assert.equal(f.calls.steer.length, 1)
    assert.match(f.calls.steer[0].content[0].text, /over 5 minutes ago/)
    assert.match(f.calls.steer[0].content[0].text, /t-rep/)

    await cycle(f, 5_000)
    assert.equal(f.calls.steer.length, 1, 'the unresolved backlog reason is reminded once')
    assert.equal(f.calls.startActivation.length, 0)

    f.rec.state.tasks['t-rep'].lastSummary = '' // acceptance backlog cleared
    await cycle(f, 31_000)
    assert.equal(f.calls.startActivation.length, 1, 'scaling resumes after the backlog clears')
    assert.deepEqual(Object.keys(f.rec.state.pool.members).sort(), ['builder-1', 'builder-2'])
    assert.equal(f.rec.state.dispatches.r1.memberId, 'builder-2')
    assert.equal(f.calls.steer.length, 1, 'no new reminder when the blocker is resolved')
  } finally {
    f.tool.autoController.dispose()
  }
})

test('rotation retires only idle over-context / >8-task members, keeps their tags, and the next dispatch uses a fresh slot and session', async () => {
  const history = []
  const tags = ['ui', 'api', 'docs']
  for (let i = 1; i <= 9; i++) {
    history.push({ id: 'h' + i, status: 'completed', ready: false, mode: 'machine', writeScopes: ['src/h' + i + '.js'], domainTags: [tags[(i - 1) % tags.length]] })
  }
  const tasks = [
    ...history,
    { id: 't-busy', status: 'in_progress', ready: false, ownerId: 'sess-builder-2', mode: 'machine', writeScopes: ['src/t-busy.js'], domainTags: ['core'] },
    ...readyTasks([1, 2]),
  ]
  const f = setupFixture({
    tasks,
    contextRatioFor: (member) => (member.id === 'builder-2' ? 0.9 : (member.id === 'builder-ctx' ? 0.85 : undefined)),
    events: (rec) => [
      { type: 'pool_member', memberId: 'builder-1', role: 'builder', domainTags: ['ui', 'api'] },
      { type: 'pool_member', memberId: 'builder-2', role: 'builder', domainTags: ['core'] },
      { type: 'pool_member', memberId: 'builder-ctx', role: 'builder', domainTags: ['docs'], lastSessionId: 'sess-ctx' },
      ...Array.from({ length: 9 }, (_, i) => ({
        type: 'dispatch_lease', taskId: 'h' + (i + 1), attempt: 1, status: 'done', role: 'builder',
        memberId: 'builder-1', sessionId: 'sess-h' + (i + 1), dispatchKey: 'DK-h' + (i + 1),
        writeScopes: ['src/h' + (i + 1) + '.js'], startedAt: BASE_NOW - 1000,
      })),
      {
        type: 'dispatch_lease', taskId: 't-busy', attempt: 1, status: 'acked', role: 'builder', memberId: 'builder-2',
        sessionId: 'sess-builder-2', dispatchKey: 'DK-t-busy', writeScopes: ['src/t-busy.js'],
        startedAt: BASE_NOW - 1000, leaseExpiresAt: BASE_NOW + 30 * 60_000,
      },
    ],
  })
  try {
    assert.equal(completedTasksForMember(f.rec.state, 'builder-1', new Map(f.board.map(t => [t.id, t]))).length, 9)
    await enableAutoScale(f)
    await cycle(f)

    const members = f.rec.state.pool.members
    assert.equal(members['builder-1'].retired, true, 'idle member with >8 completed tasks is retired')
    assert.match(members['builder-1'].retiredReason, /cumulative completed tasks exceed 8/)
    assert.deepEqual(members['builder-1'].domainTags, ['ui', 'api'], 'rotated slot keeps its domain history')
    assert.equal(members['builder-1'].role, 'builder')
    assert.equal(members['builder-1'].retiredAt, f.clock.value)

    assert.equal(members['builder-ctx'].retired, true, 'idle member above 70% context is retired')
    assert.match(members['builder-ctx'].retiredReason, /context usage 85% exceeds 70%/)
    assert.deepEqual(members['builder-ctx'].domainTags, ['docs'])

    assert.notEqual(members['builder-2'].retired, true, 'a member holding a non-terminal lease is never rotated mid-task')
    assert.equal(members['builder-2'].retiredReason, undefined)
    assert.equal(f.rec.state.dispatches['t-busy'].memberId, 'builder-2')

    // The next dispatch needing a builder creates a fresh slot + fresh session, never the retired one.
    assert.equal(members['builder-3'].role, 'builder')
    assert.equal(members['builder-3'].retired, undefined)
    const r1 = f.rec.state.dispatches.r1
    assert.equal(r1.memberId, 'builder-3')
    assert.equal(f.calls.startActivation.length, 1)
    assert.ok(!['sess-builder-1', 'sess-builder-2', 'sess-ctx', ...Array.from({ length: 9 }, (_, i) => 'sess-h' + (i + 1))].includes(r1.sessionId), 'fresh execution session')
    assert.equal(f.rec.state.members[r1.sessionId].memberId, 'builder-3')
    assert.equal(f.rec.state.members[r1.sessionId].reusedSession, undefined)
    assert.equal(f.rec.state.pool.members['builder-2'].retiredReason, undefined)
  } finally {
    f.tool.autoController.dispose()
  }
})

test('autoScale=false (default) never rotates or auto-scales; the pre-M3b advance behaviour stays intact', async () => {
  const history = []
  for (let i = 1; i <= 9; i++) {
    history.push({ id: 'h' + i, status: 'completed', ready: false, mode: 'machine', writeScopes: ['src/h' + i + '.js'], domainTags: ['ui'] })
  }
  const tasks = [...history, ...readyTasks([1, 2, 3])]
  const f = setupFixture({
    tasks,
    contextRatioFor: (member) => (member.id === 'builder-1' ? 0.95 : 0.9),
    events: (rec) => [
      { type: 'pool_member', memberId: 'builder-1', role: 'builder', domainTags: ['ui'] },
      ...Array.from({ length: 9 }, (_, i) => ({
        type: 'dispatch_lease', taskId: 'h' + (i + 1), attempt: 1, status: 'done', role: 'builder',
        memberId: 'builder-1', sessionId: 'sess-h' + (i + 1), dispatchKey: 'DK-h' + (i + 1),
        writeScopes: ['src/h' + (i + 1) + '.js'], startedAt: BASE_NOW - 1000,
      })),
    ],
  })
  try {
    assert.equal(ensurePool(f.rec.state).config.autoScale, false)
    f.tool.autoController.setEnabled(ROOT_ID, true, { wallClockMs: 600_000, maxAttempts: 5 })
    await cycle(f)

    assert.notEqual(f.rec.state.pool.members['builder-1'].retired, true, 'rotation stays off by default')
    assert.equal(f.rec.state.pool.members['builder-1'].retiredReason, undefined)
    assert.equal(f.calls.steer.length, 0, 'no auto-scale reminders when the switch is off')
    assert.equal(f.calls.startActivation.length, 3, 'the existing advance path still fills ready tasks and creates members as before M3b')
    assert.deepEqual(Object.keys(f.rec.state.pool.members).sort(), ['builder-1', 'builder-2', 'builder-3'])
    assert.deepEqual(f.rec.state.pool.members['builder-1'].domainTags, ['ui'])
  } finally {
    f.tool.autoController.dispose()
  }
})

test('rotationDecisionForMember is a pure guard: leased or retired members are never retired and missing context ratio falls back to task count', () => {
  const state = {
    tasks: { t1: {} },
    dispatches: { t1: { taskId: 't1', memberId: 'builder-1', status: 'acked', sessionId: 's1' } },
    members: {},
  }
  const leased = rotationDecisionForMember(state, { id: 'builder-1', role: 'builder', domainTags: ['ui'] }, { boardById: new Map([['t1', { id: 't1', status: 'in_progress' }]]), contextRatio: 0.99 })
  assert.equal(leased.retire, false)
  assert.equal(leased.leased, true)

  const idleState = {
    tasks: {},
    dispatches: Object.fromEntries(Array.from({ length: 9 }, (_, i) => ['t' + (i + 1), { taskId: 't' + (i + 1), memberId: 'builder-1', status: 'done', sessionId: 's' + i }])),
    members: {},
  }
  const board = new Map(Array.from({ length: 9 }, (_, i) => ['t' + (i + 1), { id: 't' + (i + 1), status: 'completed' }]))
  const byCount = rotationDecisionForMember(idleState, { id: 'builder-1', role: 'builder', domainTags: ['ui'] }, { boardById: board })
  assert.equal(byCount.retire, true)
  assert.equal(byCount.completed, 9)
  const byRatio = rotationDecisionForMember(idleState, { id: 'builder-1', role: 'builder', domainTags: ['ui'] }, { boardById: board, contextRatio: 0.71 })
  assert.ok(byRatio.reasons.some(r => /71% exceeds 70%/.test(r)))
  const noRatio = rotationDecisionForMember({ tasks: {}, dispatches: {}, members: {} }, { id: 'builder-9', role: 'builder', domainTags: [] }, { boardById: new Map() })
  assert.equal(noRatio.retire, false, 'no ratio and no completed history means no retirement')
})
