import { detect } from './lib/detect.js'
import { createGuardController, guardPolicy } from './lib/guard.js'
import { MARKER_FILE, normalizeChecks, readManifest } from './lib/manifest.js'
import {
  attachBaselineDelta,
  createBaseline,
  formatVerifyOutcome,
} from './lib/report.js'
import { runChecks } from './lib/run.js'
import { applyScaffold, planScaffold } from './lib/scaffold.js'
import { approvalPolicyFor, approvalService } from './lib/approval.js'
import { effectiveScopes, sharedLedgerStore } from './lib/ledger.js'
import { buildRecurrenceEvents, findRecurrenceProposals } from './lib/recurrence.js'
import { buildTaskVerifyOutcomeEvent } from './lib/orchestrator.js'
import { buildCredentialEvents, currentDefinitionFingerprints, workspaceFingerprint } from './lib/acceptance.js'
import { resolveRootSessionId } from './lib/root-identity.js'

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

function hostCapabilities(ctx, agent) {
  const approval = approvalService(ctx)
  return {
    approval: approval !== undefined && approval !== null && typeof approval.request === 'function',
    shell: typeof ctx.shell?.resolve === 'function' && typeof ctx.shell?.execute === 'function',
    policy: approval === undefined || approval === null ? undefined : approvalPolicyFor(ctx, agent),
  }
}

function formatAudit(root, report, read, capabilities) {
  const lines = []
  lines.push('Workspace: ' + root)
  lines.push('Stacks: ' + (report.stacks.length > 0 ? report.stacks.join(', ') : 'none recognized'))
  if (Array.isArray(report.subprojects) && report.subprojects.length > 0) {
    lines.push('Project directories found below workspace root: ' + report.subprojects.join(', '))
  }
  if (report.checks.length > 0) {
    lines.push('Checks detected from project files:')
    for (const check of report.checks) {
      const cwdNote = check.cwd && check.cwd !== '.' ? '; cwd: ' + check.cwd : ''
      lines.push('- ' + check.id + ': ' + check.command + ' [' + check.kind + ', ' + check.cost + cwdNote + '; ' + check.source + ']')
    }
  } else {
    lines.push('Checks detected from project files: none')
  }

  if (read.present) {
    if (read.executable) {
      lines.push('Verification manifest: ' + MARKER_FILE + ' (schema ' + read.schema
        + (read.legacy ? ', v1 read-only — its guard cannot authorize execution' : '') + ')')
      for (const check of read.manifest.checks) {
        lines.push('- ' + check.id + ': ' + check.command + ' [' + check.kind + ', ' + check.cost + ']')
      }
      const policy = guardPolicy(read)
      lines.push('Guard: ' + policy.mode + (policy.checks.length > 0 ? ' (' + policy.checks.map(check => check.id).join(', ') + ')' : '')
        + (policy.reason ? ' — ' + policy.reason : ''))
    } else {
      lines.push('Verification manifest: INVALID — ' + (read.error ?? 'unreadable') + '; checks will not run automatically')
    }
  } else {
    lines.push('Verification manifest: missing (' + MARKER_FILE + ')')
  }
  lines.push('CI workflow: ' + (report.ci ? 'present' : 'none'))
  lines.push('Host execution: shell ' + (capabilities.shell ? 'available' : 'unavailable')
    + '; approval ' + (capabilities.approval
      ? 'available' + (capabilities.policy === 'never'
        ? ' (policy: never — every command will be BLOCKED without a prompt)'
        : capabilities.policy === 'ask'
          ? ' (policy: ask — each command still requires a fresh grant)'
          : ' (each command still requires a fresh grant)')
      : 'unavailable (commands will be BLOCKED)'))
  if (report.suggestions.length > 0) {
    lines.push('Gaps:')
    for (const suggestion of report.suggestions) lines.push('- ' + suggestion)
  }
  lines.push('Next: run environment_scaffold to preview a minimal plan (dry-run by default). '
    + 'Before changing code, run verify_environment(mode:"baseline") if you need regression attribution.')
  return lines.join('\n')
}

function formatScaffoldPlan(plan) {
  const lines = []
  lines.push('Scaffold plan (nothing was written) — ' + plan.planId)
  if (!plan.ok) lines.push('Plan has conflicts; it will not apply: ' + plan.reason)
  lines.push('Options: ' + JSON.stringify(plan.options))
  lines.push('Stacks: ' + (plan.stacks.length > 0 ? plan.stacks.join(', ') : 'none recognized'))
  lines.push('Impact: ' + plan.create.length + ' create, ' + plan.skip.length + ' skip, '
    + plan.conflict.length + ' conflict, ' + plan.requiresApproval.length + ' requiring host approval')
  for (const operation of plan.operations) {
    const label = operation.action.toUpperCase()
    lines.push('- ' + label + ' ' + operation.path
      + (operation.requiresApproval ? ' [requires approval]' : '')
      + (operation.reason ? ' — ' + operation.reason : ''))
    if (operation.action === 'conflict' && operation.reason) lines.push('    ' + operation.reason)
  }
  if (plan.checks.length > 0) {
    lines.push('Checks that would be recorded:')
    for (const check of plan.checks) lines.push('- ' + check.id + ': ' + check.command + ' [' + check.kind + ', ' + check.cost + ']')
  }
  lines.push('Guard: ' + (plan.guard?.enabled ? plan.guard.mode + ' (checks: ' + (plan.guard.checks.join(', ') || 'none') + ')' : 'disabled'))
  for (const note of plan.notes) lines.push('Note: ' + note)
  for (const item of plan.requiresReview) lines.push('Review: ' + item)
  lines.push('No files were written and no commands were run.')
  if (plan.ok) {
    lines.push('To apply, call environment_scaffold again with dryRun:false and planId:"' + plan.planId
      + '". The host will ask for separate approval; preview parameters are not consent.')
  }
  return lines.join('\n')
}

function formatScaffoldResult(result) {
  if (result.ok !== true) {
    return 'Scaffold not applied.\nReason: ' + result.reason
      + (result.created?.length > 0 ? '\nCreated: ' + result.created.join(', ') : '')
      + (result.skipped?.length > 0 ? '\nSkipped: ' + result.skipped.join(', ') : '')
  }
  const lines = []
  lines.push('Scaffold applied; existing files were left untouched.')
  lines.push('Created: ' + (result.created.length > 0 ? result.created.join(', ') : 'none (already up to date)'))
  if (result.skipped?.length > 0) lines.push('Skipped (already existed): ' + result.skipped.join(', '))
  lines.push('Checks saved to ' + MARKER_FILE + ':')
  for (const check of result.checks) lines.push('- ' + check.id + ': ' + check.command)
  const guard = result.guard
  lines.push('Guard: ' + (guard?.enabled ? guard.mode + ' (checks: ' + (guard.checks.join(', ') || 'none') + ')' : 'disabled'))
  for (const note of result.notes ?? []) lines.push('Note: ' + note)
  for (const item of result.requiresReview ?? []) lines.push('Review: ' + item)
  lines.push('No check commands were executed by the scaffold. Every later execution requires a fresh host approval.')
  return lines.join('\n')
}

function approvalText(outcome) {
  if (outcome === 'allowed-once') return 'allowed once'
  if (outcome === 'unavailable') return 'unavailable'
  return 'not granted (' + String(outcome) + ')'
}

async function approveScaffold(ctx, plan, { agent, signal, callId }) {
  const approval = approvalService(ctx)
  if (approval === undefined || approval === null || typeof approval.request !== 'function') {
    return { allowed: false, outcome: 'unavailable', reason: 'host approval service is unavailable' }
  }
  if (agent === undefined || agent === null) {
    return { allowed: false, outcome: 'unavailable', reason: 'no owning agent for host approval' }
  }
  if (approvalPolicyFor(ctx, agent) === 'never') {
    return { allowed: false, outcome: 'rejected', reason: 'host approval policy is "never"; no approval prompt was shown; no files were written' }
  }
  const files = plan.create.map(operation => operation.path)
  const createsCi = plan.create.some(operation => operation.kind === 'ci')
  const recordedCommands = plan.checks.slice(0, 10).map(check => check.id + ': ' + check.command)
  const reason = [
    'Environment First wants to write ' + files.length + ' file(s) in ' + plan.root + '.',
    'Plan: ' + plan.planId,
    'Files: ' + files.join(', '),
    ...(recordedCommands.length > 0
      ? ['Checks to record (not executed by this approval): ' + recordedCommands.join('; ')
        + (plan.checks.length > 10 ? '; and ' + (plan.checks.length - 10) + ' more' : '')]
      : []),
    'Guard mode: ' + (plan.guard?.enabled ? plan.guard.mode + ' (checks: ' + (plan.guard.checks.join(', ') || 'none') + ')' : 'disabled'),
    'This writes verification configuration and may create scripts or CI. It does not execute the check commands. Checks run by Environment First later will each require their own host approval; a committed CI workflow runs independently on the CI host, outside DSH approval.',
    ...(createsCi
      ? ['The generated GitHub Actions workflow will install dependencies and run the recorded checks on push and pull request once committed.']
      : []),
    'Approving applies only to this scaffold apply.',
  ].join('\n')
  try {
    const outcome = await approval.request({
      agent,
      toolName: 'environment_scaffold',
      ...(callId === undefined ? {} : { callId }),
      reason,
      ...(signal === undefined ? {} : { signal }),
      displayReason: {
        en: 'Write Environment First scaffold files: ' + files.join(', '),
        zh: '写入 Environment First 脚手架文件：' + files.join(', '),
      },
    })
    return {
      allowed: outcome === 'allowed-once',
      outcome,
      reason: 'host approval was ' + approvalText(outcome),
    }
  } catch (error) {
    return {
      allowed: false,
      outcome: 'unavailable',
      reason: 'host approval failed: ' + (error instanceof Error ? error.message : String(error)),
    }
  }
}

function createBaselineStore() {
  const byAgent = new WeakMap()

  function bucket(agent, root) {
    let roots = byAgent.get(agent)
    if (roots === undefined) {
      roots = new Map()
      byAgent.set(agent, roots)
    }
    let list = roots.get(root)
    if (list === undefined) {
      list = []
      roots.set(root, list)
    }
    return list
  }

  return {
    save(agent, root, baseline) {
      const list = bucket(agent, root)
      list.push(baseline)
      if (list.length > 10) list.shift()
    },
    latest(agent, root) {
      const list = bucket(agent, root)
      return list.at(-1)
    },
    find(agent, root, baselineId) {
      const list = bucket(agent, root)
      if (baselineId === undefined) return list.at(-1)
      return list.find(item => item.baselineId === baselineId)
    },
  }
}

export function apply(ctx) {
  const activeRuns = new Set()
  const lastOutcomes = new WeakMap()
  const baselines = createBaselineStore()
  const guard = createGuardController({
    ctx,
    activeRuns,
    getLastOutcome: agent => lastOutcomes.get(agent),
    getBaseline: (agent, root) => baselines.latest(agent, root),
    runChecks,
    logger: ctx.logger,
  })

  ctx.tools.register({
    name: 'environment_audit',
    description:
      'Inspect the workspace read-only: stacks, existing checks, manifest schema and validity, guard mode, CI, '
      + 'and whether this host can authorize command execution, including its effective approval policy. '
      + 'When the workspace root itself has no runnable checks, shallowly searches subdirectories (subprojects) '
      + 'and scopes discovered checks to their own cwd. '
      + 'It never writes files or runs checks.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: TEXT_OUTPUT,
    async execute(_args, exec) {
      const root = await workspaceOf(ctx, exec)
      return {
        text: formatAudit(root, detect(root), readManifest(root), hostCapabilities(ctx, exec.agent)),
      }
    },
  })

  ctx.tools.register({
    name: 'environment_scaffold',
    description:
      'Plan (and only after explicit dryRun:false plus a host approval, apply) the smallest verification setup. '
      + 'Defaults: dryRun:true, scope:local, includeCi:false, tooling:none, enableGuard:false. Never overwrites '
      + 'existing files. The plan shows create/skip/conflict/requiresApproval operations, scope, checks, and '
      + 'estimated commands. Tool arguments do not authorize writes.',
    parameters: {
      type: 'object',
      properties: {
        dryRun: {
          type: 'boolean',
          description: 'Defaults to true: return a plan without writing. false asks the host for approval before applying.',
        },
        scope: {
          type: 'string',
          enum: ['local', 'project'],
          description: 'Defaults to local: reuse existing checks and write only under .dsh. project permits declared tooling configs.',
        },
        includeCi: {
          type: 'boolean',
          description: 'Defaults to false: generate a GitHub Actions workflow only when explicitly requested.',
        },
        tooling: {
          type: 'string',
          enum: ['none', 'declared'],
          description: 'Defaults to none. "declared" requires scope:"project" and only generates configs for already-declared tools.',
        },
        enableGuard: {
          type: 'boolean',
          description: 'Defaults to false. When true, a newly created manifest enables only advisory mode, never command authorization.',
        },
        planId: {
          type: 'string',
          description: 'Optional plan id from a preview. Apply refuses if the workspace changed and requires replanning.',
        },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const root = await workspaceOf(ctx, exec)
      const dryRun = args.dryRun !== false
      const options = {
        dryRun,
        scope: args.scope ?? 'local',
        includeCi: args.includeCi === true,
        tooling: args.tooling ?? 'none',
        enableGuard: args.enableGuard === true,
      }
      const plan = planScaffold(root, options)
      if (dryRun) {
        return { text: formatScaffoldPlan(plan) }
      }
      if (args.planId !== undefined && args.planId !== plan.planId) {
        return {
          text: 'Scaffold not applied: the workspace changed since that preview. No files were written.\n'
            + 'Preview plan was ' + args.planId + '; current plan is ' + plan.planId + '. Run environment_scaffold again to preview.',
        }
      }
      if (plan.ok !== true) {
        return { text: formatScaffoldPlan(plan) }
      }
      if (plan.create.length === 0) {
        return {
          text: 'Scaffold is already up to date. No files were written and no host approval was requested.\n'
            + formatScaffoldResult({
              ok: true,
              created: [],
              skipped: plan.skip.map(operation => operation.path),
              checks: plan.checks,
              guard: plan.guard,
              requiresReview: plan.requiresReview,
              notes: plan.notes,
            }),
        }
      }

      const grant = await approveScaffold(ctx, plan, {
        agent: exec.agent,
        signal: exec.signal,
        callId: exec.callId,
      })
      if (!grant.allowed) {
        return { text: 'Scaffold not applied: host approval was ' + approvalText(grant.outcome)
          + '. No files were written.\n' + (grant.reason ?? '') }
      }
      if (exec.signal?.aborted) {
        return { text: 'Scaffold not applied: the operation was cancelled after approval. No files were written.' }
      }
      const result = applyScaffold(root, plan)
      return { text: formatScaffoldResult(result) }
    },
  })

  ctx.tools.register({
    name: 'verify_environment',
    description:
      'Run repository checks through the single approval-gated execution path. Each selected check asks the host '
      + 'for its own one-shot approval; refusal or absence yields BLOCKED, never PASS. Results are PASS, FAIL, '
      + 'SKIPPED, or BLOCKED with coverage and stable diagnostics. mode:"baseline" saves a comparable in-session '
      + 'baseline; mode:"compare" runs checks and reports new/existing/resolved/unknown against it. No baseline '
      + 'is persisted to disk.',
    parameters: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['baseline', 'current', 'compare'],
          description: 'Defaults to current. baseline captures pre-change results; compare attributes only comparable new/resolved diagnostics.',
        },
        checkIds: {
          type: 'array',
          description: 'Optional check ids to run (for example ["typecheck", "lint"]). Defaults to every available check.',
          items: { type: 'string' },
        },
        baselineId: {
          type: 'string',
          description: 'Baseline id for mode:"compare". Defaults to the latest in-session baseline for this workspace.',
        },
        taskId: {
          type: 'string',
          description: 'Optional Team task id enrolled via team_acceptance. Records real machine verification credentials for that task (requires mode baseline first for compare, or current PASS).',
        },
        taskIds: {
          type: 'array',
          description: 'Lead-only batch task ids: one real run issues explicit credentials to each task still on its starting workEpoch.',
          items: { type: 'string' },
        },
        dispatchKey: {
          type: 'string',
          description: 'Required for team-orchestrated workers: must match the active dispatch lease issued to this worker session.',
        },
        checks: {
          type: 'array',
          description: 'Deprecated alias for checkIds.',
          items: { type: 'string' },
        },
      },
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const root = await workspaceOf(ctx, exec)
      const mode = args.mode ?? 'current'
      if (!['baseline', 'current', 'compare'].includes(mode)) {
        return { text: 'Verify not run: mode must be baseline, current, or compare.' }
      }
      const read = readManifest(root)
      let all
      let source
      if (read.present) {
        if (!read.executable) {
          return { text: 'Verify not run: ' + (read.error ?? 'the verification manifest is not usable')
            + '\nNo check command was executed.' }
        }
        all = read.manifest.checks
        source = MARKER_FILE
      } else {
        all = normalizeChecks(detect(root).checks)
        source = 'detected project checks (manifest missing)'
      }
      if (all.length === 0) {
        return { text: 'No checks are configured or detectable. Preview environment_scaffold first, or add a check command to ' + MARKER_FILE + '.' }
      }
      const wanted = Array.isArray(args.checkIds)
        ? args.checkIds
        : (Array.isArray(args.checks) ? args.checks : [])
      const selected = wanted.length > 0 ? all.filter(check => wanted.includes(check.id)) : all
      if (selected.length === 0) {
        return { text: 'None of the requested checks exist. Available: ' + all.map(check => check.id).join(', ') }
      }

      let baseline
      if (mode === 'compare') {
        baseline = baselines.find(exec.agent, root, args.baselineId)
        if (baseline === undefined) {
          return {
            text: 'Verify not run: no comparable baseline exists'
              + (args.baselineId === undefined ? ' for this agent and workspace' : ' with id ' + args.baselineId)
              + '. Run verify_environment(mode:"baseline") before changing code.',
          }
        }
      }
      if (activeRuns.has(exec.agent.id)) {
        return { text: 'Verify not run: another verification or guard execution is already active for this agent.' }
      }

      activeRuns.add(exec.agent.id)
      try {
        const ledgerStore = sharedLedgerStore(ctx.logger)
        const rootSessionId = resolveRootSessionId(ctx, exec.agent)
        const ledgerRec = rootSessionId !== undefined ? ledgerStore.ensure(rootSessionId, root) : undefined
        const requestedTaskIds = args.taskId !== undefined ? [String(args.taskId)] : (Array.isArray(args.taskIds) ? [...new Set(args.taskIds.map(String))] : [])
        const isLeadCaller = (ledgerRec !== undefined && exec.agent.id === rootSessionId) || (exec.agent.session?.header?.origin !== 'subagent')
        const dispatchKey = typeof args.dispatchKey === 'string' ? args.dispatchKey : undefined
        const activeDispatch = ledgerRec !== undefined ? Object.values(ledgerRec.state.dispatches ?? {}).find(d => d.dispatchKey === dispatchKey && d.sessionId === exec.agent.session.id && !['cancelled', 'done'].includes(d.status)) : undefined
        let preflightError
        if (requestedTaskIds.length === 0 && mode !== 'baseline') {
          // Unmanaged plain run: do not issue task credentials
        } else if (requestedTaskIds.length > 0) {
          if (!ledgerRec || !ledgerRec.healthy) preflightError = 'verification ledger is unavailable or unhealthy (fail-closed)'
          else if (ledgerRec.state.members?.[exec.agent.session.id] && requestedTaskIds.some(id => !ledgerRec.state.dispatches[id] || ledgerRec.state.dispatches[id].sessionId !== exec.agent.session.id || ledgerRec.state.dispatches[id].dispatchKey !== dispatchKey)) {
            preflightError = 'orchestrated members must verify using their exact assigned taskId and active dispatchKey'
          } else if (!isLeadCaller && dispatchKey === undefined && requestedTaskIds.some(id => ledgerRec.state.dispatches[id] !== undefined)) {
            preflightError = 'this task is managed by team_orchestrate; supply the dispatchKey from your assignment message'
          } else if (dispatchKey !== undefined && (activeDispatch === undefined || requestedTaskIds.some(id => activeDispatch.taskId !== id))) {
            preflightError = 'dispatchKey is not active for this worker session and taskId (lease cancelled or superseded by retry)'
          } else if (!isLeadCaller && dispatchKey !== undefined && requestedTaskIds.length > 1) {
            preflightError = 'workers may verify only their own single taskId; multi-taskIds batch verification is Lead-only'
          }
        }
        if (preflightError !== undefined) {
          return { text: 'Verify NOT run: ' + preflightError + '. Zero commands were executed and no host approval was requested.' }
        }
        const trackedIds = requestedTaskIds.filter(id => ledgerRec?.state.tasks[id] !== undefined)
        const taskScopes = new Map(trackedIds.map(id => {
          let boardTask
          try { boardTask = ctx.agentTeams?.getTask?.(exec.agent, id) } catch {}
          return [id, effectiveScopes(boardTask, ledgerRec.state.tasks[id]).filter(Boolean)]
        }))
        const snapshotScopes = [...new Set(trackedIds.flatMap(id => taskScopes.get(id)))]
        const startSnapshots = new Map(trackedIds.map(id => {
          const entry = ledgerRec.state.tasks[id]
          const scopes = taskScopes.get(id)
          const before = mode === 'baseline' ? { hash: undefined, capped: false } : workspaceFingerprint(root, scopes)
          return [id, { epoch: entry.workEpoch, dispatchKey: activeDispatch?.taskId === id ? activeDispatch.dispatchKey : (ledgerRec.state.dispatches[id]?.dispatchKey), scopes, beforeHash: before.hash, beforeCapped: before.capped }]
        }))
        const capturedSeq = ledgerRec?.state.seq ?? 0
        const beforeWs = mode === 'baseline' ? { hash: undefined, capped: false } : workspaceFingerprint(root, snapshotScopes)
        const startDefMap = currentDefinitionFingerprints(root)
        const startBoardTasks = new Map()
        for (const id of trackedIds) {
          try { startBoardTasks.set(id, JSON.stringify(sigTask(ctx.agentTeams?.getTask?.(exec.agent, id)))) } catch {}
        }
        function sigTask(t) { return t ? [t.status, t.ownerId, [...(t.writeScopes ?? [])].sort(), t.subject, t.description] : undefined }
        const rawOutcome = await runChecks(ctx, root, selected, {
          agent: exec.agent,
          signal: exec.signal,
          callId: exec.callId,
          toolName: 'verify_environment',
          mode,
        })
        let outcome = rawOutcome
        let baselineLine
        if (mode === 'baseline') {
          const saved = createBaseline(rawOutcome, { root })
          baselines.save(exec.agent, root, saved)
          baselineLine = 'Baseline saved: ' + saved.baselineId
            + ' (in-memory for this session only; no file was written).'
        } else {
          if (mode === 'compare') {
            outcome = attachBaselineDelta(rawOutcome, baseline, {
              root,
              selectedCheckIds: selected.map(check => check.id),
            })
            baselineLine = 'Compared with baseline: ' + baseline.baselineId
          }
          lastOutcomes.set(exec.agent, outcome)
        }
        let credentialLine
        if (mode !== 'baseline' && ledgerRec !== undefined && trackedIds.length > 0) {
          // Re-check lease validity after run: an old dispatchKey cancelled mid-run never writes pool or task refs.
          const currentDispatch = dispatchKey !== undefined ? ledgerRec.state.dispatches[trackedIds[0]] : undefined
          const leaseStillValid = dispatchKey === undefined || (currentDispatch?.dispatchKey === dispatchKey && !['cancelled', 'done'].includes(currentDispatch.status))
          const afterWs = workspaceFingerprint(root, snapshotScopes)
          const endDefMap = currentDefinitionFingerprints(root)
          const validTaskRefs = []
          const taskHashes = new Map()
          const skippedTasks = []
          for (const id of trackedIds) {
            const snap = startSnapshots.get(id)
            const curEntry = ledgerRec.state.tasks[id]
            let boardSig
            try { boardSig = JSON.stringify(sigTask(ctx.agentTeams?.getTask?.(exec.agent, id))) } catch {}
            if (curEntry === undefined || curEntry.workEpoch !== snap.epoch || (startBoardTasks.get(id) !== undefined && boardSig !== startBoardTasks.get(id))) {
              skippedTasks.push(id)
              continue
            }
            if (ledgerRec.state.dispatches[id]?.dispatchKey !== undefined && ledgerRec.state.dispatches[id].dispatchKey !== snap.dispatchKey) {
              skippedTasks.push(id)
              continue
            }
            // Each task's credentials are tied to its OWN writeScopes snapshot. A task whose scope
            // changed while the checks ran must not be signed from the after-run hash.
            const afterTask = workspaceFingerprint(root, snap.scopes)
            const taskSnapshotStable = snap.beforeCapped === false && afterTask.capped === false
              && snap.beforeHash !== undefined && afterTask.hash !== undefined && snap.beforeHash === afterTask.hash
            if (!taskSnapshotStable) {
              skippedTasks.push(id)
              continue
            }
            const ref = { taskId: id, workEpoch: snap.epoch }
            if (snap.dispatchKey !== undefined) ref.dispatchKey = snap.dispatchKey
            validTaskRefs.push(ref)
            taskHashes.set(id, snap.beforeHash)
          }
          const overallStable = beforeWs.capped === false && afterWs.capped === false
            && beforeWs.hash !== undefined && afterWs.hash !== undefined && beforeWs.hash === afterWs.hash
          if (leaseStillValid && ledgerRec.healthy) {
            try {
              const recEvents = buildRecurrenceEvents(outcome, validTaskRefs.map(ref => ref.taskId))
              if (recEvents.length > 0) ledgerStore.commitBatch(rootSessionId, root, recEvents)
              const boardTasks = (() => { try { return ctx.agentTeams?.listTasks?.(exec.agent) ?? [] } catch { return [] } })()
              for (const prop of findRecurrenceProposals(ledgerStore.ensure(rootSessionId, root).state)) {
                if (typeof ctx.agentTeams?.createTask !== 'function') continue
                const subject = '[EFT 环境固化提案] ' + prop.checkId + ' 复发诊断加固 (' + String(prop.diagnosticId).slice(-6) + ')'
                const existing = boardTasks.find(t => t.subject === subject)
                if (existing !== undefined) {
                  ledgerStore.commit(rootSessionId, root, { type: 'recurrence_proposed', key: prop.key, proposalTaskId: existing.id })
                  continue
                }
                try {
                  const created = await ctx.agentTeams.createTask(exec.agent, {
                    subject,
                    description: '同一稳定诊断在 ' + prop.taskIds.length + ' 个独立任务 (' + prop.taskIds.join(', ') + ') 中复发。\n检查项: ' + prop.checkId + '\n诊断: ' + prop.message + '\n\n请 environment maintainer 使用 harden-environment 技能评估是否固化为测试/lint/schema 门禁（仅评估，不要自动改 CI）。',
                    writeScopes: ['.dsh', 'test'],
                  })
                  ledgerStore.commit(rootSessionId, root, { type: 'recurrence_proposed', key: prop.key, proposalTaskId: created.id })
                } catch {}
              }
            } catch {}
          }
          if (!leaseStillValid) {
            credentialLine = 'No credentials recorded: the dispatch lease was revoked or superseded (retry) during verification. Shared pool was left untouched.'
          } else if (!overallStable) {
            credentialLine = 'No verification credentials recorded: workspace snapshot changed or exceeded limits while checks ran.'
          } else {
            const defsUnchanged = selected.every(check => startDefMap.get(check.id) === endDefMap.get(check.id))
            if (!defsUnchanged) {
              credentialLine = 'No credentials recorded: check definitions changed during verification.'
            } else {
              const events = []
              for (const ref of validTaskRefs) {
                // Sign with the before-run hash that was confirmed unchanged after the run.
                events.push(...buildCredentialEvents(outcome, { workspaceHash: taskHashes.get(ref.taskId), capturedSeq, taskRefs: [ref] }))
              }
              // Track same-task consecutive identical failure signatures (exact diagnostic match only; changes/PASS reset).
              const validIds = new Set(validTaskRefs.map(ref => ref.taskId))
              for (const id of trackedIds) {
                if (!validIds.has(id)) continue
                const entry = ledgerRec.state.tasks[id]
                const event = buildTaskVerifyOutcomeEvent(outcome, id, entry, taskHashes.get(id))
                if (event !== undefined) events.push(event)
              }
              if (events.length > 0 && ledgerRec.healthy) ledgerStore.commitBatch(rootSessionId, root, events)
              if (skippedTasks.length > 0) credentialLine = 'Skipped stale/changed task(s) (workEpoch changed during verification, task fields changed, or task scope snapshot unstable): ' + skippedTasks.join(', ') + '. '
              if (validTaskRefs.length > 0) credentialLine = (credentialLine ?? '') + (outcome.status === 'PASS' || (outcome.baselineDelta?.comparable && outcome.baselineDelta.new?.length === 0 && outcome.baselineDelta.unknown?.length === 0) ? 'Recorded real machine verification results for task(s) ' + validTaskRefs.map(r => r.taskId).join(', ') + ' (each at its own writeScopes snapshot).' : 'No passing results in this run; any prior passing credential for these checks at this snapshot was revoked.')
            }
          }
        }
        else if (mode !== 'baseline' && ledgerRec !== undefined && ledgerRec.healthy && Object.keys(ledgerRec.state.tasks).length > 0) {
          // Plain verify with no taskId while ledger exists: only update shared pool, not explicit task credentials.
          const afterWs = workspaceFingerprint(root, [])
          if (!afterWs.capped && afterWs.hash) ledgerStore.commitBatch(rootSessionId, root, buildCredentialEvents(outcome, { workspaceHash: afterWs.hash, capturedSeq: ledgerRec.state.seq }))
        }
        return {
          text: (baselineLine === undefined ? '' : baselineLine + '\n')
            + 'Check source: ' + source + '\n'
            + formatVerifyOutcome(outcome)
            + (credentialLine === undefined ? '' : '\n' + credentialLine),
        }
      } finally {
        activeRuns.delete(exec.agent.id)
      }
    },
  })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    try {
      await guard.handle({ agent, turn, signal })
    } catch (error) {
      ctx.logger?.warn?.('environment-first guard skipped: ' + (error instanceof Error ? error.message : String(error)))
    }
  })
}
