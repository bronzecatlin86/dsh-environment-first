import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createWorkspace } from './host-double.js'
import {
  createEmptyLedger, applyPlan, applyLedgerEvent, taskTargetChanged,
  reconcileWithBoard, observeOfficialTaskEvent, createLedgerStore, ledgerFilePath,
} from '../lib/ledger.js'
import { evaluateTaskAcceptance, workspaceFingerprint } from '../lib/acceptance.js'

function machinePlan(state, extra = {}) {
  applyPlan(state, {
    taskId: 't1', mode: 'machine', writeScopes: ['src/a.js'], subjectSnapshot: 'Task A', descriptionSnapshot: 'Run unit only',
    criteria: [{ id: 'c1', description: 'unit passes', checkIds: ['unit'] }], ...extra,
  })
}

function seedPass(state, wsRoot, defFp = 'def-1') {
  const wsHash = workspaceFingerprint(wsRoot, ['src/a.js']).hash
  applyLedgerEvent(state, {
    type: 'cred',
    credential: {
      checkId: 'unit', definitionFingerprint: defFp, workspaceHash: wsHash,
      outcomeKind: 'pass', status: 'PASS', capturedSeq: state.seq,
      taskRefs: [{ taskId: 't1', workEpoch: state.tasks.t1.workEpoch }],
    },
  })
  return { wsHash, defFp }
}

test('official subject/description edit advances workEpoch and invalidates previous PASS credentials', () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    const state = createEmptyLedger('r')
    machinePlan(state)
    const { wsHash, defFp } = seedPass(state, ws.root)
    const defMap = new Map([['unit', defFp]])
    assert.equal(evaluateTaskAcceptance(state, 't1', { currentWorkspaceHash: wsHash, definitionFingerprints: defMap }).ok, true)
    const boardBase = { id: 't1', status: 'in_progress', ownerId: 'w1', revision: 1, writeScopes: ['src/a.js'], subject: 'Task A', description: 'Run unit only' }
    assert.equal(taskTargetChanged(state.tasks.t1, boardBase), false)
    // Official edit changes description only (status/owner unchanged).
    const changed = { ...boardBase, revision: 2, description: 'Completely different acceptance criteria' }
    assert.equal(reconcileWithBoard(state, [changed]).length, 1)
    assert.equal(state.tasks.t1.workEpoch, 2)
    assert.equal(state.tasks.t1.descriptionSnapshot, 'Completely different acceptance criteria')
    assert.equal(evaluateTaskAcceptance(state, 't1', { currentWorkspaceHash: wsHash, definitionFingerprints: defMap }).ok, false)

    // Also detect subject changes through the event observer path.
    const before = state.tasks.t1.workEpoch
    const changedSubject = { ...changed, revision: 3, subject: 'Renamed task' }
    assert.equal(observeOfficialTaskEvent(state, changedSubject), true)
    assert.equal(state.tasks.t1.workEpoch, before + 1)
    assert.equal(state.tasks.t1.subjectSnapshot, 'Renamed task')
  } finally { ws.remove() }
})

test('idempotent team_acceptance(plan) preserves lastSummary/lastSummaryEpoch/failureStreak', () => {
  const state = createEmptyLedger('r')
  machinePlan(state)
  applyLedgerEvent(state, { type: 'last_summary', taskId: 't1', text: 'builder reported done' })
  applyLedgerEvent(state, { type: 'last_summary_meta', taskId: 't1', summaryEpoch: state.tasks.t1.workEpoch })
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: false, signature: 'sig-1', epoch: state.tasks.t1.workEpoch, workspaceHash: 'w1' })
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: false, signature: 'sig-1', epoch: state.tasks.t1.workEpoch, workspaceHash: 'w2' })
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, true)
  const summaryAt = state.tasks.t1.lastSummaryAt
  // Identical re-plan: same workEpoch must keep summary/streak.
  applyPlan(state, {
    taskId: 't1', mode: 'machine', writeScopes: ['src/a.js'], subjectSnapshot: 'Task A', descriptionSnapshot: 'Run unit only',
    criteria: [{ id: 'c1', description: 'unit passes', checkIds: ['unit'] }],
  })
  assert.equal(state.tasks.t1.workEpoch, 1)
  assert.equal(state.tasks.t1.lastSummary, 'builder reported done')
  assert.equal(state.tasks.t1.lastSummaryAt, summaryAt)
  assert.equal(state.tasks.t1.lastSummaryEpoch, 1)
  assert.equal(state.tasks.t1.failureStreak.count, 2)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, true)
})

test('long task description tail edits are detected via full-text fingerprints (beyond the display snapshot cap)', () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    const state = createEmptyLedger('r')
    const baseBody = 'x'.repeat(4500)
    const original = baseBody + 'TAIL-A'
    machinePlan(state, { descriptionSnapshot: original })
    const { wsHash, defFp } = seedPass(state, ws.root)
    const defMap = new Map([['unit', defFp]])
    assert.equal(evaluateTaskAcceptance(state, 't1', { currentWorkspaceHash: wsHash, definitionFingerprints: defMap }).ok, true)
    const board = { id: 't1', status: 'in_progress', ownerId: 'w1', revision: 1, writeScopes: ['src/a.js'], subject: 'Task A', description: original }
    assert.equal(taskTargetChanged(state.tasks.t1, board), false)
    // Change only the tail beyond 4000 characters.
    const edited = { ...board, revision: 2, description: baseBody + 'TAIL-B' }
    assert.equal(taskTargetChanged(state.tasks.t1, edited), true)
    assert.equal(reconcileWithBoard(state, [edited]).length, 1)
    assert.equal(state.tasks.t1.workEpoch, 2)
    assert.equal(evaluateTaskAcceptance(state, 't1', { currentWorkspaceHash: wsHash, definitionFingerprints: defMap }).ok, false)
  } finally { ws.remove() }
})

test('invalid/unknown ledger events are rejected without consuming seq or eventId and batches fail closed', () => {
  const state = createEmptyLedger('r')
  const beforeSeq = state.seq
  assert.equal(applyLedgerEvent(state, { type: 'epoch', taskId: 'missing', note: 'bad' }, 100, 'ev-bad'), false)
  assert.equal(state.seq, beforeSeq)
  assert.equal(state.appliedEventIds['ev-bad'], undefined)
  // Unknown type must also be rejected.
  assert.equal(applyLedgerEvent(state, { type: 'unknown-type', foo: 1 }, 100, 'ev-unknown'), false)
  assert.equal(state.seq, beforeSeq)
  const store = createLedgerStore({ persist: false })
  const rec = store.ensure('s-fail')
  const res = store.commit('s-fail', undefined, { type: 'corrupt-not-a-ledger-event', foo: 'bar' })
  assert.equal(res.ok, false)
  assert.equal(Object.keys(rec.state.appliedEventIds).length, 0)
  // Valid event still commits normally.
  const ok = store.commit('s-fail', undefined, { type: 'plan', taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'reviewed' }] })
  assert.equal(ok.ok, true)
  assert.equal(rec.state.tasks.t1.mode, 'manual')
})

test('commitBatch rejects the whole batch when a later event is invalid, leaving memory, seq, applied ids and disk unchanged', () => {
  const ws = createWorkspace({})
  try {
    const store = createLedgerStore({ persist: true })
    const rec = store.ensure('s-batch', ws.root)
    const first = store.commit('s-batch', ws.root, { type: 'plan', taskId: 't0', mode: 'manual', criteria: [{ id: 'c1', description: 'existing' }] })
    assert.equal(first.ok, true)
    const file = ledgerFilePath(ws.root, 's-batch')
    const before = {
      seq: rec.state.seq,
      applied: Object.keys(rec.state.appliedEventIds).length,
      tasks: Object.keys(rec.state.tasks).join(','),
      disk: readFileSync(file, 'utf8'),
    }
    const res = store.commitBatch('s-batch', ws.root, [
      { type: 'plan', taskId: 't1', mode: 'manual', criteria: [{ id: 'c1', description: 'valid first event' }] },
      { type: 'epoch', taskId: 'missing-task' },
    ])
    assert.equal(res.ok, false)
    assert.equal(rec.state.seq, before.seq)
    assert.equal(Object.keys(rec.state.appliedEventIds).length, before.applied)
    assert.equal(Object.keys(rec.state.tasks).join(','), before.tasks)
    assert.equal(rec.state.tasks.t1, undefined)
    assert.equal(readFileSync(file, 'utf8'), before.disk)
  } finally { ws.remove() }
})

test('ledger with an invalid or unknown persisted event fails closed on cold load', () => {
  const ws = createWorkspace({})
  try {
    const file = ledgerFilePath(ws.root, 's-bad-event')
    mkdirSync(join(ws.root, '.dsh/team-ledger'), { recursive: true })
    writeFileSync(file, JSON.stringify({ type: 'plan', taskId: 'a', mode: 'manual', criteria: [{ id: 'c1', description: 'd' }] }) + '\n' + JSON.stringify({ type: 'unknown-event', x: 1 }) + '\n')
    const rec = createLedgerStore({ persist: true }).ensure('s-bad-event', ws.root)
    assert.equal(rec.healthy, false)
  } finally { ws.remove() }
})

test('definitionFingerprint matching is fail-closed: missing current definition or missing candidate fingerprint never satisfies', () => {
  const ws = createWorkspace({ 'src/a.js': 'export const a = 1\n' })
  try {
    const state = createEmptyLedger('r')
    machinePlan(state)
    const { wsHash } = seedPass(state, ws.root, 'def-1')
    // Current check definition no longer exists in the manifest map.
    assert.equal(evaluateTaskAcceptance(state, 't1', { currentWorkspaceHash: wsHash, definitionFingerprints: new Map() }).ok, false)
    // Candidate with undefined fingerprint must not satisfy a known current definition.
    const s2 = createEmptyLedger('r2')
    machinePlan(s2)
    const h2 = workspaceFingerprint(ws.root, ['src/a.js']).hash
    applyLedgerEvent(s2, {
      type: 'cred',
      credential: { checkId: 'unit', definitionFingerprint: undefined, workspaceHash: h2, outcomeKind: 'pass', status: 'PASS', capturedSeq: s2.seq, taskRefs: [{ taskId: 't1', workEpoch: s2.tasks.t1.workEpoch }] },
    })
    assert.equal(evaluateTaskAcceptance(s2, 't1', { currentWorkspaceHash: h2, definitionFingerprints: new Map([['unit', 'def-1']]) }).ok, false)
  } finally { ws.remove() }
})

test('forbidSharedPool cred skips only shared pool and still writes explicit task credentials', () => {
  const state = createEmptyLedger('r')
  machinePlan(state)
  applyLedgerEvent(state, {
    type: 'cred',
    credential: {
      checkId: 'unit', definitionFingerprint: 'def-1', workspaceHash: 'wh', outcomeKind: 'pass', status: 'PASS',
      forbidSharedPool: true, taskRefs: [{ taskId: 't1', workEpoch: state.tasks.t1.workEpoch }],
    },
  })
  assert.equal(Object.keys(state.checkPool).length, 0)
  assert.equal(state.tasks.t1.credentials?.unit?.outcomeKind, 'pass')
})
