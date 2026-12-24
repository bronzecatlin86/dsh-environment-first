import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runChecks } from '../lib/run.js'
import { createAgent, createHostDouble, createWorkspace, stdout } from './host-double.js'

function check(id, overrides = {}) {
  return {
    id,
    command: 'node check-' + id + '.js',
    kind: 'custom',
    required: true,
    ...overrides,
  }
}

test('a rejected approval runs no command and is reported as BLOCKED', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({ approval: 'rejected' })
    const outcome = await runChecks(ctx, workspace.root, [check('unit')], {
      agent: createAgent(),
      mode: 'current',
    })
    assert.equal(calls.approval.length, 1)
    assert.equal(calls.shell.length, 0)
    assert.equal(outcome.status, 'BLOCKED')
    assert.equal(outcome.results[0].status, 'BLOCKED')
    assert.match(outcome.results[0].reason, /approval was not granted/)
  } finally {
    workspace.remove()
  }
})

test('a missing approval service fails closed without touching the shell', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({ approvalAvailable: false })
    const outcome = await runChecks(ctx, workspace.root, [check('unit')], { agent: createAgent() })
    assert.equal(calls.approval.length, 0)
    assert.equal(calls.shell.length, 0)
    assert.equal(outcome.status, 'BLOCKED')
    assert.match(outcome.results[0].reason, /approval service is unavailable/)
  } finally {
    workspace.remove()
  }
})

test('a one-shot grant is never reused for a second command', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({
      approval: (_request, count) => count === 1 ? 'allowed-once' : 'rejected',
    })
    const outcome = await runChecks(ctx, workspace.root, [check('one'), check('two')], {
      agent: createAgent(),
    })
    assert.equal(calls.approval.length, 2)
    assert.equal(calls.shell.length, 1)
    assert.equal(outcome.status, 'BLOCKED')
    assert.equal(outcome.results[0].status, 'PASS')
    assert.equal(outcome.results[1].status, 'BLOCKED')
  } finally {
    workspace.remove()
  }
})

test('an approval request names the exact command, workspace, timeout, and call id', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble()
    const agent = createAgent()
    await runChecks(ctx, workspace.root, [check('unit', {
      command: 'node unit.test.js',
      timeoutMs: 12_000,
    })], {
      agent,
      callId: 'call-xyz',
      mode: 'baseline',
    })
    const request = calls.approval[0]
    assert.equal(request.agent, agent)
    assert.equal(request.callId, 'call-xyz')
    assert.match(request.reason, /node unit\.test\.js/)
    assert.match(request.reason, /12000ms/)
    assert.match(request.reason, /workspace|environment-first/)
    assert.match(request.reason, /Mode: baseline|mode: baseline/)
    assert.match(request.reason, /single run only/)
  } finally {
    workspace.remove()
  }
})

test('a failed approval request is BLOCKED and does not execute', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({
      approval: () => {
        throw new Error('answerer crashed')
      },
    })
    const outcome = await runChecks(ctx, workspace.root, [check('unit')], { agent: createAgent() })
    assert.equal(calls.shell.length, 0)
    assert.equal(outcome.status, 'BLOCKED')
    assert.match(outcome.results[0].reason, /answerer crashed/)
  } finally {
    workspace.remove()
  }
})

test('missing prerequisites are BLOCKED without asking for or triggering execution', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble()
    const outcome = await runChecks(ctx, workspace.root, [check('typed', {
      kind: 'typecheck',
      command: 'node ./node_modules/typescript/bin/tsc --noEmit',
      prerequisites: [{ kind: 'node-module', name: 'typescript' }],
    })], { agent: createAgent() })
    assert.equal(calls.approval.length, 0)
    assert.equal(calls.shell.length, 0)
    assert.equal(outcome.status, 'BLOCKED')
    assert.match(outcome.results[0].reason, /missing prerequisite.*typescript/)
  } finally {
    workspace.remove()
  }
})

test('a test check that runs zero tests is SKIPPED, not PASS', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx } = createHostDouble({
      shellResult: stdout('ENV_FIRST_RESULT={"syntaxFiles":1,"tests":0,"testsPassed":0,"testsFailed":0}\n'),
    })
    const outcome = await runChecks(ctx, workspace.root, [check('test', { kind: 'test', command: 'node --test' })], {
      agent: createAgent(),
    })
    assert.equal(outcome.results[0].status, 'SKIPPED')
    assert.equal(outcome.status, 'SKIPPED')
    assert.equal(outcome.coverage.tests, 0)
  } finally {
    workspace.remove()
  }
})

test('a passing syntax check with zero tests reports coverage but not behavioral verification', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx } = createHostDouble({
      shellResult: stdout('ENV_FIRST_RESULT={"syntaxFiles":2,"tests":0,"testsPassed":0,"testsFailed":0}\n'),
    })
    const outcome = await runChecks(ctx, workspace.root, [check('syntax', { kind: 'syntax' })], {
      agent: createAgent(),
    })
    assert.equal(outcome.status, 'PASS')
    assert.equal(outcome.results[0].status, 'PASS')
    assert.equal(outcome.coverage.tests, 0)
    assert.equal(outcome.coverage.behaviorVerified, false)
  } finally {
    workspace.remove()
  }
})

test('failures produce stable diagnostics and truncated output is measured', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx } = createHostDouble({
      shellResult: {
        exitCode: 1,
        stdout: { text: ('old diagnostic\nFAIL: old-case\nFAIL: new-case\n' + 'noise\n'.repeat(500)) },
        stderr: { text: '' },
      },
    })
    const outcome = await runChecks(ctx, workspace.root, [check('test', { kind: 'test' })], {
      agent: createAgent(),
    })
    const result = outcome.results[0]
    assert.equal(result.status, 'FAIL')
    assert.equal(result.truncated, true)
    assert.match(result.output, /^…/)
    assert.equal(result.diagnostics.length, 2)
    assert.equal(result.diagnostics[0].id, 'diag-' + result.diagnostics[0].id.slice(5))
    assert.equal(result.diagnostics[1].message, 'FAIL: new-case')
    assert.match(result.evidenceRef, /^sha256:[0-9a-f]{64}$/)
  } finally {
    workspace.remove()
  }
})

test('host-level stream truncation is preserved even when the retained tail is short', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx } = createHostDouble({
      shellResult: {
        exitCode: 1,
        stdout: { text: 'FAIL: retained tail\n', truncated: true, spillPath: '/tmp/full.log' },
        stderr: { text: '', truncated: false },
      },
    })
    const outcome = await runChecks(ctx, workspace.root, [check('test', { kind: 'test' })], {
      agent: createAgent(),
    })
    assert.equal(outcome.results[0].status, 'FAIL')
    assert.equal(outcome.results[0].truncated, true)
    assert.match(outcome.results[0].diagnostics[0].message, /FAIL: retained tail/)
  } finally {
    workspace.remove()
  }
})

test('a timeout is BLOCKED, not FAIL', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx } = createHostDouble({
      shellResult: { exitCode: null, timedOut: true, stdout: { text: '' }, stderr: { text: 'still running' } },
    })
    const outcome = await runChecks(ctx, workspace.root, [check('slow')], { agent: createAgent() })
    assert.equal(outcome.results[0].status, 'BLOCKED')
    assert.equal(outcome.results[0].timedOut, true)
    assert.equal(outcome.status, 'BLOCKED')
  } finally {
    workspace.remove()
  }
})

test('a cancelled shell run is BLOCKED even if it returned a numeric exit code', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx } = createHostDouble({
      shellResult: {
        exitCode: 0,
        aborted: true,
        timedOut: false,
        stdout: { text: 'partial output' },
        stderr: { text: '' },
      },
    })
    const outcome = await runChecks(ctx, workspace.root, [check('unit')], { agent: createAgent() })
    assert.equal(outcome.results[0].status, 'BLOCKED')
    assert.match(outcome.results[0].reason, /cancelled/)
  } finally {
    workspace.remove()
  }
})

test('a missing exit code is BLOCKED', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx } = createHostDouble({
      shellResult: { exitCode: undefined, stdout: { text: '' }, stderr: { text: '' } },
    })
    const outcome = await runChecks(ctx, workspace.root, [check('odd')], { agent: createAgent() })
    assert.equal(outcome.results[0].status, 'BLOCKED')
    assert.match(outcome.results[0].reason, /did not return an exit code/)
  } finally {
    workspace.remove()
  }
})

test('changing the manifest during approval cannot change the approved command', async () => {
  const workspace = createWorkspace({
    '.dsh/verify.json': {
      schema: 2,
      checks: [{ id: 'unit', command: 'node old-command.js', kind: 'test' }],
    },
  })
  try {
    const { ctx, calls } = createHostDouble({
      approval: async () => {
        writeFileSync(join(workspace.root, '.dsh/verify.json'), JSON.stringify({
          schema: 2,
          checks: [{ id: 'unit', command: 'node new-command.js', kind: 'test' }],
        }))
        return 'allowed-once'
      },
    })
    const selected = [{ id: 'unit', command: 'node old-command.js', kind: 'test', required: true }]
    await runChecks(ctx, workspace.root, selected, { agent: createAgent() })
    assert.equal(calls.shell.length, 1)
    assert.equal(calls.shell[0].command, 'node old-command.js')
    assert.doesNotMatch(calls.shell[0].command, /new-command/)
  } finally {
    workspace.remove()
  }
})

test('the shell receives the approved cwd and bounded timeout', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble()
    await runChecks(ctx, workspace.root, [check('unit', { cwd: 'subdir', timeoutMs: 50_000 })], {
      agent: createAgent(),
    })
    assert.equal(calls.shell[0].workdir, join(workspace.root, 'subdir'))
    assert.equal(calls.shell[0].timeoutMs, 50_000)
  } finally {
    workspace.remove()
  }
})
test('a never approval policy is BLOCKED without sending a request', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({ approvalPolicy: 'never' })
    const outcome = await runChecks(ctx, workspace.root, [check('one'), check('two')], { agent: createAgent() })
    assert.equal(calls.approval.length, 0)
    assert.equal(calls.shell.length, 0)
    assert.equal(outcome.status, 'BLOCKED')
    assert.equal(outcome.results[0].approvalOutcome, 'rejected')
    assert.match(outcome.results[0].reason, /policy is "never"/)
  } finally {
    workspace.remove()
  }
})
test('a session override of never beats a configured ask policy without a request', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({ approvalPolicy: 'ask', approvalOverride: 'never' })
    const outcome = await runChecks(ctx, workspace.root, [check('unit')], { agent: createAgent() })
    assert.equal(calls.approval.length, 0)
    assert.equal(calls.shell.length, 0)
    assert.equal(outcome.status, 'BLOCKED')
    assert.equal(outcome.results[0].approvalRequested, false)
    assert.match(outcome.results[0].reason, /policy is "never"/)
  } finally {
    workspace.remove()
  }
})

test('a session override of ask beats a configured never policy and asks the host', async () => {
  const workspace = createWorkspace({})
  try {
    const { ctx, calls } = createHostDouble({ approvalPolicy: 'never', approvalOverride: 'ask' })
    const outcome = await runChecks(ctx, workspace.root, [check('unit')], { agent: createAgent() })
    assert.equal(calls.approval.length, 1)
    assert.equal(calls.shell.length, 1)
    assert.equal(outcome.status, 'PASS')
  } finally {
    workspace.remove()
  }
})
