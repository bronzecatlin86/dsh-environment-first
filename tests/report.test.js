import test from 'node:test'
import assert from 'node:assert/strict'

import {
  attachBaselineDelta,
  compareOutcome,
  createBaseline,
  extractDiagnostics,
  formatVerifyOutcome,
  parseCoverage,
  summarizeOutcome,
} from '../lib/report.js'
import { createWorkspace } from './host-double.js'

function result(id, status, {
  diagnostics = [],
  fingerprint = 'fp-one',
  truncated = false,
  required = true,
  tests = null,
  testsPassed = null,
  testsFailed = null,
  output = '',
} = {}) {
  return {
    id,
    kind: 'test',
    command: 'node --test',
    cwd: '.',
    required,
    status,
    ok: status === 'PASS',
    reason: status === 'FAIL' ? 'exit 1' : status.toLowerCase(),
    exitCode: status === 'PASS' ? 0 : status === 'FAIL' ? 1 : null,
    durationMs: 10,
    truncated,
    output,
    diagnostics: diagnostics.map(message => ({
      id: 'diag-' + message.replaceAll(' ', '-'),
      message,
    })),
    coverage: {
      syntaxFiles: null,
      tests,
      testsPassed,
      testsFailed,
      behaviorVerified: tests !== null && tests > 0,
    },
    definitionFingerprint: fingerprint,
  }
}

function outcome(...results) {
  return summarizeOutcome(results)
}

test('an observed FAIL outranks BLOCKED and none of them can become PASS', () => {
  const summary = outcome(
    result('one', 'PASS'),
    result('two', 'FAIL', { diagnostics: ['old'] }),
    result('three', 'BLOCKED'),
  )
  assert.equal(summary.status, 'FAIL')
  assert.equal(summary.ok, false)
  assert.equal(summary.counts.BLOCKED, 1)
})

test('a required SKIPPED check prevents an overall PASS', () => {
  const summary = outcome(
    result('syntax', 'PASS', { tests: 0, testsPassed: 0, testsFailed: 0 }),
    result('test', 'SKIPPED', { tests: 0, testsPassed: 0, testsFailed: 0 }),
  )
  assert.equal(summary.status, 'SKIPPED')
  assert.equal(summary.ok, false)
})

test('passing syntax checks without tests do not claim behavioral verification', () => {
  const summary = outcome(result('syntax', 'PASS', { tests: 0, testsPassed: 0, testsFailed: 0 }))
  assert.equal(summary.status, 'PASS')
  assert.equal(summary.coverage.behaviorVerified, false)
  assert.match(formatVerifyOutcome(summary), /no behavioral tests observed/)
})

test('behavior is verified only when observed tests passed completely', () => {
  const passed = outcome(result('test', 'PASS', { tests: 2, testsPassed: 2, testsFailed: 0 }))
  assert.equal(passed.coverage.behaviorVerified, true)
  const skippedOne = outcome(result('test', 'PASS', { tests: 2, testsPassed: 1, testsFailed: 0 }))
  assert.equal(skippedOne.coverage.behaviorVerified, false)
})

test('baseline comparison separates existing, new, and resolved diagnostics', () => {
  const workspace = createWorkspace({})
  try {
    const baseline = createBaseline(outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure'] }),
    ), { root: workspace.root, createdAt: 1 })
    const current = outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure', 'new failure'] }),
    )
    const delta = compareOutcome(baseline, current, { root: workspace.root })
    assert.equal(delta.comparable, true)
    assert.equal(delta.new.length, 1)
    assert.equal(delta.new[0].diagnosticId, 'diag-new-failure')
    assert.equal(delta.existing.length, 1)
    assert.equal(delta.existing[0].diagnosticId, 'diag-old-failure')
    assert.equal(delta.resolved.length, 0)
  } finally {
    workspace.remove()
  }
})

test('a resolved old failure is reported without claiming new progress elsewhere', () => {
  const workspace = createWorkspace({})
  try {
    const baseline = createBaseline(outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure'] }),
    ), { root: workspace.root })
    const current = outcome(result('unit', 'PASS'))
    const delta = compareOutcome(baseline, current, { root: workspace.root })
    assert.equal(delta.resolved.length, 1)
    assert.equal(delta.new.length, 0)
  } finally {
    workspace.remove()
  }
})

test('changed check definitions or dependencies make the comparison unknown', () => {
  const workspace = createWorkspace({})
  try {
    const baseline = createBaseline(outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure'], fingerprint: 'fp-before' }),
    ), { root: workspace.root })
    const current = outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure'], fingerprint: 'fp-after' }),
    )
    const delta = compareOutcome(baseline, current, { root: workspace.root })
    assert.equal(delta.comparable, true)
    assert.equal(delta.unknown.length, 1)
    assert.equal(delta.new.length, 0)
    assert.match(delta.unknown[0].reason, /definition or its dependencies changed/)
  } finally {
    workspace.remove()
  }
})

test('truncated failure output cannot produce new or resolved attribution', () => {
  const workspace = createWorkspace({})
  try {
    const baseline = createBaseline(outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure'], truncated: true }),
    ), { root: workspace.root })
    const current = outcome(
      result('unit', 'FAIL', { diagnostics: ['new failure'], truncated: true }),
    )
    const delta = compareOutcome(baseline, current, { root: workspace.root })
    assert.equal(delta.new.length, 0)
    assert.equal(delta.resolved.length, 0)
    assert.equal(delta.unknown.length, 1)
    assert.match(delta.unknown[0].reason, /truncated/)
  } finally {
    workspace.remove()
  }
})

test('a changed runtime/workspace environment makes the whole baseline incomparable', () => {
  const one = createWorkspace({})
  const two = createWorkspace({})
  try {
    const baseline = createBaseline(outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure'] }),
    ), { root: one.root })
    const current = outcome(result('unit', 'FAIL', { diagnostics: ['old failure'] }))
    const delta = compareOutcome(baseline, current, { root: two.root })
    assert.equal(delta.comparable, false)
    assert.equal(delta.new.length, 0)
    assert.match(delta.reason, /environment changed/)
  } finally {
    one.remove()
    two.remove()
  }
})

test('attachBaselineDelta provides both an overview and per-result deltas', () => {
  const workspace = createWorkspace({})
  try {
    const baseline = createBaseline(outcome(
      result('unit', 'FAIL', { diagnostics: ['old failure'] }),
    ), { root: workspace.root })
    const current = outcome(result('unit', 'FAIL', { diagnostics: ['new failure'] }))
    const attached = attachBaselineDelta(current, baseline, { root: workspace.root })
    assert.equal(attached.baselineDelta.new.length, 1)
    assert.equal(attached.results[0].baselineDelta.new.length, 1)
  } finally {
    workspace.remove()
  }
})

test('coverage understands the scaffold marker, Node TAP, and Python unittest', () => {
  assert.deepEqual(
    parseCoverage('ENV_FIRST_RESULT={"syntaxFiles":3,"tests":2,"testsPassed":2,"testsFailed":0}\n'),
    { syntaxFiles: 3, tests: 2, testsPassed: 2, testsFailed: 0, behaviorVerified: true },
  )
  const node = parseCoverage('# tests 4\n# pass 3\n# fail 1\n')
  assert.equal(node.tests, 4)
  assert.equal(node.testsPassed, 3)
  assert.equal(node.testsFailed, 1)
  const python = parseCoverage('Ran 3 tests in 0.010s\n\nOK\n')
  assert.equal(python.tests, 3)
})

test('diagnostic ids ignore ANSI and durations but change with the failure', () => {
  const first = extractDiagnostics('\u001b[31mFAIL: old failure\u001b[0m (12ms)')
  const second = extractDiagnostics('FAIL: old failure (99ms)')
  const changed = extractDiagnostics('FAIL: different failure')
  assert.equal(first.length, 1)
  assert.equal(first[0].id, second[0].id)
  assert.notEqual(first[0].id, changed[0].id)
})
