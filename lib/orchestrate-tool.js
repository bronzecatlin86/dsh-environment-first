import { randomUUID } from 'node:crypto'
import { applyPlan, reconcileWithBoard } from './ledger.js'
import { evaluateTaskAcceptance, formatTaskVerification } from './acceptance.js'
import { presetForRole, isReadOnlyRole } from './roles.js'
import { formatDispatchHeader, makeDispatchKey, memberSessionContainsDispatchKey, readMemberEventsSafe } from './dispatch.js'
import { STANDBY_PROMPT, buildAssignmentMessage, buildHandoffText, buildUpstreamHandoffText, planAdvance } from './orchestrator.js'
import { effectiveScopes, isExternalOwnerChange } from './ledger.js'
import { normalizeModelPool, pickRoute } from './routing.js'
import { createAutoAdvanceController } from './auto-advance.js'
import { resolveRootAgent } from './root-identity.js'

export const MAX_ATTEMPTS_DEFAULT = 2
export const MAX_ATTEMPTS_CAP = 5

function taskSig(t) {
  return t ? JSON.stringify([t.status, t.ownerId, [...(t.writeScopes ?? [])].sort(), t.subject, t.description]) : undefined
}

export function createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled }) {
  // Track in-flight delivery promises per rootSessionId so restart recovery never races an active send.
  const inFlight = new Map()
  const controllers = new Map()
  const recoveryBootAt = Date.now()

  function workspaceRootSync(rootAgent) {
    const current = ctx.workingDirectory?.get?.(rootAgent?.session)
    if (typeof current === 'string' && current !== '') return current
    return rootAgent?.session?.header?.cwd ?? (ctx.workingDirectory?.defaultDirectory ?? process.cwd())
  }

  async function resolveModelOptionsAsync(rootAgent, overrides) {
    if (overrides?.provider && overrides?.model) return { provider: overrides.provider, model: overrides.model }
    try {
      const cur = rootAgent?.model?.current?.()
      if (cur?.provider && cur?.model) return { provider: cur.provider, model: cur.model, ...(cur.reasoningEffort ? { reasoningEffort: cur.reasoningEffort } : {}) }
    } catch {}
    try {
      const rc = rootAgent?.session?.requestContext?.()
      if (rc?.provider && rc?.model) return { provider: rc.provider, model: rc.model }
    } catch {}
    try {
      const hcfg = rootAgent?.session?.requestHeader?.()?.config
      if (hcfg?.provider && hcfg?.model) return { provider: hcfg.provider, model: hcfg.model }
    } catch {}
    try {
      const def = ctx.get?.('agentDefaultModel')?.current?.()
      if (def?.provider && def?.model) return { provider: def.provider, model: def.model }
    } catch {}
    return undefined
  }

  function routeForTask(rootSessionId, rootPath, role, opts) {
    const rec = ledgerStore.ensure(rootSessionId, rootPath)
    let pool = rec.state.routePool ?? []
    if (opts.modelPool !== undefined) {
      pool = normalizeModelPool(opts.modelPool)
      ledgerStore.commit(rootSessionId, rootPath, { type: 'route_pool', pool })
    } else if (opts.model?.provider && opts.model?.model) {
      // Explicit single model override without pool
      return { ...opts.model, key: opts.model.provider + '/' + opts.model.model, fromPool: false }
    }
    if (pool.length === 0) return undefined
    const stateNow = ledgerStore.ensure(rootSessionId, rootPath).state
    const choice = pickRoute(pool, { role, routes: stateNow.routes ?? {}, cursor: stateNow.routeCursor ?? 0, now: Date.now(), baseCooldownMs: opts.cooldownBaseMs ?? 30_000 })
    if (!choice) return undefined
    ledgerStore.commit(rootSessionId, rootPath, { type: 'route_cursor', cursor: choice.cursor })
    return { provider: choice.provider, model: choice.model, key: choice.key, fromPool: true, halfOpen: choice.halfOpen, fallbackAllCooling: choice.fallbackAllCooling }
  }

  function rootSlotBudget(rootAgent) {
    try {
      const limit = ctx.subagents.maxActiveSubagents
      if (typeof limit !== 'number' || !Number.isFinite(limit)) return 8
      // Count resident live agents under this root (conservative approximation of busy slots)
      const all = ctx.agents?.list?.() ?? []
      const treeSize = all.filter(a => { try { return ctx.subagents.rootOf(a) === rootAgent && a !== rootAgent } catch { return false } }).length
      return Math.max(0, limit - treeSize)
    } catch { return 4 }
  }

  async function callTools(agent, name, args, signal) {
    return ctx.tools.execute({ calls: [{ name, arguments: args, callId: randomUUID() }], agent, signal: signal ?? new AbortController().signal })
  }

  async function readBoardTask(rootAgent, taskId) {
    try { return ctx.agentTeams.getTask(rootAgent, taskId) } catch { return undefined }
  }

  async function deliverPrompt(rootInfo, childId, text, controller) {
    const p = ctx.subagents.sendMessage(rootInfo.agent, childId, [{ type: 'text', text }], { signal: controller.signal })
    if (!inFlight.has(rootInfo.id)) inFlight.set(rootInfo.id, new Set())
    const bag = inFlight.get(rootInfo.id)
    bag.add(p)
    try { await p } finally { bag.delete(p) }
  }

  /** Execute the 4-step dispatch for an already-enrolled pending task (Lead-only). */
  async function dispatchTask(rootAgent, rootSessionId, rootPath, taskId, role, opts) {
    const state = ledgerStore.ensure(rootSessionId, rootPath).state
    let entry = state.tasks[taskId]
    const prevDispatch = state.dispatches[taskId]
    const attempt = (prevDispatch?.attempt ?? 0) + 1
    let dk = makeDispatchKey(taskId, entry.workEpoch, attempt)
    let routeChoice
    let modelOpts
    const controller = new AbortController()
    let childId
    let reused = false

    // Failpoint hook for tests: inject after chosen step
    const failAt = opts.failpoint
    const boom = () => { if (failAt) throw new Error('INJECTED_FAILPOINT:' + failAt) }

    // Step 0: ensure a published continuable member exists so official reassign(owner) succeeds.
    const boardBefore = await readBoardTask(rootAgent, taskId)
    const existingOwnerSession = boardBefore?.ownerId
    const isKnownMember = existingOwnerSession && ledgerStore.ensure(rootSessionId, rootPath).state.members?.[existingOwnerSession] && !ledgerStore.ensure(rootSessionId, rootPath).state.members[existingOwnerSession].cancelled
    const existingLive = existingOwnerSession ? Boolean(ctx.agents?.get?.(existingOwnerSession)) : false
    if (existingOwnerSession && existingLive && boardBefore.status === 'in_progress' && (isKnownMember || prevDispatch?.sessionId === existingOwnerSession) && (!prevDispatch || prevDispatch.status === 'intent')) {
      childId = existingOwnerSession
      reused = true
    } else if (role === 'builder' && prevDispatch?.sessionId && prevDispatch?.status === 'done' && opts.allowReuse) {
      childId = prevDispatch.sessionId
      reused = true
    } else {
      routeChoice = routeForTask(rootSessionId, rootPath, role, opts)
      modelOpts = routeChoice ? { provider: routeChoice.provider, model: routeChoice.model } : await resolveModelOptionsAsync(rootAgent, opts.model)
      if (!modelOpts) return { taskId, ok: false, reason: 'could not resolve provider/model for member spawn (select a model on the Lead session first or configure modelPool)' }
      childId = randomUUID()
      // Persist role assignment BEFORE startActivation so agent/created and guard see it.
      const roleRes = ledgerStore.commitBatch(rootSessionId, rootPath, [{ type: 'member_role', sessionId: childId, role, taskId, rolePreset: presetForRole(role) }])
      if (!roleRes.ok) return { taskId, ok: false, reason: 'could not persist member role: ' + roleRes.reason }
      roles.bySessionId.set(childId, role)
      controllers.set(childId, controller)
      const act = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: role + '-' + taskId.slice(0, 16),
        parent: rootAgent,
        childId,
        prompt: [{ type: 'text', text: STANDBY_PROMPT }],
        agentPreset: presetForRole(role),
        agentOptions: modelOpts,
        delivery: 'caller',
        maxDepth: 2,
        signal: controller.signal,
      })
      // Observe activation lifecycle without blocking this tool call.
      act.result.catch(() => {}).finally(() => { controllers.delete(childId) })
    }
    boom('after_start')

    // Official reassign (only when owner differs or task not already in_progress under this owner)
    let boardTask = await readBoardTask(rootAgent, taskId)
    if (!boardTask) return { taskId, ok: false, reason: 'task vanished from board' }
    if (boardTask.ownerId !== childId || boardTask.status !== 'in_progress') {
      const revision = boardTask.revision
      await ctx.agentTeams.updateTask(rootAgent, { taskId, expectedRevision: revision, action: 'reassign', owner: ctx.agents.get(childId)?.session?.id ?? childId })
    }
    boom('after_reassign')

    // Write dispatch intent BEFORE sendMessage
    ledgerStore.commit(rootSessionId, rootPath, { type: 'board_seen', taskId, status: 'in_progress', ownerId: childId, revision: boardTask.revision, writeScopes: boardTask.writeScopes, subjectSnapshot: boardTask.subject, descriptionSnapshot: boardTask.description })
    const latestEntry = ledgerStore.ensure(rootSessionId, rootPath).state.tasks[taskId] ?? entry
    entry = latestEntry
    dk = makeDispatchKey(taskId, latestEntry.workEpoch, attempt)
    const actualModelKey = routeChoice?.key
      ?? (reused ? prevDispatch?.modelKey : undefined)
      ?? (modelOpts?.provider && modelOpts?.model ? modelOpts.provider + '/' + modelOpts.model : undefined)
    const intentRes = ledgerStore.commit(rootSessionId, rootPath, {
      type: 'dispatch_lease', taskId, attempt, workEpoch: latestEntry.workEpoch, sessionId: childId, dispatchKey: dk,
      status: 'intent', role, modelKey: actualModelKey, modelSource: routeChoice?.fromPool ? 'pool' : (reused ? (prevDispatch?.modelSource ?? 'reused') : 'default'), cooldownBaseMs: opts.cooldownBaseMs ?? 30_000, writeScopes: effectiveScopes(boardTask, entry), startedAt: Date.now(), leaseExpiresAt: Date.now() + (opts.leaseMs ?? 30 * 60_000),
    })
    if (!intentRes.ok) return { taskId, ok: false, reason: 'intent NOT persisted, refusing to send: ' + intentRes.reason }
    boom('after_intent')

    // Build assignment payload
    const handoff = buildUpstreamHandoffText(taskId, ctx.agentTeams.listTasks(rootAgent), ledgerStore.ensure(rootSessionId, rootPath).state, entry)
    const message = buildAssignmentMessage({ dk, taskId, subject: boardTask.subject, entry, handoffText: handoff, root: rootPath, role })

    await deliverPrompt({ id: rootSessionId, agent: rootAgent }, childId, message, controller)
    boom('after_send')

    const ackRes = ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'acked' })
    if (routeChoice?.halfOpen) ledgerStore.commit(rootSessionId, rootPath, { type: 'route_health', key: routeChoice.key, halfOpenStart: true })
    return { taskId, ok: true, childId, attempt, workEpoch: entry.workEpoch, dispatchKey: dk, reused, ackSaved: ackRes.ok, messagePreview: message.slice(0, 120) }
  }

  async function revokeDeadDispatch(rootAgent, rootSessionId, rootPath, taskId, d) {
    const board = await readBoardTask(rootAgent, taskId)
    if (board?.status === 'completed' || board?.status === 'deleted') {
      const res = ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'done', reason: 'board-terminal' })
      return { taskId, action: res.ok ? 'board-terminal' : 'board-terminal-persist-failed' }
    }
    const res = ledgerStore.commitBatch(rootSessionId, rootPath, [
      { type: 'dispatch_lease', taskId, status: 'cancelled', reason: 'member-unavailable-takeover' },
      { type: 'member_role', sessionId: d.sessionId, role: d.role ?? 'builder', taskId, cancelled: true },
      { type: 'epoch', taskId, reason: 'orchestrate-dead-member-takeover', note: 'previous dispatch member unavailable; old lease revoked' },
    ])
    return res.ok
      ? { taskId, action: 'superseded-dead-member' }
      : { taskId, action: 'takeover-persist-failed', reason: res.reason }
  }

  /** Reconcile in-flight intents (has dispatchKey not yet acked/done/cancelled) without blind resend. */
  async function reconcileDispatches(rootAgent, rootSessionId, rootPath) {
    const rec = ledgerStore.ensure(rootSessionId, rootPath)
    if (!rec.healthy) return []
    const actions = []
    const now = Date.now()
    for (const [taskId, d] of Object.entries(rec.state.dispatches ?? {})) {
      if (!['intent'].includes(d.status)) continue
      // Is there a live delivery promise still running in this process? Never touch it.
      if ((inFlight.get(rootSessionId)?.size ?? 0) > 0) {
        actions.push({ taskId, action: 'kept-inflight' })
        continue
      }
      const child = ctx.agents?.get?.(d.sessionId)
      if (!child || !child.session?.readEvents) {
        // A member from a previous Host process is not live. A dispatch only known as
        // an unacknowledged intent is safe to supersede: revoke the old lease/key and
        // advance the epoch so advance can spawn a fresh member; never blind-send to a dead handle.
        const takeover = await revokeDeadDispatch(rootAgent, rootSessionId, rootPath, taskId, d)
        actions.push(takeover)
        continue
      }
      try {
        const events = await child.session.readEvents(0)
        if (memberSessionContainsDispatchKey(events, d.dispatchKey)) {
          ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'acked', reconciledAt: now })
          actions.push({ taskId, action: 'confirmed-and-acked' })
        } else if (now - recoveryBootAt < 500 && now - (d.updatedAt ?? now) < 10_000) {
          actions.push({ taskId, action: 'within-grace-wait' })
        } else {
          // Log is readable, key absent, and no in-flight promise -> safe to resend with the SAME dispatchKey.
          const controller = controllers.get(d.sessionId) ?? new AbortController()
          controllers.set(d.sessionId, controller)
          const entry = rec.state.tasks[taskId]
          const boardTask = await readBoardTask(rootAgent, taskId)
          const msg = buildAssignmentMessage({ dk: d.dispatchKey, taskId, subject: boardTask?.subject ?? taskId, entry, root: rootPath, role: d.role ?? 'builder' })
          await deliverPrompt({ id: rootSessionId, agent: rootAgent }, d.sessionId, msg, controller)
          ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'acked', resentAt: now })
          actions.push({ taskId, action: 'safely-resent-same-key' })
        }
      } catch {
        ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'delivery_unknown' })
        actions.push({ taskId, action: 'delivery_unknown', reason: 'could not read member events' })
      }
    }
    return actions
  }

  async function runAdvanceCore(rootAgent, rootSessionId, rootPath, rawArgs) {
      const filterIds = Array.isArray(rawArgs.taskIds) ? new Set(rawArgs.taskIds.map(String)) : undefined
      const boardTasks = ctx.agentTeams.listTasks(rootAgent)
      const wantedBoard = filterIds ? boardTasks.filter(t => filterIds.has(t.id)) : boardTasks
      const recon = await reconcileDispatches(rootAgent, rootSessionId, rootPath)
      const syncEvents = []
      let state = ledgerStore.ensure(rootSessionId, rootPath).state
      const byId = new Map(wantedBoard.map(t => [t.id, t]))
      for (const [tid, entry] of Object.entries(state.tasks)) {
        const b = byId.get(tid)
        if (!b) continue
        const reopened = entry.seenStatus === 'completed' && b.status !== 'completed'
        const ownerChg = isExternalOwnerChange(state, entry, b.ownerId, tid)
        if (reopened || ownerChg) syncEvents.push({ type: 'epoch', taskId: tid, reason: reopened ? 'official-reopen' : 'official-owner-change' })
        syncEvents.push({ type: 'board_seen', taskId: tid, status: b.status, ownerId: b.ownerId, revision: b.revision, writeScopes: b.writeScopes ?? entry.writeScopes, subjectSnapshot: b.subject, descriptionSnapshot: b.description })
      }
      if (syncEvents.length) ledgerStore.commitBatch(rootSessionId, rootPath, syncEvents)
      state = ledgerStore.ensure(rootSessionId, rootPath).state
      const slotBudget = Math.min(rawArgs.maxParallel ?? 3, rootSlotBudget(rootAgent))
      const plan = planAdvance({ boardTasks: wantedBoard, ledgerState: state, root: rootPath, maxParallel: Math.max(0, slotBudget), defaultRole: rawArgs.role ?? 'builder' })
      const results = []
      const failpoint = rawArgs.failpoint
      for (const item of plan.selected) {
        const r = await dispatchTask(rootAgent, rootSessionId, rootPath, item.taskId, item.role ?? rawArgs.role ?? 'builder', { failpoint, modelPool: rawArgs.modelPool, cooldownBaseMs: rawArgs.cooldownBaseMs })
        results.push(r)
        if (failpoint) break
      }
      const outLines = ['team_orchestrate advance (non-blocking, official Team board is authoritative):']
      if (recon.length) outLines.push('Reconciled prior intents: ' + JSON.stringify(recon))
      for (const r of results) outLines.push(r.ok ? '- Started ' + r.taskId + ' (child ' + r.childId.slice(0, 8) + ', model ' + (ledgerStore.ensure(rootSessionId, rootPath).state.dispatches?.[r.taskId]?.modelKey ?? '?') + ', epoch ' + r.workEpoch + ', dk ' + r.dispatchKey + ')' : '- FAILED to start ' + r.taskId + ': ' + r.reason)
      for (const s of plan.skipped.slice(0, 12)) outLines.push('- Skipped ' + s.taskId + ': ' + s.reason)
      return { text: outLines.join('\n'), results, plan }
  }

  const auto = createAutoAdvanceController({
    onAdvance: async (rootSessionId, cfg) => {
      const rootAgent = ctx.agents.get?.(rootSessionId) ?? (() => { try { return [...(ctx.agents.list?.() ?? [])].find(a => a.session?.id === rootSessionId) } catch { return undefined } })()
      if (!rootAgent) return { haltReason: 'lead-session-not-live' }
      const rootPath = ctx.workingDirectory?.get?.(rootAgent.session) ?? rootAgent.session?.header?.cwd
      const recNow = ledgerStore.ensure(rootSessionId, rootPath)
      if (!recNow.healthy) return { haltReason: 'ledger-unhealthy' }
      // Check halt conditions BEFORE advancing:
      // 0. manual tasks must be assigned/signed by the Lead; auto-advance never dispatches them.
      const boardBefore = (() => { try { return ctx.agentTeams.listTasks(rootAgent) } catch { return [] } })()
      const readyManual = boardBefore.filter(t => t.status === 'pending' && t.ready === true && recNow.state.tasks[t.id]?.mode === 'manual')
      if (readyManual.length > 0) {
        return { haltReason: 'manual-acceptance-required', haltDetails: 'ready manual task(s) ' + readyManual.map(t => t.id).join(', ') + ' require Lead assignment/sign-off; auto-advance will not dispatch them' }
      }
      // 1. maxAttempts exceeded for any enrolled task
      for (const [tid, entry] of Object.entries(recNow.state.tasks)) {
        const d = recNow.state.dispatches[tid]
        const boardT = (() => { try { return ctx.agentTeams.getTask(rootAgent, tid) } catch { return undefined } })()
        if (boardT?.status === 'deleted' || boardT?.status === 'completed') continue
        if ((d?.attempt ?? 0) >= cfg.maxAttempts && d && !['done'].includes(d.status) && boardT?.status !== 'completed') {
          return { haltReason: 'max-attempts-reached', haltDetails: 'task ' + tid + ' already attempted ' + (d?.attempt ?? 0) + ' times (max ' + cfg.maxAttempts + '); Lead review needed' }
        }
      }
      const result = await runAdvanceCore(rootAgent, rootSessionId, rootPath, { maxParallel: 3 })
      // After advancing, check what remains:
      const boardAfter = ctx.agentTeams.listTasks(rootAgent).filter(t => t.status !== 'deleted')
      const enrolledPendingReady = boardAfter.filter(t => t.status === 'pending' && t.ready && recNow.state.tasks[t.id])
      const hasManualAwaitingReview = boardAfter.some(t => t.status === 'in_progress' && recNow.state.tasks[t.id]?.mode === 'manual' && !evaluateTaskAcceptance(recNow.state, t.id, { root: rootPath }).ok)
      const machinesAwaitingLeadVerify = boardAfter.filter(t => {
        if (t.status !== 'in_progress' || recNow.state.tasks[t.id]?.mode !== 'machine') return false
        const verdict = evaluateTaskAcceptance(recNow.state, t.id, { root: rootPath })
        if (verdict.ok) return true
        const entry = recNow.state.tasks[t.id]
        const ownerRunning = (() => { try { return t.ownerId ? ctx.agents.get?.(t.ownerId)?.status === 'running' : false } catch { return false } })()
        return !ownerRunning && entry.lastSummaryEpoch === entry.workEpoch && typeof entry.lastSummary === 'string' && entry.lastSummary.length > 0
      })
      const anyDeliveryUnknown = Object.values(recNow.state.dispatches).some(d => d.status === 'delivery_unknown' || d.status === 'reconciliation_required')
      if (anyDeliveryUnknown) return { haltReason: 'delivery-reconciliation-needed', haltDetails: 'one or more dispatches are in delivery_unknown / reconciliation_required state' }
      if (hasManualAwaitingReview) return { haltReason: 'manual-acceptance-required', haltDetails: 'a manual task has worker progress awaiting Lead evidence review (team_acceptance verify + complete)' }
      if (machinesAwaitingLeadVerify.length > 0) {
        return {
          haltReason: 'lead-verification-required',
          haltDetails: 'machine task(s) ' + machinesAwaitingLeadVerify.map(t => t.id).join(', ') + ' reported results and await Lead verification: in your own turn run verify_environment({ taskId, checkIds }) for each task separately, then team_task_update(action:"complete"). Re-enable set_auto after acceptance if you want more dispatches.',
        }
      }
      if (enrolledPendingReady.length === 0 && result.plan.selected.length === 0) {
        const anyRunning = boardAfter.some(t => t.status === 'in_progress')
        if (!anyRunning) return { haltReason: 'no-runnable-enrolled-work', haltDetails: 'no ready enrolled tasks and none in progress; inspect board (unenrolled tasks require team_acceptance plan)' }
      }
      return null
    },
    notifyLead: async (rootSessionId, reason, details) => {
      const rootAgent = ctx.agents.get?.(rootSessionId)
      if (!rootAgent || typeof rootAgent.steer !== 'function') return
      rootAgent.steer({
        role: 'user',
        id: randomUUID(),
        content: [{ type: 'text', text: 'Environment First Team auto-advance PAUSED (' + reason + '): ' + (details ?? '') + '. The background scheduler is now stopped (autoAdvance disabled). Review team_orchestrate(status) and resume with team_orchestrate(action:"set_auto", enabled:true) only after resolving the blocker.' }],
        source: { kind: 'environment-first-auto-advance' },
      })
    },
    logger: ctx.logger,
  })
  return {
    autoController: auto,
    triggerAutoForRoot: (rootId) => auto.trigger(rootId),
    name: 'team_orchestrate',
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render(_args, value) { return [{ type: 'text', text: value.text }] },
    },
    description: 'Non-blocking Environment First Team orchestration on enrolled tasks only. advance launches currently ready enrolled tasks (the optional role argument applies to every selected task in this call; default builder) and returns immediately without waiting for workers to finish. status reports task/credential/dispatch state. retry interrupts the old worker, advances workEpoch, and spawns a fresh worker session. cancel revokes a dispatch lease and interrupts the worker. Only official Team tasks track lifecycle.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['advance', 'status', 'retry', 'cancel', 'set_auto'], description: 'Orchestration action. set_auto toggles optional background auto-advance (default off).' },
        enabled: { type: 'boolean', description: 'For set_auto: true enables background auto-advance (with budget/stop guards), false disables it.' },
        wallClockMs: { type: 'number', description: 'For set_auto: global wall-clock budget in ms (default 1800000, max 7200000).' },
        maxAttempts: { type: 'number', description: 'For set_auto: per-task max dispatch attempts before pausing for Lead (default 2, max 5).' },
        taskIds: { type: 'array', items: { type: 'string' }, description: 'Optional subset of task ids (for advance/retry/cancel).' },
        role: { type: 'string', enum: ['builder', 'scout', 'critic'], description: 'Member role for advance/retry (default builder).' },
        maxParallel: { type: 'number', description: 'Max simultaneously orchestrated tasks per advance (default 3, capped by host root budget).' },
        note: { type: 'string', description: 'Retry reason and context summary.' },
        modelPool: {
          type: 'array',
          description: 'Optional heterogeneous model pool persisted for this Team root. Entries: {provider, model, strengths?: [coding|reasoning|fast|review], costTier?: 1|2|3}. Pass [] to clear.',
          items: {
            type: 'object',
            properties: {
              provider: { type: 'string' }, model: { type: 'string' },
              strengths: { type: 'array', items: { type: 'string' } }, costTier: { type: 'number' },
            },
            required: ['provider', 'model'], additionalProperties: false,
          },
        },
        cooldownBaseMs: { type: 'number', description: 'Base cooldown in ms for overloaded model routes (default 30000, exponential backoff up to 8x).' },
      },
      additionalProperties: false,
    },
    async execute(rawArgs, exec) {
      // Tests can inject a private failpoint via non-schema symbol property on args object when invoked directly.
      const failpoint = rawArgs?.[Symbol.for('eft.testFailpoint')] ?? globalThis.__EFT_TEST_FAILPOINT__ ?? undefined
      const agent = exec.agent
      if (!agent || !enabled(agent)) return { text: 'team_orchestrate is available when official Team mode is enabled.' }
      const rootAgent = resolveRootAgent(ctx, agent) ?? agent
      if (agent.id !== rootAgent.id) return { text: 'team_orchestrate may only be called by the Team Lead (root session).' }
      const rootSessionId = String(rootAgent.session.id)
      let rootPath = workspaceRootSync(rootAgent)
      try { if (ctx.workingDirectory?.ensure) rootPath = await ctx.workingDirectory.ensure(rootAgent, exec.signal) } catch {}
      const rec = ledgerStore.ensure(rootSessionId, rootPath)
      if (!rec.healthy) return { text: 'Ledger unhealthy (fail-closed): ' + rec.lastError }
      roles.loadRootMembers(rootSessionId, rootPath)
      const filterIds = Array.isArray(rawArgs.taskIds) ? new Set(rawArgs.taskIds.map(String)) : undefined
      const boardTasks = ctx.agentTeams.listTasks(rootAgent)
      const wantedBoard = filterIds ? boardTasks.filter(t => filterIds.has(t.id)) : boardTasks

      try {
        if (rawArgs.action === 'advance') {
          const r = await runAdvanceCore(rootAgent, rootSessionId, rootPath, { ...rawArgs, failpoint })
          return { text: r.text }
        }

        if (rawArgs.action === 'set_auto') {
          const cfg = auto.setEnabled(rootSessionId, rawArgs.enabled === true, { wallClockMs: rawArgs.wallClockMs, maxAttempts: rawArgs.maxAttempts })
          if (cfg.enabled) setTimeout(() => auto.trigger(rootSessionId), 50)
          return { text: 'Auto-advance ' + (cfg.enabled ? 'ENABLED' : 'DISABLED') + ' for this Team root (budgetMs=' + cfg.budgetMs + ', maxAttempts=' + cfg.maxAttempts + ').' }
        }
        if (rawArgs.action === 'retry') {
          const ids = filterIds ? [...filterIds] : Object.keys(rec.state.tasks)
          const lines = ['team_orchestrate retry (fresh worker session per retry):']
          for (const taskId of ids) {
            const board = await readBoardTask(rootAgent, taskId)
            if (!board) { lines.push(taskId + ': not on official board'); continue }
            if (board.status === 'completed') {
              await ctx.agentTeams.updateTask(rootAgent, { taskId, expectedRevision: board.revision, action: 'reopen' })
            }
            const prev = ledgerStore.ensure(rootSessionId, rootPath).state.dispatches[taskId]
            ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'cancelled' })
            let oldStopped = true
            if (prev?.sessionId) {
              roles.bySessionId.delete(prev.sessionId)
              ledgerStore.commit(rootSessionId, rootPath, { type: 'member_role', sessionId: prev.sessionId, role: prev.role ?? 'builder', taskId, cancelled: true })
              try { ctx.subagents.interrupt(prev.sessionId, rootAgent) } catch {}
              try {
                const oldAgent = ctx.agents.get(prev.sessionId)
                if (oldAgent?.whenIdle) await Promise.race([oldAgent.whenIdle(), new Promise(r => setTimeout(r, 4000))])
                const st = oldAgent?.status
                oldStopped = st === undefined || st !== 'running'
              } catch { oldStopped = false }
            }
            ledgerStore.commit(rootSessionId, rootPath, { type: 'epoch', taskId, reason: 'orchestrate-retry', note: rawArgs.note ?? prev?.lastSummary ?? '' })
            if (!oldStopped) {
              ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'reconciliation_required' })
              lines.push(taskId + ': old worker did not confirm stop within timeout; marked reconciliation_required (no new worker spawned).')
              continue
            }
            const r = await dispatchTask(rootAgent, rootSessionId, rootPath, taskId, rawArgs.role ?? prev?.role ?? 'builder', { failpoint, modelPool: rawArgs.modelPool, cooldownBaseMs: rawArgs.cooldownBaseMs })
            lines.push(r.ok ? taskId + ': retried with FRESH worker session ' + r.childId.slice(0, 8) + ' (epoch ' + r.workEpoch + ', attempt ' + r.attempt + ')' : taskId + ': retry dispatch failed: ' + r.reason)
          }
          const autoSt = auto.getStatus(rootSessionId)
        lines.push('Background auto-advance: ' + (autoSt.enabled ? 'ENABLED (budget ' + autoSt.budgetMs + 'ms, maxAttempts ' + autoSt.maxAttempts + ')' : 'off' + (autoSt.pausedReason ? ' (' + autoSt.pausedReason + ')' : '')))
        return { text: lines.join('\n') }
        }

        if (rawArgs.action === 'cancel') {
          const ids = filterIds ? [...filterIds] : Object.keys(rec.state.dispatches)
          const lines = ['team_orchestrate cancel:']
          for (const taskId of ids) {
            const d = rec.state.dispatches[taskId]
            if (!d) { lines.push(taskId + ': no active orchestration dispatch'); continue }
            ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'cancelled' })
            if (d.sessionId) {
              try { ctx.subagents.interrupt(d.sessionId, rootAgent) } catch {}
              ledgerStore.commit(rootSessionId, rootPath, { type: 'member_role', sessionId: d.sessionId, role: d.role ?? 'builder', taskId, cancelled: true })
              roles.bySessionId.delete(d.sessionId)
            }
            lines.push(taskId + ': lease cancelled and worker interrupted (official task board status unchanged).')
          }
          return { text: lines.join('\n') }
        }

        const curRec = ledgerStore.ensure(rootSessionId, rootPath)
        const lines = ['team_orchestrate status (root ' + rootSessionId.slice(0, 8) + '):', 'Model pool: ' + (curRec.state.routePool?.length ? curRec.state.routePool.map(m => m.provider + '/' + m.model + '[' + m.strengths.join('/') + ']').join(', ') : 'default (single model)')]
        const ids = Object.keys(curRec.state.tasks)
        if (ids.length === 0) lines.push('No enrolled tasks. Use team_acceptance(action:"plan") first — advance never dispatches unenrolled tasks.')
        for (const id of ids) {
          const b = ctx.agentTeams.listTasks(rootAgent).find(t => t.id === id)
          const d = curRec.state.dispatches[id]
          lines.push('')
          lines.push('Task ' + id + ' [' + (b?.status ?? 'not-on-board') + '] role=' + (d?.role ?? 'n/a') + ' dispatch=' + (d ? d.status + ' (attempt ' + d.attempt + ')' : 'none'))
          lines.push(formatTaskVerification(curRec.state.tasks[id], evaluateTaskAcceptance(curRec.state, id, { root: rootPath })))
        }
        return { text: lines.join('\n') }
      } catch (error) {
        return { text: 'team_orchestrate ' + rawArgs.action + ' halted: ' + (error instanceof Error ? error.message : String(error)) + '\nNote: official board and persisted ledger retain state committed before the failure; re-run status or advance to reconcile.' }
      }
    },
  }
}
