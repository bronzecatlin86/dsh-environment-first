import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { apply } from '../index.js'
import { readManifest } from '../lib/manifest.js'
import {
  copyFixture,
  createAgent,
  createPluginContext,
  createWorkspace,
  fakeExec,
  stdout,
} from './host-double.js'

function tool(context, name) {
  return context.tools.get(name)
}

function passingTestResult() {
  return stdout('ENV_FIRST_RESULT={"syntaxFiles":1,"tests":1,"testsPassed":1,"testsFailed":0}\n')
}

function testManifest(overrides = {}) {
  return {
    schema: 2,
    checks: [{
      id: 'unit',
      kind: 'test',
      command: 'node unit.test.js',
      required: true,
      timeoutMs: 10_000,
      cost: 'quick',
      source: 'test',
    }],
    guard: { enabled: false, mode: 'off', checks: [], maxContinuations: 1, budgetMs: 60_000 },
    ...overrides,
  }
}

function writeManifest(root, manifest) {
  writeFileSync(join(root, '.dsh/verify.json'), JSON.stringify(manifest, null, 2) + '\n')
}

function rm(root) {
  rmSync(root, { recursive: true, force: true })
}

test('environment_scaffold defaults to a read-only plan', async () => {
  const root = copyFixture('empty-node').root
  try {
    const context = createPluginContext({ root })
    apply(context.ctx)
    const result = await tool(context, 'environment_scaffold').execute({}, fakeExec(createAgent()))
    assert.match(result.text, /Scaffold plan \(nothing was written\)/)
    assert.match(result.text, /No files were written and no commands were run/)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(context.calls.shell.length, 0)
    assert.equal(existsSync(join(root, '.dsh/verify.json')), false)
  } finally {
    rm(root)
  }
})

test('dryRun:false still does nothing when host approval is rejected', async () => {
  const root = copyFixture('empty-node').root
  try {
    const context = createPluginContext({ root, approval: 'rejected' })
    apply(context.ctx)
    const result = await tool(context, 'environment_scaffold').execute(
      { dryRun: false },
      fakeExec(createAgent()),
    )
    assert.match(result.text, /Scaffold not applied: host approval was not granted/)
    assert.equal(context.calls.approval.length, 1)
    assert.equal(context.calls.shell.length, 0)
    assert.equal(existsSync(join(root, '.dsh/verify.json')), false)
  } finally {
    rm(root)
  }
})

test('dryRun:false applies only after an allowed-once host grant', async () => {
  const root = copyFixture('empty-node').root
  try {
    const context = createPluginContext({ root, approval: 'allowed-once' })
    apply(context.ctx)
    const result = await tool(context, 'environment_scaffold').execute(
      { dryRun: false },
      fakeExec(createAgent()),
    )
    assert.match(result.text, /Scaffold applied/)
    assert.equal(context.calls.approval.length, 1)
    assert.equal(context.calls.shell.length, 0)
    assert.match(context.calls.approval[0].reason, /does not execute the check commands/)
    assert.equal(readManifest(root).executable, true)
  } finally {
    rm(root)
  }
})

test('dryRun:false writes nothing when the host has no approval service', async () => {
  const root = copyFixture('empty-node').root
  try {
    const context = createPluginContext({ root, approvalAvailable: false })
    apply(context.ctx)
    const result = await tool(context, 'environment_scaffold').execute(
      { dryRun: false },
      fakeExec(createAgent()),
    )
    assert.match(result.text, /Scaffold not applied: host approval was unavailable/)
    assert.equal(context.calls.shell.length, 0)
    assert.equal(existsSync(join(root, '.dsh/verify.json')), false)
  } finally {
    rm(root)
  }
})

test('a stale scaffold planId is refused before asking for approval', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root })
    apply(context.ctx)
    const agent = createAgent()
    const preview = await tool(context, 'environment_scaffold').execute(
      { includeCi: true },
      fakeExec(agent),
    )
    const planId = preview.text.match(/plan-[0-9a-f]{16}/)[0]
    writeManifest(root, testManifest({
      checks: [{ ...testManifest().checks[0], timeoutMs: 11_000 }],
    }))
    const result = await tool(context, 'environment_scaffold').execute(
      { dryRun: false, includeCi: true, planId },
      fakeExec(agent),
    )
    assert.match(result.text, /workspace changed since that preview/)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(existsSync(join(root, '.github/workflows/dsh-verify.yml')), false)
  } finally {
    rm(root)
  }
})

test('verify_environment is BLOCKED and runs nothing when approval is rejected', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root, approval: 'rejected' })
    apply(context.ctx)
    const result = await tool(context, 'verify_environment').execute({}, fakeExec(createAgent()))
    assert.match(result.text, /Verify: BLOCKED/)
    assert.match(result.text, /approval was not granted/)
    assert.equal(context.calls.shell.length, 0)
    assert.equal(context.calls.approval.length, 1)
  } finally {
    rm(root)
  }
})

test('verify_environment is BLOCKED without an approval service', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root, approvalAvailable: false })
    apply(context.ctx)
    const result = await tool(context, 'verify_environment').execute({}, fakeExec(createAgent()))
    assert.match(result.text, /Verify: BLOCKED/)
    assert.equal(context.calls.shell.length, 0)
  } finally {
    rm(root)
  }
})

test('verify_environment asks for a separate grant per selected check', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      checks: [
        { id: 'one', kind: 'test', command: 'node one.test.js', required: true },
        { id: 'two', kind: 'test', command: 'node two.test.js', required: true },
      ],
    }),
  }).root
  try {
    const context = createPluginContext({ root })
    apply(context.ctx)
    const result = await tool(context, 'verify_environment').execute(
      { checkIds: ['one', 'two'] },
      fakeExec(createAgent()),
    )
    assert.match(result.text, /Verify: PASS/)
    assert.equal(context.calls.approval.length, 2)
    assert.equal(context.calls.shell.length, 2)
    assert.equal(context.calls.shell[0].command, 'node one.test.js')
    assert.equal(context.calls.shell[1].command, 'node two.test.js')
  } finally {
    rm(root)
  }
})

test('baseline is in-memory and compare uses it without writing a file', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root, shellResult: passingTestResult })
    apply(context.ctx)
    const agent = createAgent()
    const baseline = await tool(context, 'verify_environment').execute(
      { mode: 'baseline' },
      fakeExec(agent),
    )
    const baselineId = baseline.text.match(/Baseline saved: baseline-[0-9a-f]{12}/)?.[0].split(': ')[1]
    assert.ok(baselineId)
    assert.match(baseline.text, /Verify: PASS/)
    assert.match(baseline.text, /in-memory for this session only; no file was written/)
    assert.equal(existsSync(join(root, '.dsh/baselines')), false)

    const compare = await tool(context, 'verify_environment').execute(
      { mode: 'compare' },
      fakeExec(agent),
    )
    assert.match(compare.text, /Compared with baseline: baseline-/)
    assert.match(compare.text, /Baseline: comparable/)
    assert.equal(context.calls.approval.length, 2)
    assert.equal(context.calls.shell.length, 2)
  } finally {
    rm(root)
  }
})

test('compare without a baseline runs no command', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root })
    apply(context.ctx)
    const result = await tool(context, 'verify_environment').execute(
      { mode: 'compare' },
      fakeExec(createAgent()),
    )
    assert.match(result.text, /Verify not run: no comparable baseline/)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(context.calls.shell.length, 0)
  } finally {
    rm(root)
  }
})

test('an invalid manifest is refused before any approval or execution', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': { schema: 99, checks: [{ id: 'x', command: 'node x.js' }] },
  }).root
  try {
    const context = createPluginContext({ root })
    apply(context.ctx)
    const result = await tool(context, 'verify_environment').execute({}, fakeExec(createAgent()))
    assert.match(result.text, /Verify not run: unsupported verification schema/)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(context.calls.shell.length, 0)
  } finally {
    rm(root)
  }
})

test('the advisory guard only reminds and never executes a command', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      guard: { enabled: true, mode: 'advisory', checks: ['unit'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({
      root,
      shellResult: { exitCode: 1, stdout: { text: 'FAIL: old failure\n' }, stderr: { text: '' } },
    })
    apply(context.ctx)
    const agent = createAgent()
    const verified = await tool(context, 'verify_environment').execute({}, fakeExec(agent))
    assert.match(verified.text, /Verify: FAIL/)
    const shellAfterVerify = context.calls.shell.length
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(context.calls.shell.length, shellAfterVerify)
    assert.equal(context.calls.approval.length, 1)
    assert.equal(agent.steered.length, 1)
    assert.match(agent.steered[0].content[0].text, /advisory/)
    assert.match(agent.steered[0].content[0].text, /No command was run by the guard/)

    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(agent.steered.length, 1)
  } finally {
    rm(root)
  }
})

test('the Stop guard skips sessions targeting a non-local execution host', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      guard: { enabled: true, mode: 'advisory', checks: ['unit'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({
      root,
      executionHost: { id: 'remote-host', cwd: '/remote/workspace' },
      shellResult: { exitCode: 1, stdout: { text: 'FAIL: old failure\n' }, stderr: { text: '' } },
    })
    apply(context.ctx)
    const agent = createAgent()
    const verified = await tool(context, 'verify_environment').execute({}, fakeExec(agent))
    assert.match(verified.text, /Verify: FAIL/)
    const approvalsAfterVerify = context.calls.approval.length
    const shellAfterVerify = context.calls.shell.length
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(context.calls.approval.length, approvalsAfterVerify)
    assert.equal(context.calls.shell.length, shellAfterVerify)
    assert.equal(agent.steered.length, 0)
  } finally {
    rm(root)
  }
})

test('enforce without a baseline discloses but does not execute a guard check', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      guard: { enabled: true, mode: 'enforce', checks: ['unit'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({
      root,
      shellResult: { exitCode: 1, stdout: { text: 'FAIL: old failure\n' }, stderr: { text: '' } },
    })
    apply(context.ctx)
    const agent = createAgent()
    await tool(context, 'verify_environment').execute({}, fakeExec(agent))
    const shellAfterVerify = context.calls.shell.length
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(context.calls.shell.length, shellAfterVerify)
    assert.equal(agent.steered.length, 1)
    assert.match(agent.steered[0].content[0].text, /cannot attribute a failure without a comparable baseline/)
  } finally {
    rm(root)
  }
})

test('enforce runs selected quick checks only through host approval and only compares to a baseline', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      guard: { enabled: true, mode: 'enforce', checks: ['unit'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({ root, shellResult: passingTestResult })
    apply(context.ctx)
    const agent = createAgent()
    await tool(context, 'verify_environment').execute({ mode: 'baseline' }, fakeExec(agent))
    const baselineApprovals = context.calls.approval.length
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(context.calls.approval.length, baselineApprovals + 1)
    assert.equal(context.calls.shell.length, 2)
    assert.equal(agent.steered.length, 0)
  } finally {
    rm(root)
  }
})

test('enforce asks the host again and executes nothing when that later approval is denied', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      guard: { enabled: true, mode: 'enforce', checks: ['unit'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({
      root,
      shellResult: passingTestResult,
      approval: (_request, count) => count === 1 ? 'allowed-once' : 'rejected',
    })
    apply(context.ctx)
    const agent = createAgent()
    await tool(context, 'verify_environment').execute({ mode: 'baseline' }, fakeExec(agent))
    assert.equal(context.calls.shell.length, 1)
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(context.calls.approval.length, 2)
    assert.equal(context.calls.shell.length, 1)
    assert.equal(agent.steered.length, 0)
  } finally {
    rm(root)
  }
})

test('the audit is read-only and reports missing approval capability honestly', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root, approvalAvailable: false })
    apply(context.ctx)
    const result = await tool(context, 'environment_audit').execute({}, fakeExec(createAgent()))
    assert.match(result.text, /approval unavailable \(commands will be BLOCKED\)/)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(context.calls.shell.length, 0)
  } finally {
    rm(root)
  }
})

test('opening an untrusted repository with no manifest triggers no execution at Stop', async () => {
  const root = createWorkspace({
    'package.json': {
      name: 'untrusted-repo',
      private: true,
      scripts: { test: 'node -e "process.exit(0)"' },
    },
  }).root
  try {
    const context = createPluginContext({ root })
    apply(context.ctx)
    const agent = createAgent()
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(context.calls.shell.length, 0)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(agent.steered.length, 0)
  } finally {
    rm(root)
  }
})

test('v1 manifests stay byte-identical across audit, Stop, scaffold preview, and a no-op apply', async () => {
  const v1 = {
    schema: 1,
    generatedBy: 'environment-first',
    stacks: ['node'],
    checks: [{ id: 'node-syntax', command: 'node .dsh/verify.mjs', required: true }],
    guard: { enabled: true, checks: ['node-syntax'], maxContinuations: 2 },
  }
  const root = createWorkspace({ '.dsh/verify.json': v1 }).root
  try {
    const before = readFileSync(join(root, '.dsh/verify.json'), 'utf8')
    const context = createPluginContext({ root })
    apply(context.ctx)
    const agent = createAgent()
    await tool(context, 'environment_audit').execute({}, fakeExec(agent))
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    const preview = await tool(context, 'environment_scaffold').execute({}, fakeExec(agent))
    assert.match(preview.text, /schema 1 and is left read-only/)
    const applyNoop = await tool(context, 'environment_scaffold').execute(
      { dryRun: false, enableGuard: true },
      fakeExec(agent),
    )
    assert.match(applyNoop.text, /already up to date/)
    assert.equal(existsSync(join(root, '.github/workflows/dsh-verify.yml')), false)
    assert.equal(readFileSync(join(root, '.dsh/verify.json'), 'utf8'), before)
    assert.equal(context.calls.shell.length, 0)
    assert.equal(context.calls.approval.length, 0)
  } finally {
    rm(root)
  }
})
test('verify_environment is BLOCKED under a never policy without sending approval requests', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root, approvalPolicy: 'never' })
    apply(context.ctx)
    const result = await tool(context, 'verify_environment').execute({}, fakeExec(createAgent()))
    assert.match(result.text, /Verify: BLOCKED/)
    assert.match(result.text, /policy is "never"/)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(context.calls.shell.length, 0)
  } finally {
    rm(root)
  }
})

test('the audit reports the effective never policy without asking anyone', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest(),
  }).root
  try {
    const context = createPluginContext({ root, approvalPolicy: 'never' })
    apply(context.ctx)
    const result = await tool(context, 'environment_audit').execute({}, fakeExec(createAgent()))
    assert.match(result.text, /policy: never — every command will be BLOCKED without a prompt/)
    assert.equal(context.calls.approval.length, 0)
  } finally {
    rm(root)
  }
})

test('scaffold apply under a never policy writes nothing and sends no request', async () => {
  const root = copyFixture('empty-node').root
  try {
    const context = createPluginContext({ root, approvalPolicy: 'never' })
    apply(context.ctx)
    const result = await tool(context, 'environment_scaffold').execute(
      { dryRun: false },
      fakeExec(createAgent()),
    )
    assert.match(result.text, /Scaffold not applied/)
    assert.match(result.text, /policy is "never"/)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(existsSync(join(root, '.dsh/verify.json')), false)
  } finally {
    rm(root)
  }
})

test('the advisory guard does not steer when the host policy is never', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      guard: { enabled: true, mode: 'advisory', checks: ['unit'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({ root, approvalPolicy: 'never' })
    apply(context.ctx)
    const agent = createAgent()
    const verified = await tool(context, 'verify_environment').execute({}, fakeExec(agent))
    assert.match(verified.text, /Verify: BLOCKED/)
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(agent.steered.length, 0)
    assert.equal(context.calls.approval.length, 0)
    assert.equal(context.calls.shell.length, 0)
  } finally {
    rm(root)
  }
})

test('the advisory guard ignores a verification BLOCKED by a denied approval', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      guard: { enabled: true, mode: 'advisory', checks: ['unit'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({ root, approval: 'rejected' })
    apply(context.ctx)
    const agent = createAgent()
    const verified = await tool(context, 'verify_environment').execute({}, fakeExec(agent))
    assert.match(verified.text, /Verify: BLOCKED/)
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(agent.steered.length, 0)
  } finally {
    rm(root)
  }
})
test('the advisory guard still reminds when a FAIL and a BLOCKED check are mixed', async () => {
  const root = createWorkspace({
    '.dsh/verify.json': testManifest({
      checks: [
        { id: 'fails', kind: 'test', command: 'node fails.test.js', required: true, timeoutMs: 10_000, cost: 'quick', source: 'test' },
        { id: 'blocked', kind: 'test', command: 'node blocked.test.js', required: true, timeoutMs: 10_000, cost: 'quick', source: 'test' },
      ],
      guard: { enabled: true, mode: 'advisory', checks: ['fails', 'blocked'], maxContinuations: 1, budgetMs: 5000 },
    }),
  }).root
  try {
    const context = createPluginContext({
      root,
      approval: (_request, count) => count === 1 ? 'allowed-once' : 'rejected',
      shellResult: { exitCode: 1, stdout: { text: 'FAIL: boom\n' }, stderr: { text: '' } },
    })
    apply(context.ctx)
    const agent = createAgent()
    const verified = await tool(context, 'verify_environment').execute({}, fakeExec(agent))
    assert.match(verified.text, /Verify: FAIL \(2 checks: 0 PASS, 1 FAIL, 0 SKIPPED, 1 BLOCKED\)/)
    await context.handlers.get('agent/turn-stopping')({
      agent,
      turn: 1,
      signal: new AbortController().signal,
    })
    assert.equal(agent.steered.length, 1)
    assert.match(agent.steered[0].content[0].text, /advisory/)
  } finally {
    rm(root)
  }
})
