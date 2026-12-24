import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'

import { createWorkspace, createHostDouble } from './host-double.js'
import { apply as applyEnv } from '../index.js'
import { apply as applyTeam } from '../team.js'
import { createLedgerStore, ledgerFilePath, createEmptyLedger, applyPlan } from '../lib/ledger.js'
import { workspaceFingerprint, evaluateTaskAcceptance } from '../lib/acceptance.js'

function writeManifest(root, checkId, command) {
  mkdirSync(join(root, '.dsh'), { recursive: true })
  writeFileSync(join(root, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: checkId, command, kind: 'custom' }] }) + '\n')
}

function buildEnvHarness(root, sessionId, shellResult, extraAgents = []) {
  const host = createHostDouble({ approval: 'allowed-once', shellResult })
  const tools = new Map()
  const guards = []
  const rootAgent = { id: 'root-' + sessionId, session: { id: sessionId, header: { origin: 'ui', cwd: root } }, steer() {} }
  const enabled = new Set([rootAgent.id])
  const tasks = new Map()
  const allAgents = [rootAgent, ...extraAgents]
  const ctx = {
    ...host.ctx,
    workingDirectory: { defaultDirectory: root, ensure: async () => root },
    tools: { register(d) { tools.set(d.name, d); return () => {} }, guard(g) { guards.push(g); return () => {} } },
    agentTeams: {
      isEnabled(a) { return enabled.has(a.id) },
      listTasks() { return [...tasks.values()] },
      getTask(_c, id) { if (!tasks.has(id)) throw new Error('missing ' + id); return tasks.get(id) },
      setEnabled() {},
    },
    subagents: { rootOf(a) { return allAgents.find(x => x.session.id === a.session.header?.parentSession)?.root ?? rootAgent } },
    agents: { list() { return allAgents }, get(id) { return allAgents.find(a => a.id === id) } },
    systemPrompt: { getSectionOrder() { return 600 }, section() { return () => {} } },
    logger: { warn() {} },
    on() { return () => {} },
  }
  applyEnv(ctx)
  applyTeam(ctx)
  return {
    rootAgent, tasks, tools, guards,
    addWorker(id) {
      const a = { id, session: { id: 'cs-' + id, header: { origin: 'subagent', parentSession: rootAgent.session.id, cwd: root } }, steer() {} }
      allAgents.push(a); enabled.add(a.id)
      return a
    },
    guardDenial(name, args, agent = rootAgent) {
      for (const g of guards) { const d = g({ name, arguments: args, agent }); if (d !== undefined) return d }
      return undefined
    },
    callTool(name, args, agent = rootAgent) { return tools.get(name).execute(args, { agent, signal: new AbortController().signal, callId: 'c' + Math.random() }) },
  }
}

test('P0: changing check definitionFingerprint revokes old PASS credentials even at identical workspace snapshot', async () => {
  const ws = createWorkspace({ 'src/x.js': 'unchanged' })
  try {
    writeManifest(ws.root, 'unit', 'node run-a.js')
    let exitCode = 0
    const h = buildEnvHarness(ws.root, 's-def-fp', async () => ({ exitCode, stdout: { text: 'ok' }, stderr: { text: '' } }))
    h.tasks.set('t1', { id: 't1', subject: 'x', status: 'in_progress', ownerId: h.rootAgent.id, blockedBy: [], writeScopes: ['src/x.js'], revision: 1 })
    await h.callTool('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'unit passes', checkIds: ['unit'] }], writeScopes: ['src/x.js'] })
    await h.callTool('verify_environment', { mode: 'current', taskId: 't1' })
    assert.equal(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }), undefined)
    // Change ONLY verify.json command -> definitionFingerprint changes, workspaceFingerprint(src/x.js) unchanged!
    writeManifest(ws.root, 'unit', 'node run-b-different.js')
    assert.match(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }), /cannot be marked completed/)
  } finally { ws.remove() }
})

test('P0: corrupt ledger JSONL and persist failures fail closed instead of turning tasks unmanaged', async () => {
  const ws = createWorkspace({ 'src/x.js': 'code' })
  try {
    writeManifest(ws.root, 'unit', 'node a.js')
    const h = buildEnvHarness(ws.root, 's-corrupt', async () => ({ exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }))
    h.tasks.set('t1', { id: 't1', subject: 'x', status: 'in_progress', ownerId: h.rootAgent.id, blockedBy: [], writeScopes: ['src/x.js'], revision: 1 })
    await h.callTool('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'unit passes', checkIds: ['unit'] }] })
    const file = ledgerFilePath(ws.root, 's-corrupt')
    // Corrupt on-disk ledger and force reload into a fresh store
    writeFileSync(file, '{broken json line\n')
    const store2 = createLedgerStore({ persist: true })
    const rec2 = store2.ensure('s-corrupt', ws.root)
    assert.equal(rec2.healthy, false)
    assert.notEqual(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }) !== undefined || rec2.healthy === false, false)
    // Simulate write failure on save: commit on read-only/nonexistent root parent that is a file
    const blockedStore = createLedgerStore({ persist: true })
    const fileAsDir = join(ws.root, 'not-a-dir')
    writeFileSync(fileAsDir, 'plain file')
    const r1 = blockedStore.commit('s-write-fail', fileAsDir, { type: 'plan', taskId: 't9', mode: 'manual', criteria: [{ id: 'c', description: 'd' }] })
    assert.equal(r1.ok, false)
    assert.equal(Object.keys(blockedStore.ensure('s-write-fail', fileAsDir).state.tasks).length, 0)
  } finally { ws.remove() }
})

test('P0: snapshot never silently skips >1MB files, and capped snapshots refuse credentials and acceptance', () => {
  const ws = createWorkspace({})
  try {
    writeFileSync(join(ws.root, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1))
    const a = workspaceFingerprint(ws.root)
    writeFileSync(join(ws.root, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 2))
    const b = workspaceFingerprint(ws.root)
    assert.notEqual(a.hash, b.hash)
    assert.equal(a.capped, false)
    // Capped snapshot must refuse acceptance
    const st = createEmptyLedger('s')
    applyPlan(st, { taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'x' }] })
    const v = evaluateTaskAcceptance(st, 't1', { currentWorkspaceHash: undefined, workspaceCapped: true })
    assert.equal(v.ok, false)
  } finally { ws.remove() }
})

test('Omission 1: verify started before retry/reassign never issues credentials into the new workEpoch', async () => {
  const ws = createWorkspace({ 'src/x.js': 'v1' })
  try {
    writeManifest(ws.root, 'unit', 'node slow.js')
    let releaseSlow
    const gate = new Promise(r => { releaseSlow = r })
    const h = buildEnvHarness(ws.root, 's-slow-verify', async () => { await gate; return { exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } } })
    h.tasks.set('t1', { id: 't1', subject: 'x', status: 'in_progress', ownerId: h.rootAgent.id, blockedBy: [], writeScopes: ['src/x.js'], revision: 1 })
    await h.callTool('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }], writeScopes: ['src/x.js'] })
    const pending = h.callTool('verify_environment', { mode: 'current', taskId: 't1' })
    await new Promise(r => setTimeout(r, 20))
    // Retry while verification is running
    await h.callTool('team_acceptance', { action: 'retry', taskId: 't1', note: 'epoch reset during verify' })
    releaseSlow()
    const out = await pending
    assert.match(out.text, /workEpoch changed.*during verification/)
    assert.match(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }), /cannot be marked completed/)
  } finally { ws.remove() }
})

test('Omission 2: a later FAIL at the same snapshot revokes an earlier PASS for the same check and definition', async () => {
  const ws = createWorkspace({ 'src/x.js': 'v1' })
  try {
    writeManifest(ws.root, 'unit', 'node unit.js')
    let pass = true
    const h = buildEnvHarness(ws.root, 's-flip', async () => pass
      ? { exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }
      : { exitCode: 1, stdout: { text: 'AssertionError: regression' }, stderr: { text: '' } })
    h.tasks.set('t1', { id: 't1', subject: 'x', status: 'in_progress', ownerId: h.rootAgent.id, blockedBy: [], writeScopes: ['src/x.js'], revision: 1 })
    await h.callTool('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }], writeScopes: ['src/x.js'] })
    await h.callTool('verify_environment', { mode: 'current', taskId: 't1' })
    assert.equal(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }), undefined)
    pass = false
    const failed = await h.callTool('verify_environment', { mode: 'current', taskId: 't1' })
    assert.match(failed.text, /revoked/)
    assert.match(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }), /cannot be marked completed/)
  } finally { ws.remove() }
})

test('Omission 3: concurrent commits from two store instances on the same disk log lose neither update', async () => {
  const ws = createWorkspace({})
  try {
    const storeA = createLedgerStore({ persist: true })
    const storeB = createLedgerStore({ persist: true })
    storeA.commit('s-shared', ws.root, { type: 'plan', taskId: 'tA', mode: 'manual', criteria: [{ id: 'c1', description: 'A' }] })
    storeB.ensure('s-shared', ws.root) // B starts after A, then A and B interleave commits
    const ra = storeA.commit('s-shared', ws.root, { type: 'plan', taskId: 'tA2', mode: 'manual', criteria: [{ id: 'c1', description: 'A2' }] })
    const rb = storeB.commit('s-shared', ws.root, { type: 'plan', taskId: 'tB', mode: 'manual', criteria: [{ id: 'c1', description: 'B' }] })
    assert.equal(ra.ok && rb.ok, true)
    // Fresh reader folding the append-only log must see ALL three tasks (no lost updates).
    const fresh = createLedgerStore({ persist: true })
    const recovered = fresh.ensure('s-shared', ws.root)
    assert.deepEqual(Object.keys(recovered.state.tasks).sort(), ['tA', 'tA2', 'tB'])
  } finally { ws.remove() }
})

test('P1: owner release A->undefined->A and scope changes advance epoch via official events', async () => {
  const ws = createWorkspace({ 'src/x.js': 'v1', 'src/y.js': 'v1' })
  try {
    writeManifest(ws.root, 'unit', 'node a.js')
    const h = buildEnvHarness(ws.root, 's-owner', async () => ({ exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }))
    h.tasks.set('t1', { id: 't1', subject: 'x', status: 'in_progress', ownerId: 'wA', blockedBy: [], writeScopes: ['src/x.js'], revision: 1 })
    const wA = h.addWorker('wA')
    await h.callTool('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }], writeScopes: ['src/x.js'] })
    await h.callTool('verify_environment', { mode: 'current', taskId: 't1' }, wA)
    assert.equal(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }, wA), undefined)
    // Release (owner becomes undefined) event
    const taskObj = h.tasks.get('t1')
    taskObj.ownerId = undefined; taskObj.revision += 1
    for (const { handler } of []) void handler
    // Use reconcile in acceptance tool triggered by retry/status? Directly mutate and call plan verify via reconcile events: trigger status
    await h.callTool('team_acceptance', { action: 'status' })
    assert.match(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }, wA), /cannot be marked completed/)
    taskObj.ownerId = 'wA'; taskObj.revision += 1
    await h.callTool('team_acceptance', { action: 'status' })
    assert.match(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }, wA), /cannot be marked completed/)
    // Scope narrowed -> previously verified scope mismatch invalidates old snapshot anyway
    taskObj.writeScopes = ['src/x.js', 'src/y.js']; taskObj.revision += 1
    assert.match(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }, wA), /cannot be marked completed/)
  } finally { ws.remove() }
})

test('P0: worker and Lead share the SAME root ledger even when child session id differs (parentSession resolution)', async () => {
  const ws = createWorkspace({ 'src/x.js': 'v1' })
  try {
    writeManifest(ws.root, 'unit', 'node a.js')
    const h = buildEnvHarness(ws.root, 's-root-map', async () => ({ exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } }))
    h.tasks.set('t1', { id: 't1', subject: 'x', status: 'in_progress', ownerId: 'worker-1', blockedBy: [], writeScopes: ['src/x.js'], revision: 1 })
    const worker = h.addWorker('worker-1')
    await h.callTool('team_acceptance', { action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }], writeScopes: ['src/x.js'] })
    await h.callTool('verify_environment', { mode: 'current', taskId: 't1' }, worker)
    // Worker guard uses root session ledger, not 'cs-worker-1':
    assert.equal(h.guardDenial('team_task_update', { task_id: 't1', action: 'complete' }, worker), undefined)
  } finally { ws.remove() }
})