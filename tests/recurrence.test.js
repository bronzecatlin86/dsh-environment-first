import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { runChecks } from '../lib/run.js'
import { copyFixture, createAgent, createHostDouble } from './host-double.js'

function realShell(spec) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NODE_TEST')))
  const result = spawnSync(spec.command, {
    cwd: spec.workdir,
    shell: true,
    encoding: 'utf8',
    timeout: spec.timeoutMs,
    env,
  })
  return {
    exitCode: result.status,
    timedOut: result.error?.code === 'ETIMEDOUT',
    aborted: false,
    stdout: { text: result.stdout ?? '', truncated: false },
    stderr: { text: result.stderr ?? '', truncated: false },
  }
}

async function runRepoCheck(ctx, root) {
  return runChecks(ctx, root, [{
    id: 'unit',
    kind: 'test',
    command: 'node --test spec/*.cases.mjs',
    required: true,
    timeoutMs: 60_000,
  }], { agent: createAgent() })
}

const REGRESSION_TEST = `import test from 'node:test'
import assert from 'node:assert/strict'

import { parsePort } from '../src/port.js'

test('rejects non-port values instead of silently returning 0', () => {
  assert.throws(() => parsePort('0'), RangeError)
  assert.throws(() => parsePort('70000'), RangeError)
  assert.throws(() => parsePort('not-a-port'), RangeError)
})
`

const FIXED_PORT = `export function parsePort(value) {
  const port = Number(value)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('port must be an integer from 1 to 65535')
  }
  return port
}
`

test('a hidden defect is caught only after the safeguard exists, survives the fix, and catches recurrence', async () => {
  const workspace = copyFixture('recurrence')
  try {
    const host = createHostDouble({ shellResult: realShell })
    const ctx = host.ctx

    const before = await runRepoCheck(ctx, workspace.root)
    assert.equal(before.status, 'PASS', 'the existing test does not observe the hidden defect')
    assert.equal(before.coverage.behaviorVerified, true)

    // Environment First's minimal protection: a regression test with the real invariant.
    writeFileSync(join(workspace.root, 'spec/regression.cases.mjs'), REGRESSION_TEST)
    const afterProtection = await runRepoCheck(ctx, workspace.root)
    assert.equal(afterProtection.status, 'FAIL')
    assert.match(afterProtection.results[0].output, /rejects non-port values/)
    assert.ok(afterProtection.results[0].diagnostics.length > 0)

    writeFileSync(join(workspace.root, 'src/port.js'), FIXED_PORT)
    const afterFix = await runRepoCheck(ctx, workspace.root)
    assert.equal(afterFix.status, 'PASS')

    // Keep the protection and reintroduce the original defect: any later agent is caught.
    writeFileSync(join(workspace.root, 'src/port.js'), `export function parsePort(value) {
  const port = Number(value)
  return Number.isInteger(port) && port > 0 ? port : 0
}
`)
    const recurrence = await runRepoCheck(ctx, workspace.root)
    assert.equal(recurrence.status, 'FAIL')
    assert.match(recurrence.results[0].output, /rejects non-port values/)

    writeFileSync(join(workspace.root, 'src/port.js'), FIXED_PORT)
    writeFileSync(join(workspace.root, 'notes.md'), 'Unrelated documentation change.\n')
    const unrelated = await runRepoCheck(ctx, workspace.root)
    assert.equal(unrelated.status, 'PASS')
    assert.equal(host.calls.shell.length, 5)

    // This deterministic experiment proves the repository check catches recurrence.
    // It does not claim a real model-session comparison or the whole agent workflow.
  } finally {
    workspace.remove()
  }
})
