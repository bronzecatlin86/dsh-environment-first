import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync, mkdirSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { fork } from 'node:child_process'

import { createWorkspace } from './host-double.js'
import { createLedgerStore, ledgerFilePath, legacyLedgerFilePath, createEmptyLedger, applyLedgerEvent } from '../lib/ledger.js'
import { evaluateTaskAcceptance } from '../lib/acceptance.js'

test('legacy .json ledger migration preserves enrolled criteria, drops old credentials, requires fresh epoch verification, and archives old file', () => {
  const ws = createWorkspace({})
  try {
    const legacy = legacyLedgerFilePath(ws.root, 'legacy-sess')
    mkdirSync(join(ws.root, '.dsh/team-ledger'), { recursive: true })
    writeFileSync(legacy, JSON.stringify({
      schema: 1, rootSessionId: 'legacy-sess', seq: 10,
      tasks: { 'task-9': { taskId: 'task-9', mode: 'machine', criteria: [{ id: 'c1', description: 'pass unit', checkIds: ['unit'] }], workEpoch: 1, epochStartedSeq: 1, writeScopes: ['src'] } },
      checkPool: { 'unit@old#oldhash': [{ checkId: 'unit', definitionFingerprint: 'old', workspaceHash: 'oldhash', outcomeKind: 'pass', seq: 5 }] },
    }))
    const store = createLedgerStore({ persist: true })
    const rec = store.ensure('legacy-sess', ws.root)
    assert.equal(rec.healthy, true)
    assert.equal(rec.migratedLegacy, true)
    assert.equal(rec.state.tasks['task-9'].criteria[0].checkIds[0], 'unit')
    assert.equal(Object.keys(rec.state.checkPool).length, 0)
    assert.equal(existsSync(legacy), false)
    assert.equal(existsSync(legacy + '.migrated.bak'), true)
    // Reopen session again in a brand new store: stays enrolled via .jsonl
    const again = createLedgerStore({ persist: true }).ensure('legacy-sess', ws.root)
    assert.equal(again.state.tasks['task-9'].criteria.length, 1)
  } finally { ws.remove() }
})

test('corrupt JSONL tail (crash mid-append) is healed and keeps ledger healthy; interior corruption fails closed; duplicate eventId is idempotent', () => {
  const ws = createWorkspace({})
  try {
    const store = createLedgerStore({ persist: true })
    store.commit('s-tail', ws.root, { type: 'plan', taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'reviewed doc' }] })
    // Append partial line without newline (simulated process crash)
    appendFileSync(ledgerFilePath(ws.root, 's-tail'), '{"type":"cred","credenti', 'utf8')
    const store2 = createLedgerStore({ persist: true })
    const rec2 = store2.ensure('s-tail', ws.root)
    assert.equal(rec2.healthy, true)
    assert.equal(rec2.recoveredTail, true)
    assert.equal(rec2.state.tasks.t1.criteria[0].id, 'c1')
    // Subsequent commit must cleanly append a new line and remain replayable
    const after = store2.commit('s-tail', ws.root, { type: 'plan', taskId: 't2', mode: 'manual', criteria: [{ id: 'c1', description: 'second task' }] })
    assert.equal(after.ok, true)
    const replay = createLedgerStore({ persist: true }).ensure('s-tail', ws.root)
    assert.equal(replay.healthy, true)
    assert.deepEqual(Object.keys(replay.state.tasks).sort(), ['t1', 't2'])

    // Idempotency: re-appending identical eventId twice only applies once
    store2.commit('s-idem', ws.root, { type: 'plan', eventId: 'ev-unique-1', taskId: 't9', mode: 'manual', criteria: [{ id: 'c1', description: 'd' }] })
    appendFileSync(ledgerFilePath(ws.root, 's-idem'), JSON.stringify({ type: 'plan', eventId: 'ev-unique-1', taskId: 't9', mode: 'manual', criteria: [{ id: 'c1', description: 'd2' }], at: 999 }) + '\n')
    const idem = createLedgerStore({ persist: true }).ensure('s-idem', ws.root)
    assert.equal(idem.state.tasks.t9.criteria[0].description, 'd')

    // First-line garbage (no prior valid line) is NOT a crash tail -> fail closed
    writeFileSync(ledgerFilePath(ws.root, 's-garbage'), 'not json\n')
    assert.equal(createLedgerStore({ persist: true }).ensure('s-garbage', ws.root).healthy, false)
    // Interior corruption after a valid line but followed by valid lines -> fail closed
    writeFileSync(ledgerFilePath(ws.root, 's-mid'), JSON.stringify({ type: 'plan', taskId: 'a', mode: 'manual', criteria: [{ id: 'c1', description: 'd' }] }) + '\nBROKEN\n' + JSON.stringify({ type: 'plan', taskId: 'b', mode: 'manual', criteria: [{ id: 'c1', description: 'd' }] }) + '\n')
    assert.equal(createLedgerStore({ persist: true }).ensure('s-mid', ws.root).healthy, false)
  } finally { ws.remove() }
})

test('out-of-order concurrent runs: later-started B (FAIL) completes before earlier-started A (PASS); A cannot overwrite B', () => {
  const s = createEmptyLedger('s-order')
  applyLedgerEvent(s, { type: 'plan', taskId: 't1', mode: 'machine', criteria: [{ id: 'c1', description: 'x', checkIds: ['unit'] }] })
  const seqA = s.seq // A starts first
  applyLedgerEvent(s, { type: 'meta', maintainerId: 'root' })
  applyLedgerEvent(s, { type: 'meta', maintainerId: 'root' })
  const seqB = s.seq // B starts later
  // B finishes first with FAIL
  applyLedgerEvent(s, { type: 'cred', credential: { checkId: 'unit', definitionFingerprint: 'd1', workspaceHash: 'w1', outcomeKind: 'none', status: 'FAIL', capturedSeq: seqB } })
  assert.equal(evaluateTaskAcceptance(s, 't1', { currentWorkspaceHash: 'w1', definitionFingerprints: new Map([['unit', 'd1']]) }).ok, false)
  // A finishes later with PASS, but started earlier
  applyLedgerEvent(s, { type: 'cred', credential: { checkId: 'unit', definitionFingerprint: 'd1', workspaceHash: 'w1', outcomeKind: 'pass', status: 'PASS', capturedSeq: seqA } })
  assert.equal(evaluateTaskAcceptance(s, 't1', { currentWorkspaceHash: 'w1', definitionFingerprints: new Map([['unit', 'd1']]) }).ok, false)
})

test('two real OS child processes appending concurrently to the same JSONL never lose an event', async () => {
  const ws = createWorkspace({})
  const childScript = join(ws.root, 'child.mjs')
  const ledgerPath = join(ws.root, 'ledger-test.mjs')
  // Copy pure ledger module imports? Use absolute import of project lib/ledger.js
  const libPath = JSON.stringify(join(process.cwd(), 'lib/ledger.js').replace(/\\/g, '/'))
  writeFileSync(childScript, [
    `import { createLedgerStore } from ${libPath}`,
    'const [rootDir, tag] = process.argv.slice(2)',
    'const store = createLedgerStore({ persist: true })',
    'store.ensure("mp-sess", rootDir)',
    'for (let i = 0; i < 25; i++) {',
      'store.commit("mp-sess", rootDir, { type: "plan", taskId: tag + "-" + i, mode: "manual", criteria: [{ id: "c1", description: tag + i }] })',
    '}',
  ].join('\n'))
  try {
    await Promise.all(['P1', 'P2'].map(tag => new Promise((resolve, reject) => {
      const cp = fork(childScript, [ws.root, tag], { stdio: 'ignore' })
      cp.on('exit', code => code === 0 ? resolve() : reject(new Error('child exit ' + code)))
    })))
    const replay = createLedgerStore({ persist: true }).ensure('mp-sess', ws.root)
    assert.equal(replay.healthy, true)
    assert.equal(Object.keys(replay.state.tasks).length, 50)
  } finally { ws.remove() }
})

test('mid-run task revision/owner/content edit or check definition edit rejects credential issuance', async () => {
  const { apply: applyEnv } = await import('../index.js')
  const { apply: applyTeam } = await import('../team.js')
  const { createHostDouble } = await import('./host-double.js')
  const ws = createWorkspace({ 'src/x.js': '1' })
  try {
    mkdirSync(join(ws.root, '.dsh'), { recursive: true })
    writeFileSync(join(ws.root, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node slow.js', kind: 'custom' }] }))
    let onShell
    const host = createHostDouble({ approval: 'allowed-once', shellResult: async () => { if (onShell) await onShell(); return { exitCode: 0, stdout: { text: 'ok' }, stderr: { text: '' } } } })
    const tools = new Map()
    const rootAgent = { id: 'root', session: { id: 'sess-mid-edit', header: { origin: 'ui', cwd: ws.root } }, steer() {} }
    const task = { id: 't1', revision: 1, subject: 'task', description: 'd', status: 'in_progress', ownerId: 'root', blockedBy: [], writeScopes: ['src/x.js'] }
    const ctx = {
      ...host.ctx,
      workingDirectory: { defaultDirectory: ws.root, ensure: async () => ws.root },
      tools: { register(d) { tools.set(d.name, d); return () => {} }, guard() { return () => {} } },
      agentTeams: { isEnabled: () => true, listTasks: () => [task], getTask: () => task, setEnabled: async () => {} },
      subagents: { rootOf: a => a },
      agents: { list: () => [rootAgent], get: () => rootAgent },
      systemPrompt: { getSectionOrder: () => 600, section: () => () => {} },
      logger: { warn() {} },
      on() { return () => {} },
    }
    applyEnv(ctx)
    applyTeam(ctx)
    await tools.get('team_acceptance').execute({ action: 'plan', taskId: 't1', criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }], writeScopes: ['src/x.js'] }, { agent: rootAgent, signal: new AbortController().signal })
    onShell = async () => { task.revision += 1; task.description = 'edited while verifying' }
    const res = await tools.get('verify_environment').execute({ mode: 'current', taskId: 't1' }, { agent: rootAgent, signal: new AbortController().signal, callId: 'x' })
    assert.match(res.text, /task owner\/status\/scopes\/content or check definitions changed during verification/)
  } finally { ws.remove() }
})