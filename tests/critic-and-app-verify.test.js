import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { apply as applyEnv } from '../index.js'
import { apply as applyTeam } from '../team.js'
import { createWorkspace, createHostDouble } from './host-double.js'
import { sharedLedgerStore } from '../lib/ledger.js'
import { buildAssignmentMessage } from '../lib/orchestrator.js'

function makeSession(id, cwd, origin = 'ui') {
  return { id, header: { origin, cwd }, inheritedEventCount: 0, seq: 0, async readEvents() { return [] } }
}

function buildHarness(root, sessionId) {
  let approvalCalls = 0
  const shellCommands = []
  const host = createHostDouble({
    approval: () => { approvalCalls += 1; return 'allowed-once' },
    shellResult: (spec) => {
      shellCommands.push(spec.command)
      // Actually run the command through node:child_process so side effects and exit codes are real.
      const { execSync } = requireNodeChildProcess()
      try {
        const out = execSync(spec.command, { cwd: spec.workdir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
        return { exitCode: 0, stdout: { text: out }, stderr: { text: '' } }
      } catch (err) {
        return { exitCode: err.status ?? 1, stdout: { text: String(err.stdout ?? '') }, stderr: { text: String(err.stderr ?? '') } }
      }
    },
  })
  const tools = new Map()
  const guards = []
  const boardTasks = new Map()
  const rootAgent = { id: 'root-agent', session: makeSession(sessionId, root), steered: [], steer(m) { this.steered.push(m) } }

  const ctx = {
    ...host.ctx,
    workingDirectory: { defaultDirectory: root, get: () => root, ensure: async () => root },
    tools: { register(def) { tools.set(def.name, def); return () => {} }, guard(fn) { guards.push(fn); return () => {} } },
    agentTeams: {
      isEnabled: () => true, setEnabled() {},
      listTasks: () => [...boardTasks.values()],
      getTask: (_a, id) => boardTasks.get(id),
      createTask: async (_a, spec) => {
        const t = { id: 'task-' + (boardTasks.size + 1), revision: 1, status: 'pending', ready: true, blockedBy: [], writeScopes: [], ...spec }
        boardTasks.set(t.id, t)
        return t
      },
    },
    subagents: { rootOf: () => rootAgent },
    agents: { get: () => undefined },
    systemPrompt: { getSectionOrder: () => 600, section() { return () => {} } },
    logger: { warn() {} },
    on() { return () => {} },
  }
  applyEnv(ctx)
  applyTeam(ctx)

  function checkGuard(name, args, agent = rootAgent) {
    for (const g of guards) {
      const d = g({ name, arguments: args, agent })
      if (d !== undefined) return d
    }
    return undefined
  }
  async function call(name, args, agent = rootAgent) {
    const denial = checkGuard(name, args, agent)
    if (denial !== undefined) return { text: denial, guarded: true }
    return tools.get(name).execute(args, { agent, signal: new AbortController().signal, callId: 'call-' + Math.random().toString(36).slice(2) })
  }
  return { rootAgent, boardTasks, call, checkGuard, get approvalCalls() { return approvalCalls }, shellCommands }
}

import { execSync as _execSync } from 'node:child_process'
function requireNodeChildProcess() { return { execSync: _execSync } }

test('critic plan with machine mode is refused with manual guidance; manual critic task completes via Lead sign-off', async () => {
  const ws = createWorkspace({ 'src/app.js': 'export const value = 1\n' })
  try {
    const h = buildHarness(ws.root, 'critic-test-' + Math.random().toString(36).slice(2))
    const tid = 'critic-task-1'
    h.boardTasks.set(tid, { id: tid, subject: 'review change', description: 'critique', status: 'pending', ready: true, revision: 1, writeScopes: ['src/app.js'] })
    const bad = await h.call('team_acceptance', {
      action: 'plan', taskId: tid, role: 'critic', mode: 'machine',
      criteria: [{ id: 'c', description: 'reviewed', checkIds: ['unit'] }], writeScopes: ['src/app.js'],
    })
    assert.match(bad.text, /role "critic" is read-only/)
    assert.match(bad.text, /mode:"manual"/)

    const okPlan = await h.call('team_acceptance', {
      action: 'plan', taskId: tid, role: 'critic', mode: 'manual',
      criteria: [{ id: 'report', description: 'Lead reviewed Observed items' }], writeScopes: ['src/app.js'],
    })
    assert.match(okPlan.text, /Acceptance: manual/)

    // Official board must be in_progress before complete; mark it so via direct board state for unit harness.
    const boardT = h.boardTasks.get(tid)
    boardT.status = 'in_progress'
    boardT.ownerId = h.rootAgent.id
    // Before Lead manual credential, complete is blocked.
    const before = h.checkGuard('team_task_update', { task_id: tid, action: 'complete' })
    assert.match(String(before), /cannot be marked completed/)

    // Critic persona contract carries Observed/Hypotheses two sections.
    const criticBrief = buildAssignmentMessage({ dk: 'DK', taskId: tid, subject: 'review change', entry: { mode: 'manual', workEpoch: 1, criteria: [{ id: 'report', description: 'review', checkIds: [] }] }, root: ws.root, role: 'critic' })
    assert.match(criticBrief, /## Observed/)
    assert.match(criticBrief, /## Hypotheses/)
    assert.match(criticBrief, /do NOT claim runtime reproduction/)

    // Lead signs manual criterion citing concrete evidence path, then complete passes.
    const sign = await h.call('team_acceptance', {
      action: 'verify', taskId: tid, criterionId: 'report',
      evidence: 'Reviewed critic report at docs/review.md; Hypotheses noted as non-blocking; ran repro test manually by Lead.',
    })
    assert.match(sign.text, /(Signed|recorded|credential|Manual)/i)
    const done = h.checkGuard('team_task_update', { task_id: tid, action: 'complete' })
    assert.equal(done, undefined, 'complete must pass after Lead manual sign-off: ' + String(done))
  } finally { ws.remove() }
})

test('app-verification e2e script enrolled as kind:"custom" check passes via fresh verify_environment approval and issues task credential', async () => {
  const ws = createWorkspace({
    'docs/verification/drive-export.mjs': 'import { writeFileSync } from "node:fs";\nwriteFileSync("export-output.json", JSON.stringify({ rows: 3 }));\nconsole.log("drove export: rows=" + 3);\n',
    '.dsh/verify.json': JSON.stringify({
      schema: 2,
      checks: [{ id: 'e2e-export', kind: 'custom', command: 'node docs/verification/drive-export.mjs', cwd: '.', required: true, cost: 'full', timeoutMs: 30000 }],
    }),
  })
  try {
    const h = buildHarness(ws.root, 'appverify-test-' + Math.random().toString(36).slice(2))
    const tid = 'export-task-1'
    h.boardTasks.set(tid, { id: tid, subject: 'export feature', description: 'export works', status: 'pending', ready: true, revision: 1, writeScopes: ['docs/verification/drive-export.mjs'] })
    await h.call('team_acceptance', {
      action: 'plan', taskId: tid, mode: 'machine',
      criteria: [{ id: 'e2e', description: 'export e2e passes', checkIds: ['e2e-export'] }], writeScopes: ['docs/verification/drive-export.mjs'],
    })
    const verify = await h.call('verify_environment', { mode: 'current', taskId: tid, checkIds: ['e2e-export'] })
    assert.match(verify.text, /Verify: PASS/)
    assert.equal(h.approvalCalls, 1, 'exactly one fresh host approval for the selected e2e check')
    assert.equal(existsSync(join(ws.root, 'export-output.json')), true)
    assert.match(h.shellCommands[0], /drive-export\.mjs/)

    const guardDenial = h.checkGuard('team_task_update', { task_id: tid, action: 'complete' })
    assert.equal(guardDenial, undefined, 'complete must not be blocked once e2e credential exists: ' + String(guardDenial))
  } finally { ws.remove() }
})
