import { existsSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'

import {
  checkFingerprint,
  normalizeCheck,
  normalizeChecks,
} from './manifest.js'
import {
  evaluateResultStatus,
  evidenceRef,
  extractDiagnostics,
  parseCoverage,
  summarizeOutcome,
  tailText,
} from './report.js'
import { buildEvidenceArtifact, redactSecrets, writeEvidenceLog } from './evidence.js'
import { NEVER_POLICY_REASON, approvalPolicyFor, approvalService } from './approval.js'

export { normalizeChecks, tailText }

const DEFAULT_TIMEOUT_MS = 180_000
const MAX_TIMEOUT_MS = 600_000
const OUTPUT_TAIL_CHARS = 1_800

const EMPTY_COVERAGE = Object.freeze({
  syntaxFiles: null,
  tests: null,
  testsPassed: null,
  testsFailed: null,
  behaviorVerified: false,
})

function policyFor(ctx, agent) {
  const service = ctx.get?.('sandboxPolicy')
  if (service === undefined || service === null || typeof service.resolve !== 'function') return undefined
  try {
    return service.resolve(agent === undefined ? {} : { session: agent.session })
  } catch {
    return undefined
  }
}

/**
 * The only normal path from a check to the shell. The approval request names
 * the exact command, workspace, timeout, and side-effect class, and the host
 * answers with a one-shot grant only.
 */
export async function authorizeWithHost(ctx, {
  agent,
  root,
  check,
  signal,
  callId,
  toolName = 'verify_environment',
  mode = 'current',
}) {
  const approval = approvalService(ctx)
  if (approval === undefined || approval === null || typeof approval.request !== 'function') {
    return { allowed: false, outcome: 'unavailable', reason: 'host approval service is unavailable; command not run' }
  }
  if (agent === undefined || agent === null) {
    return { allowed: false, outcome: 'unavailable', reason: 'no owning agent for host approval; command not run' }
  }
  if (approvalPolicyFor(ctx, agent) === 'never') {
    return { allowed: false, outcome: 'rejected', reason: NEVER_POLICY_REASON }
  }

  const command = check.cwd === '.'
    ? check.command
    : 'cd ' + check.cwd + ' && ' + check.command
  const reason = [
    'Environment First wants to run one verification command in ' + root + ' (mode: ' + mode + ').',
    'Command: ' + command,
    'Timeout: ' + check.timeoutMs + 'ms',
    'This executes code or scripts and may read/write files or use the network depending on the command.',
    'Approval applies to this single run only; Environment First never reuses or stores it.',
  ].join('\n')
  try {
    const outcome = await approval.request({
      agent,
      toolName,
      ...(callId === undefined ? {} : { callId }),
      reason,
      ...(signal === undefined ? {} : { signal }),
      displayReason: {
        en: 'Run verification command: ' + command,
        zh: '运行验证命令：' + command,
      },
    })
    return {
      allowed: outcome === 'allowed-once',
      outcome,
      reason: outcome === 'allowed-once'
        ? 'host approved this one run'
        : 'host approval was not granted (' + String(outcome) + '); command not run',
    }
  } catch (error) {
    return {
      allowed: false,
      outcome: 'unavailable',
      reason: 'host approval failed: ' + (error instanceof Error ? error.message : String(error)) + '; command not run',
    }
  }
}

/**
 * Check declared prerequisites without executing anything. Missing metadata is
 * not treated as approval to install or invoke a tool.
 */
export function checkPrerequisites(root, check) {
  const missing = []
  const baseDir = check.cwd && check.cwd !== '.' ? join(root, check.cwd) : root
  for (const prerequisite of check.prerequisites ?? []) {
    if (prerequisite.kind === 'node-module') {
      const parts = prerequisite.name.split('/')
      // Resolve from the check's own directory upward toward the workspace root
      // so hoisted monorepo dependencies in root node_modules also count.
      let dir = baseDir
      let installed = false
      while (true) {
        if (existsSync(join(dir, 'node_modules', ...parts))) {
          installed = true
          break
        }
        if (dir === root || !dir.startsWith(root)) break
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
      if (!installed) missing.push('node-module:' + prerequisite.name)
    } else if (prerequisite.kind === 'file') {
      // Resolve file prerequisites relative to the check's own cwd only; never mask a missing
      // subproject file with an unrelated file that happens to sit at the workspace root.
      const target = join(baseDir, prerequisite.path)
      const relTarget = relative(baseDir, target)
      if (relTarget.startsWith('..' + sep) || relTarget === '..' || !existsSync(target)) {
        missing.push('file:' + prerequisite.path)
      }
    }
  }
  return { ok: missing.length === 0, missing }
}

function resultBase(root, check) {
  return {
    id: check.id,
    kind: check.kind,
    command: check.command,
    cwd: check.cwd,
    required: check.required,
    cost: check.cost,
    durationMs: 0,
    exitCode: null,
    timedOut: false,
    truncated: false,
    error: undefined,
    output: '',
    coverage: { ...EMPTY_COVERAGE },
    evidenceRef: evidenceRef(''),
    diagnostics: [],
    definitionFingerprint: checkFingerprint(root, check),
  }
}

function blockedResult(root, check, started, reason, extra = {}) {
  return {
    ...resultBase(root, check),
    ...extra,
    status: 'BLOCKED',
    ok: false,
    reason,
    durationMs: Date.now() - started,
  }
}

function failedDiagnostics(output, reason) {
  const diagnostics = extractDiagnostics(output)
  if (diagnostics.length > 0) return diagnostics
  return [{ id: 'diag-check-failure', message: 'the check failed (' + reason + ')' }]
}

/**
 * Run normalized checks sequentially. Each command is preceded by its own
 * host approval; an approval is never reused for a second command or a
 * re-read manifest entry.
 */
export async function runChecks(ctx, root, rawChecks, options = {}) {
  const { signal, agent, callId, toolName = 'verify_environment', mode = 'current' } = options
  const checks = rawChecks.map(item => normalizeCheck(item)).filter(Boolean)
  const authorization = options.authorize ?? authorizeWithHost
  const sandboxPolicy = policyFor(ctx, agent)
  const results = []
  let cancelled = signal?.aborted === true

  for (const check of checks) {
    const started = Date.now()
    if (cancelled) {
      results.push(blockedResult(root, check, started, 'the verification run was cancelled before this check'))
      continue
    }
    if (signal?.aborted) {
      cancelled = true
      results.push(blockedResult(root, check, started, 'the verification run was cancelled before this check'))
      continue
    }

    const prerequisites = checkPrerequisites(root, check)
    if (!prerequisites.ok) {
      results.push(blockedResult(root, check, started,
        'missing prerequisite(s): ' + prerequisites.missing.join(', ') + '; nothing was installed or executed'))
      continue
    }
    if (typeof ctx.shell?.resolve !== 'function' || typeof ctx.shell?.execute !== 'function') {
      results.push(blockedResult(root, check, started, 'the host shell execution service is unavailable'))
      continue
    }
    // The host's deterministic `never` policy rejects every ask without a
    // prompt: report BLOCKED up front instead of sending a doomed request.
    if (approvalPolicyFor(ctx, agent) === 'never') {
      results.push(blockedResult(root, check, started, NEVER_POLICY_REASON, {
        approvalOutcome: 'rejected',
        approvalRequested: false,
      }))
      continue
    }

    let grant
    try {
      grant = await authorization(ctx, { agent, root, check, signal, callId, toolName, mode })
    } catch (error) {
      grant = {
        allowed: false,
        outcome: 'unavailable',
        reason: 'approval orchestration failed: ' + (error instanceof Error ? error.message : String(error)) + '; command not run',
      }
    }
    if (grant?.allowed !== true) {
      results.push(blockedResult(root, check, started, grant?.reason ?? 'host approval was not granted; command not run', {
        approvalOutcome: grant?.outcome,
      }))
      continue
    }
    if (signal?.aborted) {
      cancelled = true
      results.push(blockedResult(root, check, started, 'the verification run was cancelled after approval; command not run', {
        approvalOutcome: grant.outcome,
      }))
      continue
    }

    const budget = Math.min(Math.max(check.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
    let exitCode = null
    let timedOut = false
    let aborted = false
    let error
    let fullOutput = ''
    let hostTruncated = false
    try {
      const spec = ctx.shell.resolve({
        command: check.command,
        workdir: check.cwd === '.' ? root : join(root, check.cwd),
        timeoutMs: budget,
        ...(signal === undefined ? {} : { signal }),
        ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      })
      const execution = await ctx.shell.execute(spec)
      const result = await execution.result()
      exitCode = result.exitCode
      timedOut = result.timedOut === true
      aborted = result.aborted === true
      hostTruncated = result.stdout?.truncated === true || result.stderr?.truncated === true
      fullOutput = [result.stdout?.text ?? '', result.stderr?.text ?? '']
        .filter(part => part.trim() !== '')
        .join('\n')
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }

    // Redact once so returned tool text, diagnostics (and ledger recurrence messages), coverage,
    // and persisted evidence logs all share the same safe text. Raw output never reaches disk.
    const safeOutput = redactSecrets(fullOutput)
    const truncated = hostTruncated || safeOutput.length > OUTPUT_TAIL_CHARS
    const output = tailText(safeOutput)
    const base = resultBase(root, check)
    const finalizeEvidence = partial => {
      const artifact = buildEvidenceArtifact({
        safeText: safeOutput, hostTruncated, command: check.command, checkId: check.id,
        exitCode: partial.exitCode, status: partial.status,
      })
      const evidencePath = writeEvidenceLog(root, artifact.bytes, artifact.ref, ctx.logger)
      return { evidenceRef: artifact.ref, evidencePath }
    }
    if (error !== undefined) {
      results.push({
        ...base,
        status: 'BLOCKED',
        ok: false,
        reason: 'execution error: ' + error,
        error,
        durationMs: Date.now() - started,
        output,
        truncated,
        ...finalizeEvidence({ exitCode, status: 'BLOCKED' }),
        approvalOutcome: grant.outcome,
      })
      continue
    }
    if (timedOut) {
      results.push({
        ...base,
        status: 'BLOCKED',
        ok: false,
        reason: 'timed out after ' + budget + 'ms',
        exitCode,
        timedOut,
        durationMs: Date.now() - started,
        output,
        truncated,
        ...finalizeEvidence({ exitCode, status: 'BLOCKED' }),
        approvalOutcome: grant.outcome,
      })
      continue
    }
    if (aborted) {
      results.push({
        ...base,
        status: 'BLOCKED',
        ok: false,
        reason: 'the command was cancelled',
        exitCode,
        durationMs: Date.now() - started,
        output,
        truncated,
        ...finalizeEvidence({ exitCode, status: 'BLOCKED' }),
        approvalOutcome: grant.outcome,
      })
      continue
    }
    if (exitCode === undefined || exitCode === null) {
      results.push({
        ...base,
        status: 'BLOCKED',
        ok: false,
        reason: 'the command did not return an exit code',
        exitCode,
        durationMs: Date.now() - started,
        output,
        truncated,
        ...finalizeEvidence({ exitCode, status: 'BLOCKED' }),
        approvalOutcome: grant.outcome,
      })
      continue
    }

    const evaluated = evaluateResultStatus({ check, exitCode, timedOut, error, output: safeOutput, truncated })
    const diagnostics = evaluated.status === 'FAIL' ? failedDiagnostics(safeOutput, evaluated.reason) : []
    const fin = finalizeEvidence({ exitCode, status: evaluated.status })
    results.push({
      ...base,
      status: evaluated.status,
      ok: evaluated.status === 'PASS',
      reason: evaluated.reason,
      exitCode,
      timedOut,
      durationMs: Date.now() - started,
      output,
      truncated,
      coverage: evaluated.coverage ?? parseCoverage(safeOutput),
      evidenceRef: fin.evidenceRef,
      evidencePath: fin.evidencePath,
      diagnostics,
      approvalOutcome: grant.outcome,
    })
  }

  return summarizeOutcome(results)
}
