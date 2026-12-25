import { createHash } from 'node:crypto'

import { environmentFingerprint, stableStringify } from './manifest.js'

const MAX_DIAGNOSTICS = 25
const ANSI = /\u001B\[[0-?]*[ -/]*[@-~]/g

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function canonicalDiagnostic(line) {
  return line
    .replace(ANSI, '')
    .trim()
    .replace(/^[\s*+●✖✗-]+/, '')
    .replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)$/, '')
    .replace(/\s+\(\d+(?:\.\d+)?\s*m?s\)\s*$/g, '')
    .replace(/\s+/g, ' ')
}

function isDiagnosticLine(line) {
  return /^(?:not ok\b|FAILED\b|FAIL\b|ERROR\b|Error:|AssertionError\b|Traceback\b|✖\b|✗\b)/.test(line)
    || /\bAssertionError\b/.test(line)
    || /\bNo module named\b/.test(line)
}

/**
 * Extract stable diagnostic identifiers from command output. Diagnostics are
 * intentionally line-based and language-light: one identifier per recognized
 * failure line, with volatile durations and ANSI sequences removed.
 */
export function extractDiagnostics(output) {
  const diagnostics = []
  const seen = new Set()
  for (const rawLine of String(output ?? '').split('\n')) {
    const line = canonicalDiagnostic(rawLine)
    if (line === '' || !isDiagnosticLine(line)) continue
    const id = 'diag-' + sha256(line).slice(0, 16)
    if (seen.has(id)) continue
    seen.add(id)
    diagnostics.push({ id, message: line.slice(0, 500) })
    if (diagnostics.length >= MAX_DIAGNOSTICS) break
  }
  return diagnostics
}

function safeCount(value) {
  return Number.isFinite(value) && value >= 0 ? Math.trunc(value) : null
}

function countsFromText(text) {
  let tests = null
  let passed = null
  let failed = null
  let syntaxFiles = null

  const marker = [...String(text).matchAll(/ENV_FIRST_RESULT=(\{[^\n]*\})/g)].at(-1)
  if (marker !== undefined) {
    try {
      const parsed = JSON.parse(marker[1])
      tests = safeCount(parsed.tests)
      passed = safeCount(parsed.testsPassed)
      failed = safeCount(parsed.testsFailed)
      syntaxFiles = safeCount(parsed.syntaxFiles)
    } catch {
      // A malformed marker is not coverage evidence.
    }
  }

  if (tests === null) {
    const unittest = /Ran\s+(\d+)\s+tests?/i.exec(text)
    if (unittest !== null) tests = safeCount(Number(unittest[1]))
    const nodeTests = /(?:^|\n)\s*(?:#|ℹ)\s*tests\s+(\d+)/.exec(text)
    if (nodeTests !== null) tests = safeCount(Number(nodeTests[1]))
    const nodeFailures = /(?:^|\n)\s*(?:#|ℹ)\s*fail\s+(\d+)/.exec(text)
    if (nodeFailures !== null) failed = safeCount(Number(nodeFailures[1]))
    const nodePasses = /(?:^|\n)\s*(?:#|ℹ)\s*pass\s+(\d+)/.exec(text)
    if (nodePasses !== null) passed = safeCount(Number(nodePasses[1]))
    if (tests !== null && failed === null && passed !== null) failed = Math.max(tests - passed, 0)
  }

  if (syntaxFiles === null) {
    const generated = /verify:\s+(\d+)\s+file\(s\)\s+checked/i.exec(text)
    if (generated !== null) syntaxFiles = safeCount(Number(generated[1]))
  }

  return {
    syntaxFiles,
    tests,
    testsPassed: passed,
    testsFailed: failed,
    behaviorVerified: tests !== null && tests > 0,
  }
}

export function parseCoverage(output) {
  const text = String(output ?? '')
  return countsFromText(text)
}

export function evidenceRef(output) {
  return 'sha256:' + sha256(String(output ?? ''))
}

/** Keep the tail of a stream so the newest failure lines survive. */
export function tailText(text, max = 1_800) {
  if (text.length <= max) return text
  return `…${text.slice(text.length - max)}`
}

/**
 * Summarize selected results without ever turning an incomplete required check
 * into a pass. Any observed failure fails the run; any blocked check prevents a
 * claim that the run completed.
 */
export function summarizeOutcome(results) {
  const counts = { PASS: 0, FAIL: 0, SKIPPED: 0, BLOCKED: 0 }
  for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1

  let status = 'SKIPPED'
  if (results.length > 0) {
    if (counts.FAIL > 0) status = 'FAIL'
    else if (counts.BLOCKED > 0) status = 'BLOCKED'
    else if (results.some(result => result.status === 'SKIPPED' && result.required)) status = 'SKIPPED'
    else status = 'PASS'
  }

  const knownTests = results.filter(result => result.coverage?.tests !== null && result.coverage?.tests !== undefined)
  const tests = knownTests.reduce((total, result) => total + result.coverage.tests, 0)
  const testsPassed = knownTests.reduce((total, result) => total + (result.coverage.testsPassed ?? 0), 0)
  const testsFailed = knownTests.reduce((total, result) => total + (result.coverage.testsFailed ?? 0), 0)
  const behaviorVerified = status === 'PASS'
    && knownTests.length > 0
    && tests > 0
    && testsPassed > 0
    && testsPassed + testsFailed === tests
    && knownTests.every(result => result.status === 'PASS' && result.coverage.behaviorVerified === true)

  return {
    status,
    ok: status === 'PASS',
    results,
    counts,
    coverage: {
      tests,
      testsPassed,
      testsFailed,
      behaviorVerified,
      complete: status === 'PASS',
    },
  }
}

export function evaluateResultStatus({ check, exitCode, timedOut, error, output, truncated }) {
  if (error !== undefined) {
    return { status: 'BLOCKED', reason: 'execution error: ' + error }
  }
  if (timedOut === true) {
    return { status: 'BLOCKED', reason: 'timed out' }
  }
  if (exitCode === undefined || exitCode === null) {
    return { status: 'BLOCKED', reason: 'the command did not return an exit code' }
  }
  if (exitCode !== 0) {
    return { status: 'FAIL', reason: 'exit ' + exitCode }
  }

  const coverage = parseCoverage(output)
  if (check.kind === 'test' && coverage.tests === 0) {
    return {
      status: 'SKIPPED',
      reason: truncated === true
        ? 'no tests observed in truncated output; completion is unknown'
        : 'the command succeeded but no tests were observed',
      coverage,
    }
  }
  return { status: 'PASS', reason: 'exit 0', coverage }
}

export function createBaseline(outcome, { root, baselineId, createdAt = Date.now() } = {}) {
  const environment = environmentFingerprint(root)
  const checks = outcome.results.map(result => ({
    id: result.id,
    kind: result.kind,
    definitionFingerprint: result.definitionFingerprint,
    status: result.status,
    diagnostics: result.diagnostics.map(item => item.id),
    truncated: result.truncated,
  }))
  const payload = { environment, checks: checks.map(item => ({
    id: item.id,
    definitionFingerprint: item.definitionFingerprint,
    status: item.status,
    diagnostics: item.diagnostics,
    truncated: item.truncated,
  })) }
  return {
    schema: 1,
    baselineId: baselineId ?? 'baseline-' + sha256(stableStringify(payload)).slice(0, 12),
    createdAt,
    root: environment.root,
    environment,
    checks,
    outcome: {
      status: outcome.status,
      counts: outcome.counts,
      coverage: outcome.coverage,
    },
  }
}

function flattened(checkId, diagnostic, bucket, reason) {
  return {
    checkId,
    diagnosticId: diagnostic?.id,
    message: diagnostic?.message,
    ...(reason === undefined ? {} : { reason }),
    bucket,
  }
}

function compareCheck(baselineCheck, current, baseline) {
  const unknown = []
  if (current === undefined) {
    unknown.push({ checkId: baselineCheck.id, reason: 'the baseline check was not run in this comparison' })
    return { unknown }
  }
  if (baselineCheck.definitionFingerprint !== current.definitionFingerprint) {
    unknown.push({ checkId: current.id, reason: 'the check definition or its dependencies changed' })
    return { unknown }
  }
  if (baseline.environment.root !== undefined && current.environment?.root !== undefined
    && baseline.environment.root !== current.environment.root) {
    unknown.push({ checkId: current.id, reason: 'the workspace root changed' })
    return { unknown }
  }
  if (!['PASS', 'FAIL'].includes(baselineCheck.status) || !['PASS', 'FAIL'].includes(current.status)) {
    unknown.push({ checkId: current.id, reason: 'baseline or current check did not complete' })
    return { unknown }
  }
  if (baselineCheck.status === 'PASS' && current.status === 'PASS') return {}
  if (baselineCheck.status === 'PASS' && current.status === 'FAIL') {
    if (current.truncated) {
      unknown.push({ checkId: current.id, reason: 'current failure output was truncated; diagnostics may be incomplete' })
      return { unknown }
    }
    const diagnostics = current.diagnostics.length > 0
      ? current.diagnostics
      : [{ id: undefined, message: current.reason }]
    return { new: diagnostics.map(item => flattened(current.id, item, 'new')) }
  }
  if (baselineCheck.status === 'FAIL' && current.status === 'PASS') {
    const baselineDiagnostics = baselineCheck.diagnostics
    return {
      resolved: baselineDiagnostics.length > 0
        ? baselineDiagnostics.map(id => ({ checkId: current.id, diagnosticId: id, bucket: 'resolved' }))
        : [{ checkId: current.id, bucket: 'resolved' }],
    }
  }

  if (baselineCheck.truncated || current.truncated) {
    unknown.push({ checkId: current.id, reason: 'failure output was truncated; diagnostic sets are incomplete' })
    return { unknown }
  }
  const before = new Set(baselineCheck.diagnostics)
  const after = new Set(current.diagnostics.map(item => item.id))
  const result = { new: [], existing: [], resolved: [] }
  for (const item of current.diagnostics) {
    if (before.has(item.id)) result.existing.push(flattened(current.id, item, 'existing'))
    else result.new.push(flattened(current.id, item, 'new'))
  }
  for (const id of before) {
    if (!after.has(id)) result.resolved.push({ checkId: current.id, diagnosticId: id, bucket: 'resolved' })
  }
  return result
}

/**
 * Compare a saved baseline with a fresh outcome. Unmatched definitions,
 * environment drift, incomplete runs, and truncated diagnostics are unknown —
 * they are never attributed to the task.
 */
export function compareOutcome(baseline, outcome, { root, selectedCheckIds } = {}) {
  const currentEnvironment = environmentFingerprint(root ?? baseline?.root ?? process.cwd())
  const environmentMatches = baseline?.environment !== undefined
    && stableStringify(baseline.environment) === stableStringify(currentEnvironment)

  const delta = {
    baselineId: baseline?.baselineId,
    comparable: environmentMatches,
    reason: environmentMatches ? 'comparable' : 'the runtime or workspace environment changed',
    new: [],
    existing: [],
    resolved: [],
    unknown: [],
    perCheck: {},
  }
  if (!environmentMatches) {
    delta.unknown.push({ reason: delta.reason })
    for (const result of outcome.results) {
      delta.perCheck[result.id] = { comparable: false, reason: delta.reason, unknown: delta.unknown }
    }
    return delta
  }

  const baselineChecks = new Map((baseline?.checks ?? []).map(check => [check.id, check]))
  const currentChecks = new Map(outcome.results.map(result => [result.id, { ...result, environment: currentEnvironment }]))
  for (const [id, current] of currentChecks) {
    const saved = baselineChecks.get(id)
    if (saved === undefined) {
      const unknown = [{ checkId: id, reason: 'the check is not in this baseline' }]
      delta.unknown.push(...unknown)
      delta.perCheck[id] = { comparable: false, reason: unknown[0].reason, unknown }
      continue
    }
    const result = compareCheck(saved, current, baseline)
    const perCheck = { comparable: true }
    for (const bucket of ['new', 'existing', 'resolved', 'unknown']) {
      if (result[bucket] !== undefined) {
        delta[bucket].push(...result[bucket])
        perCheck[bucket] = result[bucket]
      }
    }
    delta.perCheck[id] = perCheck
  }
  const selected = selectedCheckIds === undefined ? undefined : new Set(selectedCheckIds)
  for (const id of baselineChecks.keys()) {
    if (selected !== undefined && !selected.has(id)) continue
    if (!currentChecks.has(id) && !delta.unknown.some(item => item.checkId === id)) {
      delta.unknown.push({ checkId: id, reason: 'the baseline check was not run in this comparison' })
    }
  }
  return delta
}

export function attachBaselineDelta(outcome, baseline, options = {}) {
  const delta = compareOutcome(baseline, outcome, options)
  return {
    ...outcome,
    baselineDelta: delta,
    results: outcome.results.map(result => ({
      ...result,
      baselineDelta: delta.perCheck[result.id] ?? {
        comparable: false,
        reason: 'this check was not compared',
        unknown: [],
      },
    })),
  }
}

function formatDuration(durationMs) {
  return (durationMs / 1000).toFixed(1) + 's'
}

function formatDelta(delta) {
  const lines = []
  lines.push('Baseline: ' + (delta.comparable ? 'comparable' : 'NOT comparable — ' + delta.reason))
  if (delta.new?.length > 0) lines.push('  new: ' + delta.new.length)
  if (delta.existing?.length > 0) lines.push('  existing: ' + delta.existing.length)
  if (delta.resolved?.length > 0) lines.push('  resolved: ' + delta.resolved.length)
  if (delta.unknown?.length > 0) lines.push('  unknown: ' + delta.unknown.length + ' (not attributed to this task)')
  for (const item of delta.new ?? []) {
    if (item.checkId) lines.push('  + ' + item.checkId + ': ' + (item.message ?? item.diagnosticId ?? 'new failure'))
  }
  return lines
}

export function formatVerifyOutcome(outcome) {
  const lines = []
  const counts = outcome.counts
  const status = outcome.status ?? (outcome.ok ? 'PASS' : 'FAIL')
  lines.push('Verify: ' + status + ' (' + outcome.results.length + ' checks: '
    + counts.PASS + ' PASS, ' + counts.FAIL + ' FAIL, ' + counts.SKIPPED + ' SKIPPED, '
    + counts.BLOCKED + ' BLOCKED)')
  if (outcome.coverage?.tests > 0) {
    lines.push('Coverage: ' + outcome.coverage.tests + ' test(s) observed, '
      + outcome.coverage.testsPassed + ' passed, ' + outcome.coverage.testsFailed + ' failed')
  } else {
    lines.push('Coverage: no behavioral tests observed; syntax/compile checks alone do not establish behavior')
  }
  for (const result of outcome.results) {
    lines.push('- ' + result.status + ' ' + result.id + ' — ' + result.command
      + ' (' + result.reason + ', ' + formatDuration(result.durationMs) + ')')
    if (result.status !== 'PASS' && result.status !== 'SKIPPED') {
      if (result.error) lines.push('  error: ' + result.error)
      if (result.output) {
        for (const line of result.output.split('\n').slice(-12)) lines.push('  ' + line.slice(0, 220))
      }
      if (result.truncated) {
        lines.push(result.evidencePath
          ? '  output was truncated in this summary; redacted evidence log saved at ' + result.evidencePath + ' (may also be truncated; check its header)'
          : '  output was truncated; no evidence log file was persisted')
      }
    } else if (result.status === 'SKIPPED') {
      if (result.output) {
        const tail = result.output.split('\n').slice(-2).join(' ')
        if (tail.trim() !== '') lines.push('  ' + tail.slice(0, 220))
      }
    }
  }
  if (outcome.baselineDelta !== undefined) lines.push(...formatDelta(outcome.baselineDelta))
  return lines.join('\n')
}

export function formatDiagnostics(diagnostics, max = 5) {
  return diagnostics.slice(0, max).map(item => item.message).filter(Boolean)
}
