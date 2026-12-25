import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { createWorkspace, createHostDouble, createAgent } from './host-double.js'
import { runChecks } from '../lib/run.js'
import { redactSecrets, buildEvidenceArtifact, evidenceLogRelativePath, writeEvidenceLog, MAX_EVIDENCE_BYTES } from '../lib/evidence.js'
import { workspaceFingerprint, evaluateTaskAcceptance } from '../lib/acceptance.js'
import { createEmptyLedger, applyPlan, applyLedgerEvent } from '../lib/ledger.js'
import { failureSignatureForOutcome, buildPremiseChallengeText, buildAssignmentMessage, buildTaskVerifyOutcomeEvent } from '../lib/orchestrator.js'

function check(id, overrides = {}) {
  return { id, command: 'node check-' + id + '.js', kind: 'custom', required: true, ...overrides }
}

test('redactSecrets masks credential formats while preserving ordinary token variables', () => {
  const raw = [
    'password="supersecret123"',
    'api_key=sk-testABCDEFGHIJKLMNOP123456',
    'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
    'ghp_1234567890abcdefghijklmnop12345678',
    'postgres://alice:s3cretpw@localhost:5432/app',
    'password = "my secret passphrase"',
    'NPM_TOKEN=npm_abcdef123456',
    'token = "userVisibleInputToken"',
    'const token = makeToken()',
  ].join('\n')
  const safe = redactSecrets(raw)
  assert.equal(safe.includes('supersecret123'), false)
  assert.equal(safe.includes('sk-testABCDEFGHIJKLMNOP123456'), false)
  assert.equal(safe.includes('abcdefghijklmnopqrstuvwxyz'), false)
  assert.equal(safe.includes('ghp_1234567890'), false)
  assert.equal(safe.includes('s3cretpw'), false)
  assert.equal(safe.includes('my secret passphrase'), false)
  assert.equal(safe.includes('npm_abcdef123456'), false)
  assert.match(safe, /userVisibleInputToken/)
  assert.match(safe, /makeToken/)
})

test('evidence artifact: redacted persisted file sha256 equals evidenceRef, truncation marked, return text & diagnostics redacted', async () => {
  const ws = createWorkspace({})
  try {
    const secret = 'topSecretPassword999'
    const commandSecret = 'sk-COMMANDSECRET1234567890'
    const shellText = 'password=' + secret + '\nAssertionError: expected true to equal false\n'
    const { ctx } = createHostDouble({ shellResult: { exitCode: 1, stdout: { text: shellText }, stderr: { text: '' } } })
    const outcome = await runChecks(ctx, ws.root, [check('unit', {
      command: 'curl -H "Authorization: Bearer ' + commandSecret + '" https://api.example.com',
    })], { agent: createAgent() })
    const r = outcome.results[0]
    assert.equal(r.status, 'FAIL')
    assert.equal(r.output.includes(secret), false, 'returned output must be redacted')
    assert.equal(r.diagnostics.every(d => !d.message.includes(secret)), true, 'diagnostics must be redacted')
    assert.match(r.evidenceRef, /^sha256:[0-9a-f]{64}$/)
    assert.equal(r.evidencePath, '.dsh/evidence/' + r.evidenceRef.slice(7) + '.log')
    const logAbs = join(ws.root, r.evidencePath)
    const fileBytes = readFileSync(logAbs)
    const fileSha = 'sha256:' + createHash('sha256').update(fileBytes).digest('hex')
    assert.equal(fileSha, r.evidenceRef, 'evidenceRef must equal sha256 of exact file bytes')
    assert.equal(fileBytes.toString('utf8').includes(secret), false)
    assert.equal(fileBytes.toString('utf8').includes(commandSecret), false, 'command header must be redacted too')
    assert.equal(statSync(logAbs).mode & 0o777, 0o600)
  } finally { ws.remove() }
})

test('evidence artifact local truncation keeps within byte cap, marks omission in header, and still hashes exact file bytes', () => {
  const big = 'A'.repeat(200 * 1024) + '\nEND-OF-LOG-MARKER\n'
  const art = buildEvidenceArtifact({ safeText: big, hostTruncated: true, command: 'big', checkId: 'big', exitCode: 1, status: 'FAIL' })
  assert.equal(art.truncatedLocal, true)
  assert.ok(art.bytes.length <= MAX_EVIDENCE_BYTES)
  const text = art.bytes.toString('utf8')
  assert.match(text, /hostTruncated: true truncatedLocally: true/)
  assert.match(text, /\[TRUNCATED LOCALLY:/)
  assert.match(text, /END-OF-LOG-MARKER/)
  assert.equal('sha256:' + createHash('sha256').update(art.bytes).digest('hex'), art.ref)
})

test('evidence artifact header truncation flag matches actual local truncation near the 128 KiB boundary', () => {
  for (const n of [MAX_EVIDENCE_BYTES - 200, MAX_EVIDENCE_BYTES - 50, MAX_EVIDENCE_BYTES + 500]) {
    const art = buildEvidenceArtifact({ safeText: 'x'.repeat(n), command: 'node check.js', checkId: 'unit', exitCode: 0, status: 'PASS' })
    const text = art.bytes.toString('utf8')
    const marker = text.includes('[TRUNCATED LOCALLY:')
    assert.equal(art.truncatedLocal, marker)
    assert.equal(text.includes('truncatedLocally: true'), art.truncatedLocal)
    assert.ok(art.bytes.length <= MAX_EVIDENCE_BYTES)
    assert.equal('sha256:' + createHash('sha256').update(art.bytes).digest('hex'), art.ref)
  }
})

test('evidence artifact truncates multibyte UTF-8 without splitting characters and keeps cap/marker/hash consistent', () => {
  const art = buildEvidenceArtifact({ safeText: '中'.repeat(80_000), command: 'node check.js', checkId: 'unit', exitCode: 0, status: 'PASS' })
  assert.equal(art.truncatedLocal, true)
  assert.ok(art.bytes.length <= MAX_EVIDENCE_BYTES)
  const text = art.bytes.toString('utf8')
  assert.equal(text.includes('\uFFFD'), false, 'UTF-8 truncation must not split a multibyte character')
  assert.equal(Buffer.from(text, 'utf8').equals(art.bytes), true)
  assert.match(text, /truncatedLocally: true/)
  assert.match(text, /\[TRUNCATED LOCALLY:/)
  assert.equal('sha256:' + createHash('sha256').update(art.bytes).digest('hex'), art.ref)
})

test('evidence artifact header fields are bounded even with huge checkId/command values', () => {
  const art = buildEvidenceArtifact({
    safeText: 'ok', command: 'y'.repeat(1_000_000), checkId: 'x'.repeat(1_000_000),
    exitCode: 0, status: 'PASS',
  })
  assert.ok(art.bytes.length <= MAX_EVIDENCE_BYTES)
  const text = art.bytes.toString('utf8')
  const headerLines = text.split('\n').slice(0, 8)
  assert.ok(headerLines.every(line => line.length < 1000), 'header lines must stay bounded')
  assert.equal('sha256:' + createHash('sha256').update(art.bytes).digest('hex'), art.ref)
})

test('writeEvidenceLog atomically repairs a corrupted file that does not match its hash', () => {
  const ws = createWorkspace({})
  try {
    const art = buildEvidenceArtifact({ safeText: 'hello', command: 'node check.js', checkId: 'unit', exitCode: 0, status: 'PASS' })
    const rel = evidenceLogRelativePath(art.ref)
    assert.ok(rel)
    const abs = join(ws.root, rel)
    mkdirSync(join(ws.root, '.dsh/evidence'), { recursive: true })
    writeFileSync(abs, 'partial crash junk')
    assert.equal(writeEvidenceLog(ws.root, art.bytes, art.ref), rel)
    const repaired = readFileSync(abs)
    assert.equal('sha256:' + createHash('sha256').update(repaired).digest('hex'), art.ref)
    assert.equal(readdirSync(join(ws.root, '.dsh/evidence')).some(name => name.endsWith('.tmp')), false)
  } finally { ws.remove() }
})

test('writing evidence logs never changes workspaceFingerprint for full-repo or scoped snapshots; retention keeps latest files', async () => {
  const ws = createWorkspace({ 'src/a.js': 'const a = 1\n' })
  try {
    const beforeFull = workspaceFingerprint(ws.root, [])
    const beforeScoped = workspaceFingerprint(ws.root, ['src/a.js'])
    const bigOut = 'line output\n'.repeat(2000)
    const { ctx } = createHostDouble({ shellResult: { exitCode: 0, stdout: { text: bigOut }, stderr: { text: '' } } })
    for (let i = 0; i < 5; i++) {
      await runChecks(ctx, ws.root, [check('unit' + i)], { agent: createAgent() })
    }
    assert.equal(workspaceFingerprint(ws.root, []).hash, beforeFull.hash, 'evidence logs must not alter full-repo snapshot hash')
    assert.equal(workspaceFingerprint(ws.root, ['src/a.js']).hash, beforeScoped.hash)
    const dir = join(ws.root, '.dsh/evidence')
    assert.equal(readdirSync(dir).length, 5)

    // Simulate retention pruning on >100 distinct logs by pre-creating 101 valid logs with distinct mtimes.
    for (let i = 0; i < 101; i++) {
      const content = 'custom log ' + i
      const buf = Buffer.from(content)
      const hex = createHash('sha256').update(buf).digest('hex')
      const p = join(dir, hex + '.log')
      writeFileSync(p, buf, { mode: 0o600 })
      const t = new Date(Date.now() - (200 - i) * 1000)
      utimesSync(p, t, t)
    }
    // Trigger one more distinct write -> prune should run and cap at 100.
    await runChecks(ctx, ws.root, [check('unit-last', { command: 'other' })], { agent: createAgent() })
    // Force a new distinct output via different command override so a brand new hash is written and prune runs.
    const { ctx: ctx2 } = createHostDouble({ shellResult: { exitCode: 0, stdout: { text: 'brand new unique line ' + Math.random() }, stderr: { text: '' } } })
    await runChecks(ctx2, ws.root, [check('unit-prune')], { agent: createAgent() })
    assert.ok(readdirSync(dir).length <= 100, 'expected retention pruning to <=100 files, got ' + readdirSync(dir).length)
  } finally { ws.remove() }
})

function failOutcome(diagId, message) {
  return {
    status: 'FAIL',
    results: [{ id: 'unit', status: 'FAIL', diagnostics: [{ id: diagId, message }] }],
  }
}

test('failure signature: exact sorted diagnostic match triggers premiseChallenge after 2 consecutive runs, reset on change or PASS', () => {
  const state = createEmptyLedger('r')
  applyPlan(state, { taskId: 't1', mode: 'machine', writeScopes: ['src/a'], criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }] })

  const o1 = failOutcome('diag-aaa', 'Error: wrong user root cause')
  const sigA = failureSignatureForOutcome(o1, ['unit'])
  assert.ok(sigA)
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: false, signature: sigA, epoch: 1, workspaceHash: 'ws1' })
  assert.equal(state.tasks.t1.failureStreak.count, 1)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, false)
  assert.equal(buildPremiseChallengeText(state.tasks.t1.failureStreak), '')

  // Second consecutive identical failure in the SAME workEpoch (e.g. builder patched locally, Lead re-verified).
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: false, signature: sigA, epoch: 1, workspaceHash: 'ws2' })
  assert.equal(state.tasks.t1.failureStreak.count, 2)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, true)
  const brief = buildAssignmentMessage({ dk: 'DK', taskId: 't1', subject: 'fix', entry: state.tasks.t1, root: '/ws', role: 'builder' })
  assert.match(brief, /\[ATTACK THE PREMISE required — repeated identical failure signature/)
  assert.match(brief, /minimal probe\/test\/command/)

  // Different failure signature resets streak.
  const sigB = failureSignatureForOutcome(failOutcome('diag-bbb', 'Error: different failure'), ['unit'])
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: false, signature: sigB, epoch: 1, workspaceHash: 'ws3' })
  assert.equal(state.tasks.t1.failureStreak.count, 1)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, false)

  // PASS resets to zero.
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: true, signature: undefined, epoch: 1, workspaceHash: 'ws4' })
  assert.equal(state.tasks.t1.failureStreak.count, 0)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, false)
})

test('non-decisive verify outcomes (BLOCKED/SKIPPED) produce no streak event and never reset a premise challenge', () => {
  const state = createEmptyLedger('r')
  applyPlan(state, { taskId: 't1', mode: 'machine', writeScopes: ['src/a'], criteria: [{ id: 'c1', description: 'pass', checkIds: ['unit'] }] })
  const entry = state.tasks.t1
  const sig = failureSignatureForOutcome(failOutcome('diag-aaa', 'Error: same root cause'), ['unit'])
  assert.ok(sig)
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: false, signature: sig, epoch: entry.workEpoch, workspaceHash: 'ws1' })
  applyLedgerEvent(state, { type: 'task_verify_outcome', taskId: 't1', ok: false, signature: sig, epoch: entry.workEpoch, workspaceHash: 'ws2' })
  assert.equal(state.tasks.t1.failureStreak.count, 2)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, true)

  const blocked = { status: 'BLOCKED', results: [{ id: 'unit', status: 'BLOCKED', diagnostics: [] }] }
  const skipped = { status: 'SKIPPED', results: [{ id: 'unit', status: 'SKIPPED', diagnostics: [] }] }
  assert.equal(buildTaskVerifyOutcomeEvent(blocked, 't1', state.tasks.t1, 'ws3'), undefined)
  assert.equal(buildTaskVerifyOutcomeEvent(skipped, 't1', state.tasks.t1, 'ws4'), undefined)
  // Simulate a neutral run: no event applied, so streak remains intact.
  assert.equal(state.tasks.t1.failureStreak.count, 2)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, true)

  const passEvent = buildTaskVerifyOutcomeEvent({ status: 'PASS', results: [{ id: 'unit', status: 'PASS', diagnostics: [] }] }, 't1', state.tasks.t1, 'ws5')
  assert.ok(passEvent)
  assert.equal(passEvent.ok, true)
  applyLedgerEvent(state, passEvent)
  assert.equal(state.tasks.t1.failureStreak.count, 0)
  assert.equal(state.tasks.t1.failureStreak.premiseChallenge, false)
})
