import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

import { detect, MARKER_FILE, readMarker } from './lib/detect.js'
import { normalizeChecks, runChecks } from './lib/run.js'
import { scaffoldProject } from './lib/scaffold.js'

export const name = 'environment-scaffold'
export const inject = ['tools', 'shell', 'workingDirectory']

const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    additionalProperties: false,
    properties: { text: { type: 'string' } },
    required: ['text'],
  },
  render(_args, value) {
    return [{ type: 'text', text: value.text }]
  },
}

async function workspaceOf(ctx, exec) {
  if (exec.agent === undefined) throw new Error('this tool needs an owning agent workspace')
  return ctx.workingDirectory.ensure(exec.agent, exec.signal)
}

function formatAudit(root, report, marker) {
  const lines = []
  lines.push('Workspace: ' + root)
  lines.push('Stacks: ' + (report.stacks.length > 0 ? report.stacks.join(', ') : 'none recognized'))
  if (report.checks.length > 0) {
    lines.push('Checks detected from project files:')
    for (const check of report.checks) lines.push('- ' + check.id + ': ' + check.command + ' [' + check.how + ']')
  } else {
    lines.push('Checks detected from project files: none')
  }
  if (report.markerPresent) {
    const markerChecks = normalizeChecks(marker?.checks)
    lines.push('Verification manifest: ' + MARKER_FILE + ' (' + markerChecks.length + ' check' + (markerChecks.length === 1 ? '' : 's') + ')')
    const guard = marker?.guard
    if (guard === undefined || guard === null || guard.enabled === false) {
      lines.push('Guard: disabled in the manifest')
    } else {
      const guardIds = Array.isArray(guard.checks) ? guard.checks : []
      lines.push('Guard: enabled' + (guardIds.length > 0 ? ' (' + guardIds.join(', ') + ')' : ''))
    }
    for (const check of markerChecks) lines.push('- ' + check.id + ': ' + check.command)
  } else {
    lines.push('Verification manifest: missing (' + MARKER_FILE + ') — the Stop guard is inactive')
  }
  lines.push('CI workflow: ' + (report.ci ? 'present' : 'none'))
  if (report.suggestions.length > 0) {
    lines.push('Gaps:')
    for (const suggestion of report.suggestions) lines.push('- ' + suggestion)
  }
  lines.push(report.markerPresent
    ? 'Next: run verify_environment before claiming a change works.'
    : 'Next: run environment_scaffold to create the baseline manifest and a fallback check.')
  return lines.join('\n')
}

function formatScaffold(result) {
  if (result.ok !== true) {
    return 'Scaffold not written.\nReason: ' + result.reason
      + (result.stacks?.length > 0 ? '\nStacks: ' + result.stacks.join(', ') : '')
      + (result.written?.length > 0 ? '\nWritten: ' + result.written.join(', ') : '')
      + (result.skipped?.length > 0 ? '\nSkipped: ' + result.skipped.join(', ') : '')
  }
  const lines = []
  lines.push('Scaffold written (existing files were left untouched).')
  lines.push('Stacks: ' + (result.stacks.length > 0 ? result.stacks.join(', ') : 'none recognized'))
  lines.push('Checks saved to ' + MARKER_FILE + ':')
  for (const check of result.checks) lines.push('- ' + check.id + ': ' + check.command)
  const guard = result.guard
  if (guard !== undefined && guard !== null && guard.enabled !== false) {
    lines.push('Guard: enabled; checks: ' + (Array.isArray(guard.checks) ? guard.checks.join(', ') : 'all') + '; maxContinuations: ' + (guard.maxContinuations ?? 2))
  } else {
    lines.push('Guard: disabled in the manifest')
  }
  lines.push('Written: ' + (result.written.length > 0 ? result.written.join(', ') : 'none'))
  if (result.skipped.length > 0) lines.push('Skipped (already existed): ' + result.skipped.join(', '))
  lines.push('Next: run verify_environment; fix failures before claiming success.')
  return lines.join('\n')
}

function formatVerify(outcome) {
  const passed = outcome.results.filter(result => result.ok).length
  const failed = outcome.results.length - passed
  const lines = []
  lines.push('Verify: ' + (outcome.ok ? 'PASS' : 'FAIL') + ' (' + passed + ' passed, ' + failed + ' failed)')
  for (const result of outcome.results) {
    const status = result.ok ? 'PASS' : 'FAIL'
    const reason = result.timedOut ? 'timed out' : result.exitCode === null ? 'no exit code' : 'exit ' + result.exitCode
    const seconds = (result.durationMs / 1000).toFixed(1) + 's'
    lines.push('- ' + status + ' ' + result.id + ' — ' + result.command + ' (' + reason + ', ' + seconds + ')')
    if (!result.ok) {
      if (result.error) lines.push('  error: ' + result.error)
      if (result.output) {
        for (const line of result.output.split('\n').slice(-12)) lines.push('  ' + line.slice(0, 220))
      }
    }
  }
  return lines.join('\n')
}

export function apply(ctx) {
  const guardAttempts = new WeakMap()

  ctx.tools.register({
    name: 'environment_audit',
    description:
      'Inspect the workspace read-only: recognized stacks (node, python, go, rust), the checks already '
      + 'configured or detectable (typecheck, lint, test, build, CI), gaps, and whether a verification '
      + 'manifest exists. Use it at the start of work in an unfamiliar repository or before changing how '
      + 'this repository is verified.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: TEXT_OUTPUT,
    async execute(_args, exec) {
      const root = await workspaceOf(ctx, exec)
      const report = detect(root)
      return { text: formatAudit(root, report, report.markerPresent ? readMarker(root) : undefined) }
    },
  })

  ctx.tools.register({
    name: 'environment_scaffold',
    description:
      'Write the smallest baseline verification setup for this repository: a ' + MARKER_FILE + ' manifest of '
      + 'check commands, optional fallback check scripts, and a GitHub Actions workflow. Never overwrites '
      + 'existing files; run it again to see what is already present. Use when a repository has no checks '
      + 'or the user asks for a safety net.',
    parameters: {
      type: 'object',
      properties: {
        include_ci: {
          type: 'boolean',
          description: 'Also write .github/workflows/dsh-verify.yml when it is missing. Defaults to true.',
        },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const root = await workspaceOf(ctx, exec)
      const result = scaffoldProject(root, { includeCi: args.include_ci !== false })
      return { text: formatScaffold(result) }
    },
  })

  ctx.tools.register({
    name: 'verify_environment',
    description:
      'Run the repository checks recorded in ' + MARKER_FILE + ' (or detected from project files when the '
      + 'manifest is missing) and report PASS/FAIL per check with a bounded output tail. Run it before '
      + 'claiming a change works; it is the same runner the Stop guard uses.',
    parameters: {
      type: 'object',
      properties: {
        checks: {
          type: 'array',
          description: 'Optional check ids to run (for example ["typecheck", "lint"]). Defaults to every manifest check.',
          items: { type: 'string' },
        },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const root = await workspaceOf(ctx, exec)
      const marker = readMarker(root)
      const all = normalizeChecks(marker?.checks ?? detect(root).checks)
      if (all.length === 0) {
        return { text: 'No checks are configured or detectable. Run environment_scaffold first, or add a check command to ' + MARKER_FILE + '.' }
      }
      const wanted = Array.isArray(args.checks) ? args.checks : []
      const selected = wanted.length > 0 ? all.filter(check => wanted.includes(check.id)) : all
      if (selected.length === 0) {
        return { text: 'None of the requested checks exist. Available: ' + all.map(check => check.id).join(', ') }
      }
      const outcome = await runChecks(ctx, root, selected, { signal: exec.signal, agent: exec.agent })
      return { text: formatVerify(outcome) }
    },
  })

  ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    if (agent === undefined || agent === null) return
    try {
      const root = await ctx.workingDirectory.ensure(agent, signal)
      const marker = readMarker(root)
      if (marker === undefined || marker === null) return
      const guard = marker.guard
      if (guard === undefined || guard === null || guard.enabled === false) return
      const all = normalizeChecks(marker.checks)
      const configured = Array.isArray(guard.checks) ? guard.checks : []
      const checks = configured.length > 0 ? all.filter(check => configured.includes(check.id)) : all
      if (checks.length === 0) return

      const outcome = await runChecks(ctx, root, checks, { signal, agent })
      if (outcome.ok) {
        guardAttempts.delete(agent)
        return
      }
      const max = Number.isInteger(guard.maxContinuations) ? guard.maxContinuations : 2
      const attempts = guardAttempts.get(agent) ?? 0
      if (attempts >= max) return
      guardAttempts.set(agent, attempts + 1)

      const failed = outcome.results.filter(result => !result.ok)
      const lines = [
        'Environment guard: ' + failed.length + ' of ' + outcome.results.length
          + ' check(s) failed before you stopped. Fix the cause, or state plainly that the failure predates your change.',
      ]
      for (const result of failed) {
        const reason = result.timedOut ? 'timed out' : 'exit ' + (result.exitCode ?? 'none')
        lines.push('- ' + result.id + ': ' + result.command + ' (' + reason + ')')
        if (result.error) lines.push('  error: ' + result.error)
        if (result.output) {
          const tail = result.output.split('\n').slice(-8).join('\n')
          lines.push('  ' + tail.replaceAll('\n', '\n  ').slice(0, 1200))
        }
      }
      lines.push('This is guard nudge ' + (attempts + 1) + ' of ' + max + '; after that the guard lets the run stop.')
      lines.push('Re-run verify_environment after fixing, and never weaken a check just to make it pass.')
      agent.steer({
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text: lines.join('\n') }],
        source: { kind: 'environment-first-guard' },
      })
    } catch (error) {
      ctx.logger?.warn?.('environment-first guard skipped: ' + (error instanceof Error ? error.message : String(error)))
    }
  })
}
