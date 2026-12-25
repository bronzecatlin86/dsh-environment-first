import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createWorkspace, createHostDouble } from './host-double.js'
import { apply as applyEnv } from '../index.js'
import { apply as applyTeam } from '../team.js'
import { applyLedgerEvent, applyPlan, createEmptyLedger, sharedLedgerStore, taskTargetChanged } from '../lib/ledger.js'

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

test('advance records official-target-change before board_seen so a skipped task keeps its complete guard closed', async () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    mkdirSync(join(ws.root, '.dsh'), { recursive: true })
    writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, guard: { enabled: false, mode: 'off' }, checks: [{ id: 'unit', command: 'node a.js', kind: 'custom' }] }))
    const h = buildHarness(ws.root)
    h.tasks.set('t1', { id: 't1', subject: 'Original task', description: 'run unit only', status: 'in_progress', ownerId: 'child-1', writeScopes: ['src/a.js'], revision: 1, blockedBy: [] })
    await h.call('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }] })
    const store = sharedLedgerStore()
    // Active dispatch makes planAdvance skip the task, but its board sync still runs.
    store.commit(h.rootAgent.session.id, ws.root, { type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: 1, sessionId: 'child-1', dispatchKey: 'DK-1', status: 'acked', writeScopes: ['src/a.js'], leaseExpiresAt: Date.now() + 60_000 })
    await h.call('verify_environment', { mode: 'current', taskId: 't1' })
    assert.equal(h.guard('team_task_update', { task_id: 't1', action: 'complete' }), undefined)

    const before = store.ensure(h.rootAgent.session.id, ws.root).state.tasks.t1.workEpoch
    // Edit only subject/description on the official board; no session/event is triggered.
    h.tasks.set('t1', { ...h.tasks.get('t1'), subject: 'Different task', description: 'different acceptance criteria', revision: 2 })
    assert.match(String(h.guard('team_task_update', { task_id: 't1', action: 'complete' })), /cannot be marked completed/)

    await h.call('team_orchestrate', { action: 'advance' })
    const after = store.ensure(h.rootAgent.session.id, ws.root).state.tasks.t1.workEpoch
    assert.equal(after, before + 1, 'advance must bump workEpoch on official-target-change before snapshotting the board')
    assert.match(String(h.guard('team_task_update', { task_id: 't1', action: 'complete' })), /cannot be marked completed/)

    // A second advance with no new target change must not bump the epoch again.
    await h.call('team_orchestrate', { action: 'advance' })
    assert.equal(store.ensure(h.rootAgent.session.id, ws.root).state.tasks.t1.workEpoch, before + 1)
  } finally { ws.remove() }
})

test('advance keeps PASS credentials valid for an unmodified enrolled task while invalidating a modified one', async () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n', 'src/b.js': 'export const b = 1\n' })
  try {
    mkdirSync(join(ws.root, '.dsh'), { recursive: true })
    writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, guard: { enabled: false, mode: 'off' }, checks: [{ id: 'unit', command: 'node a.js', kind: 'custom' }] }))
    const h = buildHarness(ws.root)
    h.tasks.set('t1', { id: 't1', subject: 'Task A', description: 'run unit A', status: 'in_progress', ownerId: 'child-1', writeScopes: ['src/a.js'], revision: 1, blockedBy: [] })
    h.tasks.set('t2', { id: 't2', subject: 'Task B', description: 'run unit B', status: 'in_progress', ownerId: 'child-2', writeScopes: ['src/b.js'], revision: 1, blockedBy: [] })
    await h.call('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }] })
    await h.call('team_acceptance', { action: 'plan', taskId: 't2', criteria: [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }] })
    const store = sharedLedgerStore()
    store.commit(h.rootAgent.session.id, ws.root, { type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: 1, sessionId: 'child-1', dispatchKey: 'DK-1', status: 'acked', writeScopes: ['src/a.js'], leaseExpiresAt: Date.now() + 60_000 })
    store.commit(h.rootAgent.session.id, ws.root, { type: 'dispatch_lease', taskId: 't2', attempt: 1, workEpoch: 1, sessionId: 'child-2', dispatchKey: 'DK-2', status: 'acked', writeScopes: ['src/b.js'], leaseExpiresAt: Date.now() + 60_000 })
    await h.call('verify_environment', { mode: 'current', taskId: 't1' })
    await h.call('verify_environment', { mode: 'current', taskId: 't2' })
    assert.equal(h.guard('team_task_update', { task_id: 't1', action: 'complete' }), undefined)
    assert.equal(h.guard('team_task_update', { task_id: 't2', action: 'complete' }), undefined)

    const epochBefore = store.ensure(h.rootAgent.session.id, ws.root).state.tasks.t1.workEpoch
    h.tasks.set('t2', { ...h.tasks.get('t2'), subject: 'Task B edited', revision: 2 })
    await h.call('team_orchestrate', { action: 'advance' })

    assert.equal(store.ensure(h.rootAgent.session.id, ws.root).state.tasks.t1.workEpoch, epochBefore, 'unmodified task must not bump epoch')
    assert.equal(store.ensure(h.rootAgent.session.id, ws.root).state.tasks.t2.workEpoch, epochBefore + 1, 'modified task must bump epoch')
    assert.equal(h.guard('team_task_update', { task_id: 't1', action: 'complete' }), undefined, 'unmodified task credentials stay valid after advance')
    assert.match(String(h.guard('team_task_update', { task_id: 't2', action: 'complete' })), /cannot be marked completed/)
  } finally { ws.remove() }
})

// Target snapshot states that must never let an old PASS survive a board_seen overwrite.
const TARGET_SNAPSHOT_VARIANTS = [
  { name: 'never-captured snapshots', plan: {}, board: { subject: 'Task A', description: 'Run unit only' } },
  { name: 'partial capture (subject only)', plan: { subjectSnapshot: 'Task A' }, board: { subject: 'Task A', description: 'Run unit only' }, edit: { description: 'Edited criteria only' } },
  { name: 'captured empty-string snapshots', plan: { subjectSnapshot: '', descriptionSnapshot: '' }, board: { subject: '', description: '' }, initialPassValid: true },
  { name: 'captured whitespace snapshots', plan: { subjectSnapshot: '   ', descriptionSnapshot: ' \t ' }, board: { subject: '   ', description: ' \t ' }, initialPassValid: true },
  // A pre-marker ledger record: old applyPlan fabricated sha256('') fingerprints for missing snapshots.
  { name: 'legacy fabricated empty fingerprints without capture markers', plan: { subjectSnapshot: '', descriptionSnapshot: '' }, board: { subject: '', description: '' }, legacy: true },
]

async function exerciseSnapshotInvalidation(path, variant) {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    mkdirSync(join(ws.root, '.dsh'), { recursive: true })
    writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, guard: { enabled: false, mode: 'off' }, checks: [{ id: 'unit', command: 'node a.js', kind: 'custom' }] }))
    const h = buildHarness(ws.root)
    if (path === 'event') await h.emit('agent/created', { agent: h.rootAgent, source: 'resume' })
    h.tasks.set('t1', { id: 't1', ...variant.board, status: 'in_progress', ownerId: h.rootAgent.id, writeScopes: ['src/a.js'], revision: 1, blockedBy: [] })
    const store = sharedLedgerStore()
    const rec = store.ensure(h.rootAgent.session.id, ws.root)
    applyPlan(rec.state, { taskId: 't1', mode: 'machine', criteria: [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }], writeScopes: ['src/a.js'], taskStatus: 'in_progress', ownerId: h.rootAgent.id, taskRevision: 1, ...variant.plan })
    if (variant.legacy) {
      delete rec.state.tasks.t1.subjectCaptured
      delete rec.state.tasks.t1.descriptionCaptured
      rec.state.tasks.t1.subjectFingerprint = createHash('sha256').update('').digest('hex')
      rec.state.tasks.t1.descriptionFingerprint = createHash('sha256').update('').digest('hex')
    }
    await h.call('verify_environment', { mode: 'current', taskId: 't1', checkIds: ['unit'] })
    assert.ok(rec.state.tasks.t1.credentials?.unit, variant.name + ': test setup must hold an old PASS credential')
    if (variant.initialPassValid) {
      assert.equal(h.guard('team_task_update', { task_id: 't1', action: 'complete' }), undefined, variant.name + ': a fully captured target that still matches keeps PASS valid before the edit')
    }
    if (path === 'advance') {
      store.commit(h.rootAgent.session.id, ws.root, { type: 'dispatch_lease', taskId: 't1', attempt: 1, workEpoch: rec.state.tasks.t1.workEpoch, sessionId: 'child-x', dispatchKey: 'DK-x', status: 'acked', writeScopes: ['src/a.js'], leaseExpiresAt: Date.now() + 60_000 })
    }
    // Silent official-board target edit: no session event is delivered before the next observation path.
    const edit = variant.edit ?? { subject: 'Edited target', description: 'Edited criteria' }
    h.tasks.set('t1', { ...h.tasks.get('t1'), revision: 2, ...edit })
    const before = rec.state.tasks.t1.workEpoch
    const drive = async () => {
      if (path === 'advance') await h.call('team_orchestrate', { action: 'advance' })
      else if (path === 'event') await h.emit('session/event', h.rootAgent.session, { type: 'team/task', data: { task: { ...h.tasks.get('t1') } } })
      else await h.call('team_acceptance', { action: 'status', taskId: 't1' })
    }
    await drive()
    assert.equal(rec.state.tasks.t1.workEpoch, before + 1, variant.name + ' via ' + path + ': the old PASS must be invalidated by an epoch bump before board_seen overwrites the snapshot')
    assert.equal(taskTargetChanged(rec.state.tasks.t1, h.tasks.get('t1')), false, variant.name + ': post-sync snapshot matches again, so only the epoch bump can keep the old PASS stale')
    assert.match(String(h.guard('team_task_update', { task_id: 't1', action: 'complete' })), /cannot be marked completed/, variant.name + ' via ' + path + ': complete guard must stay closed')
    // A second observation is idempotent and must not let the old PASS revive.
    await drive()
    assert.equal(rec.state.tasks.t1.workEpoch, before + 1, variant.name + ' via ' + path + ': repeated observation must not bump again')
    assert.match(String(h.guard('team_task_update', { task_id: 't1', action: 'complete' })), /cannot be marked completed/)
  } finally { ws.remove() }
}

for (const path of ['advance', 'event', 'reconcile']) {
  test('old PASS on legacy/partial/empty/whitespace target snapshots is invalidated before snapshot overwrite via ' + path, async () => {
    for (const variant of TARGET_SNAPSHOT_VARIANTS) await exerciseSnapshotInvalidation(path, variant)
  })
}

test('applyPlan distinguishes never-captured snapshots from captured empty strings and gates taskTargetChanged per field', () => {
  const criteria = [{ id: 'c1', description: 'unit pass', checkIds: ['unit'] }]
  const state = createEmptyLedger('snapshot-capture')
  applyPlan(state, { taskId: 't1', mode: 'machine', criteria })
  assert.equal(state.tasks.t1.subjectCaptured, false)
  assert.equal(state.tasks.t1.descriptionCaptured, false)
  assert.equal(state.tasks.t1.subjectFingerprint, undefined, 'a missing snapshot must not fabricate a captured sha256(\'\') fingerprint')
  assert.equal(state.tasks.t1.descriptionFingerprint, undefined)
  // Without a redeemable credential, an uncaptured snapshot is not treated as a change: board_seen may capture it.
  assert.equal(taskTargetChanged(state.tasks.t1, { subject: 'Task A', description: 'Run unit only' }), false)
  // With an old PASS, an uncaptured snapshot must be treated as changed so the credential is invalidated before overwrite.
  applyLedgerEvent(state, { type: 'cred', credential: { checkId: 'unit', definitionFingerprint: 'def', workspaceHash: 'ws', outcomeKind: 'pass', status: 'PASS', capturedSeq: state.seq, taskRefs: [{ taskId: 't1', workEpoch: state.tasks.t1.workEpoch }] } })
  assert.equal(taskTargetChanged(state.tasks.t1, { subject: 'Task A', description: 'Run unit only' }), true)

  applyPlan(state, { taskId: 't2', mode: 'machine', criteria, subjectSnapshot: '', descriptionSnapshot: '' })
  assert.equal(state.tasks.t2.subjectCaptured, true)
  assert.equal(state.tasks.t2.descriptionCaptured, true)
  assert.equal(typeof state.tasks.t2.subjectFingerprint, 'string')
  assert.equal(taskTargetChanged(state.tasks.t2, { subject: '', description: '' }), false)
  assert.equal(taskTargetChanged(state.tasks.t2, { subject: 'Now named', description: '' }), true)

  applyPlan(state, { taskId: 't3', mode: 'machine', criteria, subjectSnapshot: '   ', descriptionSnapshot: ' \t ' })
  assert.equal(state.tasks.t3.subjectCaptured, true)
  assert.equal(state.tasks.t3.descriptionCaptured, true)
  assert.equal(taskTargetChanged(state.tasks.t3, { subject: '   ', description: ' \t ' }), false)
  assert.equal(taskTargetChanged(state.tasks.t3, { subject: '   ', description: 'real criteria' }), true)
})
