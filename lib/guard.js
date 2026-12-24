import { randomUUID } from 'node:crypto'

import { readManifest } from './manifest.js'
import { approvalPolicyFor } from './approval.js'
import { compareOutcome, formatDiagnostics } from './report.js'

/**
 * Resolve the effective, conservative guard policy. Legacy manifests can only
 * produce advisory behavior. Empty check lists mean "nothing to enforce" and
 * are never widened to every check.
 */
export function guardPolicy(read) {
  if (read === undefined || read === null || read.executable !== true) {
    return { mode: 'off', checks: [], maxContinuations: 0, budgetMs: 0, reason: read?.error ?? 'manifest unavailable' }
  }
  const guard = read.manifest.guard
  if (read.legacy || guard.enabled === false) {
    return {
      mode: guard.enabled && read.legacy ? 'advisory' : 'off',
      checks: [],
      maxContinuations: guard.maxContinuations,
      budgetMs: guard.budgetMs,
      reason: read.legacy ? 'v1 guard settings cannot authorize execution' : 'guard disabled',
    }
  }
  const mode = ['off', 'advisory', 'enforce'].includes(guard.mode) ? guard.mode : 'advisory'
  const selected = new Set(guard.checks)
  const checks = read.manifest.checks.filter(check => selected.has(check.id) && check.cost === 'quick')
  if (mode === 'enforce' && checks.length === 0) {
    return {
      mode,
      checks: [],
      maxContinuations: guard.maxContinuations,
      budgetMs: guard.budgetMs,
      reason: 'enforce was requested but no selected quick checks are configured; nothing will execute',
    }
  }
  return {
    mode,
    checks,
    maxContinuations: guard.maxContinuations,
    budgetMs: guard.budgetMs,
    reason: 'effective guard mode: ' + mode,
  }
}

function outcomeSignature(outcome) {
  if (outcome === undefined) return undefined
  return JSON.stringify({
    status: outcome.status,
    results: outcome.results?.map(result => ({
      id: result.id,
      status: result.status,
      reason: result.reason,
      diagnostics: result.diagnostics?.map(item => item.id) ?? [],
    })),
  })
}

function resultLine(result) {
  const reasons = formatDiagnostics(result.diagnostics ?? [], 3)
  return '- ' + result.status + ' ' + result.id + ': ' + result.reason
    + (reasons.length > 0 ? ' — ' + reasons.join(' | ') : '')
}

/**
 * Bounded session-local guard controller. Advisory never runs a command.
 * Enforce runs only explicitly selected quick checks, each behind its own
 * host approval, and only attributes failures that are new relative to a
 * comparable baseline. It is a turn corrective, not a commit gate.
 */
export function createGuardController({
  ctx,
  activeRuns,
  getLastOutcome,
  getBaseline,
  runChecks,
  logger,
}) {
  const states = new WeakMap()

  function stateFor(agent) {
    let state = states.get(agent)
    if (state === undefined) {
      state = {
        turn: undefined,
        attempts: 0,
        lastAdvisoryKey: undefined,
        lastAttemptTurn: undefined,
      }
      states.set(agent, state)
    }
    return state
  }

  function steer(agent, text) {
    agent.steer({
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text }],
      source: { kind: 'environment-first-guard' },
    })
  }

  async function handle({ agent, turn, signal }) {
    if (agent === undefined || agent === null) return
    const state = stateFor(agent)
    if (state.turn !== turn) {
      state.turn = turn
      state.attempts = 0
    }

    // The guard only reads the local checkout; a non-local execution host is outside its scope.
    if (typeof ctx.workingDirectory?.host === 'function'
      && ctx.workingDirectory.host(agent.session) !== undefined) return

    let root
    try {
      root = await ctx.workingDirectory.ensure(agent, signal)
    } catch (error) {
      logger?.warn?.('environment-first guard skipped: ' + (error instanceof Error ? error.message : String(error)))
      return
    }
    const read = readManifest(root)
    const policy = guardPolicy(read)
    if (policy.mode === 'off') return

    // With the host's deterministic `never` policy no command can be
    // authorized; steering would only ask the model to retry a blocked path.
    if (approvalPolicyFor(ctx, agent) === 'never') return

    const last = getLastOutcome(agent)
    if (policy.mode === 'advisory') {
      // Advisory follows explicit verification failures only; BLOCKED results
      // (missing approval, dependencies, or a cancelled run) are not evidence
      // that the agent's change is wrong.
      if (last === undefined || last.status !== 'FAIL') {
        state.lastAdvisoryKey = undefined
        return
      }
      const key = outcomeSignature(last)
      if (key === state.lastAdvisoryKey) return
      state.lastAdvisoryKey = key
      const unresolved = (last.results ?? []).filter(result => result.status !== 'PASS' && result.status !== 'SKIPPED')
      steer(agent, [
        'Environment guard (advisory): the last verification result in this session is ' + last.status + '.',
        'No command was run by the guard, and this reminder does not block stopping the turn.',
        ...unresolved.slice(0, 5).map(resultLine),
        'If these failures are already handled or predate your change, state that plainly. Otherwise run verify_environment after fixing.',
      ].join('\n'))
      return
    }

    if (policy.mode !== 'enforce') return
    if (policy.checks.length === 0) {
      if (last !== undefined && last.status !== 'PASS') {
        const key = outcomeSignature(last)
        if (key !== state.lastAdvisoryKey) {
          state.lastAdvisoryKey = key
          steer(agent, [
            'Environment guard: enforce is configured but no selected quick checks are available to run.',
            'This is disclosure only; no command was executed.',
            ...(last.results ?? []).filter(result => result.status !== 'PASS').slice(0, 5).map(resultLine),
          ].join('\n'))
        }
      }
      return
    }
    if (state.attempts >= policy.maxContinuations) return
    if (activeRuns.has(agent.id)) return

    const baseline = getBaseline(agent, root)
    if (baseline === undefined) {
      if (last !== undefined && last.status !== 'PASS') {
        const key = outcomeSignature(last)
        if (key !== state.lastAdvisoryKey) {
          state.lastAdvisoryKey = key
          steer(agent, [
            'Environment guard: enforce cannot attribute a failure without a comparable baseline.',
            'No command was run by the guard. The last explicit verification is shown for disclosure only:',
            ...(last.results ?? []).filter(result => result.status !== 'PASS').slice(0, 5).map(resultLine),
            'Next time, run verify_environment with mode:"baseline" before changing code, then mode:"compare" after.',
          ].join('\n'))
        }
      }
      return
    }

    activeRuns.add(agent.id)
    try {
      const started = Date.now()
      const results = []
      for (const check of policy.checks) {
        if (signal?.aborted) break
        if (Date.now() - started >= policy.budgetMs) break
        if (typeof runChecks !== 'function') break
        const outcome = await runChecks(ctx, root, [check], {
          agent,
          signal,
          toolName: 'environment_guard',
          mode: 'enforce',
        })
        if (outcome?.results !== undefined) results.push(...outcome.results)
      }
      if (results.length === 0) return
      const current = {
        results,
        status: results.some(result => result.status === 'FAIL')
          ? 'FAIL'
          : results.some(result => result.status === 'BLOCKED')
            ? 'BLOCKED'
            : results.some(result => result.status === 'SKIPPED')
              ? 'SKIPPED'
              : 'PASS',
        counts: {
          PASS: results.filter(result => result.status === 'PASS').length,
          FAIL: results.filter(result => result.status === 'FAIL').length,
          SKIPPED: results.filter(result => result.status === 'SKIPPED').length,
          BLOCKED: results.filter(result => result.status === 'BLOCKED').length,
        },
      }
      const delta = compareOutcome(baseline, current, { root })
      if (current.status === 'PASS' || delta.new.length === 0) {
        // Existing failures, blocked checks, and unknown comparisons are
        // disclosure-only. They never consume the correction budget.
        if (delta.unknown.length > 0) {
          state.lastAdvisoryKey = undefined
        }
        return
      }
      if (state.attempts >= policy.maxContinuations) return
      if (signal?.aborted) return
      const nextAttempt = state.attempts + 1
      state.attempts = nextAttempt
      state.lastAdvisoryKey = undefined
      const remaining = policy.maxContinuations - nextAttempt
      steer(agent, [
        'Environment guard (enforce): ' + delta.new.length + ' new regression diagnostic(s) appeared after the baseline.',
        'Each command in this check set was separately approved by the host; the guard cannot grant its own execution permission.',
        ...delta.new.slice(0, 6).map(item => '- ' + item.checkId + ': ' + (item.message ?? item.diagnosticId ?? 'new failure')),
        ...current.results.filter(result => result.status === 'FAIL' || result.status === 'BLOCKED').slice(0, 4).map(resultLine),
        'This is guard correction ' + nextAttempt + ' of ' + policy.maxContinuations
          + (remaining === 0 ? '; no further automatic correction will be attempted.' : '; ' + remaining + ' remaining.'),
        'Fix the new failure, run verify_environment(mode:"compare"), and do not weaken or delete the check.',
      ].join('\n'))
    } catch (error) {
      logger?.warn?.('environment-first guard skipped: ' + (error instanceof Error ? error.message : String(error)))
    } finally {
      activeRuns.delete(agent.id)
    }
  }

  return { handle, states }
}
