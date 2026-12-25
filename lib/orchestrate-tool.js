import { randomUUID } from 'node:crypto'
import { applyPlan, reconcileWithBoard } from './ledger.js'
import { evaluateTaskAcceptance, formatTaskVerification } from './acceptance.js'
import { presetForRole, isReadOnlyRole } from './roles.js'
import {
  activeLeasesForSession, evaluateSessionIdle, formatDispatchHeader, makeDispatchKey,
  memberSessionContainsBriefTag, memberSessionContainsDispatchKey, readMemberEventsSafe, withBriefContract,
} from './dispatch.js'
import { STANDBY_PROMPT, buildAssignmentMessage, buildHandoffText, buildUpstreamHandoffText, checkTaskDispatchable, planAdvance, planCandidateInvites, scopesOverlap } from './orchestrator.js'
import { effectiveScopes, isExternalOwnerChange, taskTargetChanged } from './ledger.js'
import { normalizeModelPool, pickRoute } from './routing.js'
import { createAutoAdvanceController } from './auto-advance.js'
import { approvalPolicyFor } from './approval.js'
import { resolveRootAgent } from './root-identity.js'
import {
  INVITE_WINDOW_MS, MAX_INVITES_PER_TASK, POOL_CONFIG_KEYS, POOL_SOFT_LIMIT, TERMINAL_DISPATCH_STATUSES,
  UNRECONCILED_RESERVATION_STATUSES, activeInvitesForTask, activePoolMemberCount, canSpawnMore, ensurePool,
  idleMembersForRole, memberIsBusy, isReusableRole, mergeDomainTags, nextMemberId, normalizePoolConfig, poolMemberIdForSession,
  rotationDecisionForMember, selectPoolMember,
} from './member-pool.js'
import { collectPoolMetrics, formatPoolMetrics } from './pool-metrics.js'

export const MAX_ATTEMPTS_DEFAULT = 2
export const MAX_ATTEMPTS_CAP = 5
const DELIVERY_TIMEOUT = Symbol('eft-delivery-timeout')
const REUSE_DELIVERY_TIMEOUT_MS = 30_000
// M3b: autoScale is checked on the existing autoController cycle (no new timer/scheduler).
const AUTO_SCALE_ROLES = ['builder', 'scout']
const AUTO_SCALE_CHECK_MS = 5_000
const AUTO_SCALE_COOLDOWN_MS = 30_000
const ACCEPTANCE_BACKLOG_LIMIT_MS = 5 * 60_000

function taskSig(t) {
  return t ? JSON.stringify([t.status, t.ownerId, [...(t.writeScopes ?? [])].sort(), t.subject, t.description]) : undefined
}

function formatPoolConfig(config) {
  const normalized = normalizePoolConfig(config)
  return POOL_CONFIG_KEYS.map(key => key + '=' + normalized[key]).join(' ')
}

export function createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled, now, contextRatioFor, autoDebounceMs }) {
  const clock = typeof now === 'function' ? now : () => Date.now()
  // Track in-flight delivery promises per rootSessionId so restart recovery never races an active send.
  const inFlight = new Map()
  const controllers = new Map()
  // Root-level critical section for claim acceptance: one commitAssignment transaction at a time.
  const claimLocks = new Map()
  // M3b ephemeral auto-scale guards (check throttle, cooldown, deduped reminders), per Team root.
  const autoScaleRuntime = new Map()
  const recoveryBootAt = Date.now()

  async function withRootClaimLock(rootSessionId, fn) {
    const key = String(rootSessionId)
    const prev = claimLocks.get(key) ?? Promise.resolve()
    let release
    const gate = new Promise(resolve => { release = resolve })
    const tail = prev.then(() => gate)
    claimLocks.set(key, tail)
    await prev.catch(() => {})
    try { return await fn() } finally {
      release()
      if (claimLocks.get(key) === tail) claimLocks.delete(key)
    }
  }

  /**
   * Only an unmistakable revision/status CAS conflict may roll back a claim reservation.
   * Anything ambiguous (transport error, timeout, fresh error shape) is "unknown" and must reconcile.
   */
  function isExplicitReassignConflict(error) {
    if (error === null || error === undefined) return false
    const code = String(error.code ?? error.errorCode ?? error.cause?.code ?? '').toLowerCase()
    if (['revision_conflict', 'revision_mismatch', 'stale_revision', 'expected_revision_mismatch', 'cas_conflict', 'status_conflict', 'task_revision_conflict', 'task_status_conflict'].includes(code)) return true
    const name = String(error.name ?? '').toLowerCase()
    if (/(revision|status|task).*(conflict|mismatch|stale)/.test(name)) return true
    const message = String(error.message ?? error).toLowerCase()
    if ((/\brevision\b|\bexpectedrevision\b|\bversion\b/.test(message))
      && /\b(conflict|mismatch|stale|different|changed|does not match|out of date|expected \d+.*\b(got|actual|current|have)\b)/.test(message)) return true
    if (/\bstatus\b.*\b(conflict|not pending|cannot reassign|invalid transition|illegal|expected pending)\b/.test(message)) return true
    if (/conflict.*(revision|status)/.test(message)) return true
    return false
  }

  function workspaceRootSync(rootAgent) {
    const current = ctx.workingDirectory?.get?.(rootAgent?.session)
    if (typeof current === 'string' && current !== '') return current
    return rootAgent?.session?.header?.cwd ?? (ctx.workingDirectory?.defaultDirectory ?? process.cwd())
  }

  async function resolveModelOptionsAsync(rootAgent, overrides) {
    if (overrides?.provider && overrides?.model) return { provider: overrides.provider, model: overrides.model }
    try {
      // Honor the host's Default Subagent model when no pool or explicit route was chosen.
      const route = ctx.get?.('subagentModelSelection')?.defaultRoute?.()
      if (route?.provider && route?.model) return { provider: route.provider, model: route.model }
    } catch {}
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

  /**
   * M3b context-ratio reader. Prefers an injected reader (tests), else asks the host tokenMeter
   * for the member's last execution session. Returns undefined when the host exposes no ratio:
   * rotation then relies on completed-task history only and never guesses a percentage.
   */
  function readContextRatioForMember(member) {
    if (typeof contextRatioFor === 'function') {
      try {
        const injected = contextRatioFor(member)
        return typeof injected === 'number' && Number.isFinite(injected) ? injected : undefined
      } catch { return undefined }
    }
    try {
      const sessionId = member?.lastSessionId
      if (typeof sessionId !== 'string' || sessionId === '') return undefined
      const agent = ctx.agents?.get?.(sessionId)
      const session = agent?.session
      if (session === undefined || session === null) return undefined
      const meter = ctx.get?.('tokenMeter')
      if (meter === undefined || meter === null || typeof meter.contextPressure !== 'function') return undefined
      const pressure = meter.contextPressure(session)
      if (Number.isFinite(pressure?.pressureTokens) && Number.isFinite(pressure?.contextWindow) && pressure.contextWindow > 0) {
        return pressure.pressureTokens / pressure.contextWindow
      }
    } catch {
      // Host has no readable context ratio: fall back to task-count-only rotation.
    }
    return undefined
  }

  /**
   * M3b context rotation (only when autoScale === true): retire idle logical members whose last
   * session is above 70% context or whose history exceeds 8 completed tasks. Never rotates a member
   * holding a non-terminal dispatch lease. Retired slots keep name/role/domain tags as history; the
   * next dispatch for that role creates a fresh slot + fresh session instead of reusing the old one.
   */
  function rotateIdlePoolMembers(rootSessionId, rootPath, boardTasks, nowMs) {
    const rec = ledgerStore.ensure(rootSessionId, rootPath)
    const pool = ensurePool(rec.state)
    const boardById = new Map((boardTasks ?? []).filter(t => t && t.id !== undefined).map(t => [t.id, t]))
    const retired = []
    for (const member of Object.values(pool.members)) {
      const decision = rotationDecisionForMember(rec.state, member, { boardById, contextRatio: readContextRatioForMember(member) })
      if (!decision.retire) continue
      const res = ledgerStore.commit(rootSessionId, rootPath, {
        type: 'pool_member', memberId: member.id, role: member.role, retired: true,
        retiredReason: decision.reasons.join('; ').slice(0, 300), retiredAt: nowMs,
      })
      if (res.ok) retired.push({ memberId: member.id, reasons: decision.reasons })
    }
    return retired
  }

  function autoScaleRuntimeFor(rootSessionId) {
    let runtime = autoScaleRuntime.get(rootSessionId)
    if (runtime === undefined) {
      runtime = { lastCheckAt: undefined, lastScaleAt: undefined, reminders: new Set() }
      autoScaleRuntime.set(rootSessionId, runtime)
    }
    return runtime
  }

  /** Reminder dedupe: one notice per distinct unresolved blocker; cleared blockers may notify again later. */
  function emitAutoScaleReminders(rootAgent, rootSessionId, blockers) {
    const runtime = autoScaleRuntimeFor(rootSessionId)
    const present = new Set(blockers.keys())
    for (const key of [...runtime.reminders]) if (!present.has(key)) runtime.reminders.delete(key)
    const fresh = [...blockers.entries()].filter(([key]) => !runtime.reminders.has(key))
    if (fresh.length === 0) return
    for (const [key] of fresh) runtime.reminders.add(key)
    if (typeof rootAgent?.steer !== 'function') return
    try {
      rootAgent.steer({
        role: 'user',
        id: randomUUID(),
        content: [{
          type: 'text',
          text: 'Environment First Team auto-scale notice (autoScale is ON; the scheduler is not paused): auto-scale did not add a member because '
            + fresh.map(([, text]) => text).join('; ')
            + '. No task, lease or member was changed by this notice. Resolve the blocker, or dispatch explicitly as Lead with team_orchestrate(action:"advance") (a Lead-driven advance is outside the auto-scale budget). This reason is sent once and stays deduplicated until it clears.',
        }],
        source: { kind: 'environment-first-auto-scale' },
      })
    } catch {
      ctx.logger?.warn?.('auto-scale reminder could not be delivered')
    }
  }

  function autoScaleCandidates(boardTasks, state, rootPath, role) {
    const candidates = []
    for (const task of boardTasks ?? []) {
      if (!task || task.status !== 'pending' || task.ready !== true) continue
      const gate = checkTaskDispatchable({ boardTasks, ledgerState: state, taskId: task.id, root: rootPath })
      if (gate.dispatchable !== true) continue
      if ((gate.role ?? 'builder') !== role) continue
      candidates.push({ taskId: task.id, writeScopes: gate.writeScopes ?? [] })
    }
    return candidates
  }

  function scopeSetsDisjoint(left, right) {
    if (!Array.isArray(left) || left.length === 0 || !Array.isArray(right) || right.length === 0) return false
    return left.every(a => right.every(b => !scopesOverlap(a, b)))
  }

  function hasDisjointCandidatePair(candidates) {
    return candidates.some((c, i) => candidates.some((other, j) => i !== j && scopeSetsDisjoint(c.writeScopes, other.writeScopes)))
  }

  function pickAutoScaleTask(candidates) {
    for (const candidate of candidates) {
      if (candidates.some(other => other !== candidate && scopeSetsDisjoint(candidate.writeScopes, other.writeScopes))) return candidate
    }
    return candidates[0]
  }

  /**
   * M3b auto-scale check, called from the existing autoController cycle after the advance pass and
   * after every existing pause/verification halt check. Adds at most ONE logical member per check
   * (30s cooldown): needs two disjoint ready tasks of one reusable role, zero idle members of that
   * role, canSpawnMore capacity (one host slot kept free), no >5min acceptance backlog and an
   * approval policy that is not "never". Blockers produce deduped Lead reminders only.
   */
  async function runAutoScaleCycle(rootAgent, rootSessionId, rootPath, boardTasks) {
    const rec = ledgerStore.ensure(rootSessionId, rootPath)
    const config = normalizePoolConfig(ensurePool(rec.state).config)
    if (config.autoScale !== true) return { scaled: false }
    const nowMs = clock()
    const runtime = autoScaleRuntimeFor(rootSessionId)
    if (runtime.lastCheckAt !== undefined && nowMs - runtime.lastCheckAt < AUTO_SCALE_CHECK_MS) return { scaled: false, throttled: 'check-interval' }
    if (runtime.lastScaleAt !== undefined && nowMs - runtime.lastScaleAt < AUTO_SCALE_COOLDOWN_MS) {
      runtime.lastCheckAt = nowMs
      return { scaled: false, throttled: 'cooldown' }
    }
    runtime.lastCheckAt = nowMs
    const state = rec.state
    const boardById = new Map((boardTasks ?? []).filter(t => t && t.id !== undefined).map(t => [t.id, t]))
    const slotBudget = rootSlotBudget(rootAgent)
    const approval = approvalPolicyFor(ctx, rootAgent)
    const metrics = collectPoolMetrics(state, { boardTasks, now: nowMs })
    const overdueBacklog = metrics.acceptanceBacklog.tasks.filter(t => t.durationMs === null || t.durationMs > ACCEPTANCE_BACKLOG_LIMIT_MS)
    const blockers = new Map()
    const eligible = []
    for (const role of AUTO_SCALE_ROLES) {
      const candidates = autoScaleCandidates(boardTasks, state, rootPath, role)
      if (candidates.length === 0) continue
      // An idle member of this role means normal advance still has a reusable member: no need to grow.
      if (idleMembersForRole(state, role, { boardById }).length > 0) continue
      const roleBlockers = []
      if (approval === 'never') {
        roleBlockers.push(['approval-never', 'the host approval policy is "never" (machine verification would be BLOCKED, so no new member is created)'])
      }
      if (overdueBacklog.length > 0) {
        roleBlockers.push(['acceptance-backlog', overdueBacklog.length + ' task(s) reported results over 5 minutes ago and still await Lead acceptance (' + overdueBacklog.slice(0, 3).map(t => t.taskId).join(', ') + ')'])
      }
      if (candidates.length < 2) {
        roleBlockers.push(['ready-tasks:' + role, 'only ' + candidates.length + ' ready dispatchable ' + role + ' task(s) remain (auto-scale needs at least 2)'])
      } else if (!hasDisjointCandidatePair(candidates)) {
        roleBlockers.push(['write-scope:' + role, 'no two remaining ready ' + role + ' tasks have disjoint writeScopes'])
      }
      // Reserve one host slot for the Lead/manual path: auto-scale needs more than one free slot.
      const capacity = canSpawnMore({ state, slotBudget: slotBudget - 1, softLimit: POOL_SOFT_LIMIT })
      if (capacity.ok !== true) {
        roleBlockers.push(['capacity:' + role, 'the capacity gate refused a new member (' + (capacity.reason ?? 'unknown') + ')'])
      }
      if (roleBlockers.length > 0) {
        for (const [key, text] of roleBlockers) blockers.set(key, text)
        continue
      }
      eligible.push({ role, candidates })
    }
    emitAutoScaleReminders(rootAgent, rootSessionId, blockers)
    let scaled
    if (eligible.length > 0) {
      const choice = eligible[0]
      const picked = pickAutoScaleTask(choice.candidates)
      const res = await dispatchTask(rootAgent, rootSessionId, rootPath, picked.taskId, choice.role, { allowNewMember: true })
      if (res.ok === true) {
        runtime.lastScaleAt = clock()
        const dispatch = ledgerStore.ensure(rootSessionId, rootPath).state.dispatches?.[picked.taskId]
        scaled = { role: choice.role, taskId: picked.taskId, memberId: dispatch?.memberId, childId: res.childId }
      } else {
        blockers.set('dispatch-failed:' + choice.role, 'the auto-scale dispatch of ' + picked.taskId + ' failed: ' + (res.reason ?? 'unknown'))
        emitAutoScaleReminders(rootAgent, rootSessionId, blockers)
      }
    }
    return { scaled, blockers: [...blockers.keys()] }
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
    try { return await p } finally { bag.delete(p) }
  }

  /**
   * Deliver a new brief into an existing (reused) member session without ever double-sending:
   * if acceptance times out or throws, read the session log first and only report "not delivered"
   * when neither the dispatchKey nor the brief-id marker is present.
   */
  async function deliverToExistingMember(rootInfo, sessionId, text, { dispatchKey, briefId, timeoutMs } = {}) {
    const controller = new AbortController()
    const sendPromise = ctx.subagents.sendMessage(rootInfo.agent, sessionId, [{ type: 'text', text }], { signal: controller.signal })
    if (!inFlight.has(rootInfo.id)) inFlight.set(rootInfo.id, new Set())
    const bag = inFlight.get(rootInfo.id)
    bag.add(sendPromise)
    const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : REUSE_DELIVERY_TIMEOUT_MS
    let timer
    let acceptedId
    let failure
    try {
      acceptedId = await Promise.race([
        sendPromise,
        new Promise(resolve => { timer = setTimeout(() => resolve(DELIVERY_TIMEOUT), limit) }),
      ])
      if (acceptedId === DELIVERY_TIMEOUT) {
        acceptedId = undefined
        failure = 'acceptance timed out after ' + limit + 'ms'
        controller.abort()
      }
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error)
      controller.abort()
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      bag.delete(sendPromise)
      sendPromise.catch(() => {})
    }
    if (failure === undefined) return { delivered: true, messageId: typeof acceptedId === 'string' && acceptedId !== '' ? acceptedId : undefined, via: 'accepted' }

    // Never resend blindly: prove whether the brief reached the peer's committed session log.
    let events
    try {
      const live = ctx.agents?.get?.(sessionId)
      if (live?.session?.readEvents) events = await live.session.readEvents(0)
    } catch { events = undefined }
    if (Array.isArray(events)) {
      const hasBrief = typeof briefId === 'string' && briefId !== '' && memberSessionContainsBriefTag(events, briefId)
      const hasKey = typeof dispatchKey === 'string' && memberSessionContainsDispatchKey(events, dispatchKey)
      if (hasBrief || hasKey) {
        let messageId
        for (const ev of events) {
          if (ev?.type !== 'user/message' || typeof ev.data?.id !== 'string') continue
          if ((briefId && memberSessionContainsBriefTag([ev], briefId)) || (dispatchKey && memberSessionContainsDispatchKey([ev], dispatchKey))) {
            messageId = ev.data.id
            break
          }
        }
        return { delivered: true, messageId, via: 'session-events' }
      }
      return { delivered: false, reason: failure + '; brief absent from the session log', eventsReadable: true }
    }
    return { delivered: false, reason: failure + '; session events unreadable', eventsReadable: false }
  }

  /**
   * M1b reuse preconditions: idle member (checked by selection), live session, agent idle, no open
   * turn / unanswered tool call, and no non-terminal lease on that session. Any failure returns
   * undefined and the caller falls back to a fresh execution session for the same logical member.
   */
  async function planSessionReuse(state, member, { boardById } = {}) {
    if (state?.pool?.config?.reuseSession !== true) return undefined
    const sessionId = member?.lastSessionId
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    if (state.members?.[sessionId]?.cancelled === true) return undefined
    let agent
    try { agent = ctx.agents?.get?.(sessionId) } catch { agent = undefined }
    if (!agent || agent.status !== 'idle') return undefined
    let events
    try { events = await agent.session.readEvents(0) } catch { return undefined }
    if (!Array.isArray(events)) return undefined
    const idle = evaluateSessionIdle(events, { status: agent.status })
    if (!idle.ok) return undefined
    if (activeLeasesForSession(state, sessionId, { boardById }).length > 0) return undefined
    // session.seq is the NEXT event seq (log length); the last committed seq is seq - 1, so the new
    // turn/start seq is strictly greater than authorizedAfterSeq.
    const nextSeqMinusOne = Number.isSafeInteger(agent.session?.seq) ? agent.session.seq - 1 : -1
    return { sessionId, authorizedAfterSeq: Math.max(idle.lastSeq, nextSeqMinusOne), agent }
  }

  /** Independent execution session for a successful claim (never the invitation/claim session). */
  async function spawnClaimExecutionSession({ rootAgent, rootSessionId, rootPath, taskId, role, memberId, taskTags = [] }) {
    const routeChoice = routeForTask(rootSessionId, rootPath, role, {})
    const modelOpts = routeChoice
      ? { provider: routeChoice.provider, model: routeChoice.model }
      : await resolveModelOptionsAsync(rootAgent)
    if (!modelOpts) return { ok: false, reason: 'could not resolve provider/model for the claim execution session (select a model on the Lead session first or configure modelPool)' }
    const child = randomUUID()
    const stateNow = ledgerStore.ensure(rootSessionId, rootPath).state
    const memberPrev = memberId !== undefined ? ensurePool(stateNow).members[memberId] : undefined
    const roleEvents = [
      { type: 'member_role', sessionId: child, role, taskId, rolePreset: presetForRole(role), ...(memberId !== undefined ? { memberId } : {}) },
    ]
    if (memberId !== undefined) {
      roleEvents.push({
        type: 'pool_member', memberId, role,
        domainTags: mergeDomainTags(memberPrev?.domainTags, taskTags),
        lastTaskId: taskId,
        lastSessionId: child,
        taskCount: (memberPrev?.taskCount ?? 0) + (memberPrev?.lastTaskId === taskId ? 0 : 1),
      })
    }
    const roleRes = ledgerStore.commitBatch(rootSessionId, rootPath, roleEvents)
    if (!roleRes.ok) return { ok: false, reason: 'could not persist execution member role: ' + roleRes.reason }
    roles.bySessionId.set(child, role)
    const controller = new AbortController()
    controllers.set(child, controller)
    let act
    try {
      act = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: role + '-' + taskId.slice(0, 16),
        parent: rootAgent,
        childId: child,
        prompt: [{ type: 'text', text: STANDBY_PROMPT }],
        agentPreset: presetForRole(role),
        agentOptions: modelOpts,
        delivery: 'caller',
        maxDepth: 2,
        signal: controller.signal,
      })
    } catch (error) {
      controllers.delete(child)
      return { ok: false, reason: 'startActivation failed: ' + (error instanceof Error ? error.message : String(error)) }
    }
    if (act?.result && typeof act.result.catch === 'function') act.result.catch(() => {}).finally(() => { controllers.delete(child) })
    return { ok: true, childId: child, routeChoice, modelOpts }
  }

  async function handleClaim(rootAgent, rootSessionId, rootPath, agent, rawArgs) {
    const callerSessionId = String(agent?.session?.id ?? '')
    if (callerSessionId === '') return { text: 'Claim rejected: the calling member session id is unavailable.' }
    if (rawArgs.sessionId !== undefined && String(rawArgs.sessionId) !== callerSessionId) {
      return { text: 'Claim rejected: sessionId is bound to the calling member session (exec.agent.session.id); claiming for another session is not allowed.' }
    }
    const taskId = typeof rawArgs.taskId === 'string' ? rawArgs.taskId.trim() : ''
    if (taskId === '') return { text: 'Claim rejected: taskId is required.' }
    const expectedRevision = rawArgs.expectedRevision
    if (!Number.isSafeInteger(expectedRevision)) return { text: 'Claim rejected: expectedRevision (the official board revision you saw) is required as an integer.' }
    const rec = ledgerStore.ensure(rootSessionId, rootPath)
    if (!rec.healthy) return { text: 'Claim rejected: ledger unhealthy (fail-closed): ' + rec.lastError }
    if (rec.state.pool?.config?.pullClaim !== true) {
      return { text: 'Claim rejected: pullClaim is disabled (set_pool_config pullClaim:true enables controlled member claiming). Normal Lead advance dispatch is still available.' }
    }

    if (rawArgs.decline === true) {
      const boardTasks = ctx.agentTeams.listTasks(rootAgent)
      const boardTask = boardTasks.find(t => t && t.id === taskId)
      if (boardTask === undefined) return { text: 'Decline not recorded: task ' + taskId + ' is not on the official board.' }
      const state = ledgerStore.ensure(rootSessionId, rootPath).state
      const memberRecord = state.members?.[callerSessionId]
      if (!memberRecord || typeof memberRecord.role !== 'string' || memberRecord.cancelled === true) {
        return { text: 'Decline rejected: this session is not a registered active member session.' }
      }
      const memberId = memberRecord.memberId ?? poolMemberIdForSession(state, callerSessionId)
      const res = ledgerStore.commit(rootSessionId, rootPath, {
        type: 'pool_decline', taskId, sessionId: callerSessionId, memberId, role: memberRecord.role,
        note: typeof rawArgs.note === 'string' ? rawArgs.note : '', expectedRevision, boardRevision: boardTask.revision,
      })
      if (!res.ok) return { text: 'Decline NOT recorded (fail-closed; ledger unchanged): ' + res.reason }
      return {
        text: 'Decline recorded for task ' + taskId + ' by member ' + String(memberId ?? callerSessionId) + ': the mismatch note is saved for Lead reference only. Official task status, revision and dispatch leases were not changed; no penalty applies.',
      }
    }

    return withRootClaimLock(rootSessionId, async () => {
      const freshRec = ledgerStore.ensure(rootSessionId, rootPath)
      if (!freshRec.healthy) return { text: 'Claim rejected: ledger unhealthy (fail-closed): ' + freshRec.lastError }
      const state = freshRec.state
      ensurePool(state)
      const boardTasks = ctx.agentTeams.listTasks(rootAgent)
      const boardTask = boardTasks.find(t => t && t.id === taskId)
      if (boardTask === undefined) return { text: 'Claim rejected: task ' + taskId + ' is not on the official board.' }
      const entry = state.tasks?.[taskId]
      if (entry === undefined) {
        return { text: 'Claim rejected for task ' + taskId + ': not enrolled: run team_acceptance(action:"plan", taskId) first.' }
      }
      const memberRecord = state.members?.[callerSessionId]
      if (!memberRecord || typeof memberRecord.role !== 'string' || memberRecord.cancelled === true) {
        return { text: 'Claim rejected: this session is not a registered active member session with a role; ask the Lead to dispatch or invite you first.' }
      }
      const callerRole = memberRecord.role
      const taskRole = entry.role ?? 'builder'
      if (taskRole === 'critic') {
        return { text: 'Claim rejected for task ' + taskId + ': critic tasks stay ephemeral Lead-requested review sessions and cannot be claimed by members.' }
      }
      if (callerRole !== taskRole) {
        return { text: 'Claim rejected for task ' + taskId + ': your member role (' + callerRole + ') does not match the registered task role (' + taskRole + ').' }
      }

      // Official state re-read under the root lock: a stale revision or already-owned task is a conflict.
      if (boardTask.ownerId !== undefined) {
        return { text: 'Claim conflict for task ' + taskId + ': the official task already has an owner (' + String(boardTask.ownerId) + '); nothing was changed. Re-read the board before retrying.' }
      }
      if (boardTask.status !== 'pending') {
        return { text: 'Claim conflict for task ' + taskId + ': the official task status is ' + String(boardTask.status) + ', not pending; nothing was changed.' }
      }
      if (boardTask.revision !== expectedRevision) {
        return { text: 'Claim conflict for task ' + taskId + ': expectedRevision ' + expectedRevision + ' does not match the current official board revision ' + String(boardTask.revision) + '; nothing was changed.' }
      }
      const gate = checkTaskDispatchable({ boardTasks, ledgerState: state, taskId, root: rootPath })
      if (!gate.dispatchable) return { text: 'Claim rejected for task ' + taskId + ': ' + gate.reason + '.' }

      const existingMemberId = memberRecord.memberId ?? poolMemberIdForSession(state, callerSessionId)
      const memberId = existingMemberId ?? nextMemberId(state, taskRole)
      const boardById = new Map(boardTasks.map(t => [t.id, t]))
      const callerLeases = activeLeasesForSession(state, callerSessionId, { boardById })
      if (callerLeases.length > 0 || memberIsBusy(state, memberId, boardById)) {
        const busyTask = callerLeases[0]?.taskId ?? 'another task'
        return { text: 'Claim rejected for task ' + taskId + ': member ' + memberId + ' already holds an active dispatch lease (' + busyTask + '); finish or release it before claiming another task.' }
      }

      const workEpoch = entry.workEpoch
      const briefId = randomUUID()
      const prevBoard = { ownerId: boardTask.ownerId, status: boardTask.status, revision: boardTask.revision }
      const prevMemberRecord = structuredClone(memberRecord)
      const reserveRes = ledgerStore.commit(rootSessionId, rootPath, {
        type: 'pool_reservation', taskId, sessionId: callerSessionId, memberId, role: callerRole,
        expectedRevision, prevMemberRecord, prevBoard, status: 'reserving', briefId,
        workEpoch, writeScopes: gate.writeScopes, createdAt: Date.now(),
      })
      if (!reserveRes.ok) {
        return { text: 'Claim rejected for task ' + taskId + ': could not persist the claim reservation (' + reserveRes.reason + '); no official board change was made.' }
      }

      // Commit member_role first so isExternalOwnerChange sees our own owner assignment (no epoch bump).
      const roleRes = ledgerStore.commit(rootSessionId, rootPath, {
        type: 'member_role', sessionId: callerSessionId, role: callerRole, taskId, rolePreset: presetForRole(callerRole),
        memberId, claimOnly: true,
      })
      if (!roleRes.ok) {
        const rollback = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'pool_reservation', taskId, status: 'rolled_back', rollbackReason: 'member_role persistence failed before official reassign', rolledBackAt: Date.now(),
        })
        return { text: 'Claim aborted for task ' + taskId + ': could not persist the member role (' + roleRes.reason + '); no official reassign was attempted.' + (rollback.ok ? ' Reservation rolled_back.' : ' Reservation rollback also failed: ' + rollback.reason) }
      }

      let casResult
      try {
        casResult = await ctx.agentTeams.updateTask(rootAgent, { taskId, expectedRevision, action: 'reassign', owner: callerSessionId })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (isExplicitReassignConflict(error)) {
          const rollback = ledgerStore.commitBatch(rootSessionId, rootPath, [
            { type: 'pool_reservation', taskId, status: 'rolled_back', rollbackReason: 'official reassign CAS conflict: ' + message.slice(0, 300), rolledBackAt: Date.now() },
            { type: 'member_role', sessionId: callerSessionId, role: callerRole, restoreRecord: prevMemberRecord },
          ])
          if (!rollback.ok) {
            return { text: 'Claim conflict for task ' + taskId + ': official reassign was rejected as a revision/status conflict (' + message + '), but the rollback could not be persisted (' + rollback.reason + '); the reservation stays reserving and writes are frozen until the Lead reconciles.' }
          }
          return { text: 'Claim conflict for task ' + taskId + ': official reassign was rejected as a revision/status conflict (' + message + '); member role restored to the pre-claim snapshot and reservation rolled_back. Nothing is leased; re-read the board revision and retry.' }
        }
        const mark = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'pool_reservation', taskId, status: 'reconciling', reconcilingReason: 'official reassign result unknown: ' + message.slice(0, 300), reconcilingAt: Date.now(),
        })
        return { text: 'Claim result unknown for task ' + taskId + ': official reassign failed or timed out (' + message + '); reservation marked reconciling and writes are frozen; no formal execution lease was written. The Lead must reconcile before any retry.' + (mark.ok ? '' : ' (reconciling marker could not be persisted: ' + mark.reason + ')') }
      }

      let afterBoard
      try { afterBoard = await readBoardTask(rootAgent, taskId) } catch { afterBoard = undefined }
      if (afterBoard === undefined) {
        const mark = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'pool_reservation', taskId, status: 'reconciling', reconcilingReason: 'official reassign succeeded but the board re-read failed; result not confirmed', reconcilingAt: Date.now(), casResultRevision: casResult?.revision,
        })
        return { text: 'Claim result unknown for task ' + taskId + ': the official reassign returned, but the board re-read failed; reservation marked reconciling, no formal execution lease was written and writes stay frozen. The Lead must reconcile.' + (mark.ok ? '' : ' (marker persist failed: ' + mark.reason + ')') }
      }
      if (afterBoard.ownerId !== callerSessionId || afterBoard.status !== 'in_progress') {
        const mark = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'pool_reservation', taskId, status: 'frozen', frozenReason: 'official board changed after claim reassign (owner/status no longer match)', casRevision: afterBoard.revision, frozenAt: Date.now(),
        })
        return { text: 'Claim conflict for task ' + taskId + ': after the official reassign the board does not show this member as owner in_progress (owner ' + String(afterBoard.ownerId) + ', status ' + String(afterBoard.status) + '); reservation frozen, no formal lease or brief. The Lead must reconcile.' + (mark.ok ? '' : ' (marker persist failed: ' + mark.reason + ')') }
      }

      // Verify the plan/epoch is still the one the claim was admitted under. A bumped epoch invalidates the plan.
      const stateAfter = ledgerStore.ensure(rootSessionId, rootPath).state
      const entryAfter = stateAfter.tasks?.[taskId]
      const epochNow = entryAfter?.workEpoch
      const planEpochInvalid = entryAfter === undefined || !Number.isSafeInteger(epochNow) || epochNow !== workEpoch
      const planTargetInvalid = entryAfter !== undefined && taskTargetChanged(entryAfter, afterBoard)
      if (planEpochInvalid || planTargetInvalid) {
        const mark = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'pool_reservation', taskId, status: 'awaiting-replan', planEpochBefore: workEpoch, planEpochAfter: epochNow, targetChanged: planTargetInvalid, casRevision: afterBoard.revision, awaitingReplanAt: Date.now(),
        })
        const changeText = planEpochInvalid
          ? 'the plan/workEpoch changed during the claim (epoch ' + workEpoch + ' -> ' + String(epochNow) + ')'
          : 'the official task target changed during the claim (the plan target snapshots no longer match)'
        return { text: 'Claim reassign recorded for task ' + taskId + ' but awaiting-replan: ' + changeText + '; no formal execution lease was written and writes stay frozen. The Lead must re-plan or reconcile.' + (mark.ok ? '' : ' (marker persist failed: ' + mark.reason + ')') }
      }

      const spawn = await spawnClaimExecutionSession({
        rootAgent, rootSessionId, rootPath, taskId, role: taskRole, memberId, taskTags: entryAfter.domainTags ?? [],
      })
      if (!spawn.ok) {
        const mark = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'pool_reservation', taskId, status: 'reconciling', reconcilingReason: 'execution session start failed: ' + spawn.reason, reconcilingAt: Date.now(),
        })
        return { text: 'Claim reassign recorded for task ' + taskId + ' but the independent execution session could not start (' + spawn.reason + '); reservation marked reconciling, no formal execution lease was written and the claim session cannot write. The Lead must reconcile.' + (mark.ok ? '' : ' (marker persist failed: ' + mark.reason + ')') }
      }
      const childId = spawn.childId
      const prevDispatch = stateAfter.dispatches?.[taskId]
      const attempt = (prevDispatch?.attempt ?? 0) + 1
      const dk = makeDispatchKey(taskId, epochNow, attempt)
      const writeScopes = effectiveScopes(afterBoard, entryAfter)
      const leaseRes = ledgerStore.commitBatch(rootSessionId, rootPath, [
        {
          type: 'dispatch_lease', taskId, attempt, workEpoch: epochNow, sessionId: childId, dispatchKey: dk,
          status: 'intent', role: taskRole, memberId, briefId, sessionReused: false,
          authorizedAfterSeq: null, authorizedBriefMessageId: null,
          modelKey: spawn.modelOpts?.provider && spawn.modelOpts?.model ? spawn.modelOpts.provider + '/' + spawn.modelOpts.model : undefined,
          modelSource: spawn.routeChoice?.fromPool ? 'pool' : 'claim', cooldownBaseMs: 30_000,
          writeScopes, startedAt: Date.now(), leaseExpiresAt: Date.now() + 30 * 60_000,
          claimedBy: callerSessionId, claimReservation: true,
        },
        {
          type: 'pool_reservation', taskId, status: 'committed', dispatchKey: dk, executionSessionId: childId,
          casRevision: afterBoard.revision, workEpoch: epochNow, committedAt: Date.now(),
        },
      ])
      if (!leaseRes.ok) {
        ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'reconciliation_required', sessionId: childId, writeScopes, reason: 'claim lease persistence failed' })
        const mark = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'pool_reservation', taskId, status: 'reconciling', reconcilingReason: 'formal dispatch lease could not be persisted: ' + leaseRes.reason, executionSessionId: childId, reconcilingAt: Date.now(),
        })
        return { text: 'Claim reassign recorded for task ' + taskId + ' but the formal dispatch lease could not be persisted (' + leaseRes.reason + '); reservation reconciling, no brief delivered and writes stay frozen. The Lead must reconcile.' + (mark.ok ? '' : ' (marker persist failed: ' + mark.reason + ')') }
      }

      const handoff = buildUpstreamHandoffText(taskId, ctx.agentTeams.listTasks(rootAgent), ledgerStore.ensure(rootSessionId, rootPath).state, entryAfter)
      let message = buildAssignmentMessage({ dk, taskId, subject: afterBoard.subject ?? boardTask.subject, entry: entryAfter, handoffText: handoff, root: rootPath, role: taskRole })
      message = withBriefContract(message, { briefId, dk, taskId, epoch: epochNow })
      const controller = controllers.get(childId) ?? new AbortController()
      try {
        await deliverPrompt({ id: rootSessionId, agent: rootAgent }, childId, message, controller)
      } catch (error) {
        const failureText = error instanceof Error ? error.message : String(error)
        ledgerStore.commitBatch(rootSessionId, rootPath, [
          { type: 'dispatch_lease', taskId, status: 'reconciliation_required', reason: 'claim brief delivery failed: ' + failureText.slice(0, 300) },
          { type: 'pool_reservation', taskId, status: 'reconciling', reconcilingReason: 'claim brief delivery failed: ' + failureText.slice(0, 300), executionSessionId: childId, reconcilingAt: Date.now() },
        ])
        return { text: 'Claim reassign recorded for task ' + taskId + ' but delivering the formal brief failed (' + failureText + '); dispatch marked reconciliation_required and reservation reconciling; writes stay frozen. The Lead must reconcile.' }
      }
      const ackRes = ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'acked' })
      return {
        text: 'Claim accepted for task ' + taskId + ' (workEpoch ' + epochNow + ', official revision ' + String(afterBoard.revision) + '). Official reassign recorded for the claiming member. Independent execution session ' + childId + ' received the formal brief (dispatchKey ' + dk + ', brief-id ' + briefId + '); it holds the formal dispatch lease. This claim/invitation session holds no execution lease and must not write files.' + (ackRes.ok ? '' : ' WARNING: the ack status could not be persisted: ' + ackRes.reason),
      }
    })
  }

  /** Execute the 4-step dispatch for an already-enrolled pending task (Lead-only). */
  async function dispatchTask(rootAgent, rootSessionId, rootPath, taskId, role, opts) {
    const state = ledgerStore.ensure(rootSessionId, rootPath).state
    let entry = state.tasks[taskId]
    const prevDispatch = state.dispatches[taskId]
    const attempt = (prevDispatch?.attempt ?? 0) + 1
    let dk = makeDispatchKey(taskId, entry.workEpoch, attempt)
    let briefId
    let routeChoice
    let modelOpts
    const controller = new AbortController()
    let childId
    let reused = false
    let memberId
    let reusePlan
    let taskTags = []

    // Failpoint hook for tests: inject after chosen step
    const failAt = opts.failpoint
    const boom = () => { if (failAt) throw new Error('INJECTED_FAILPOINT:' + failAt) }

    /** Fresh execution session for a logical member (the M1a default path and the reuse fallback). */
    async function spawnFreshExecutionContext(memberIdForSpawn) {
      routeChoice = routeForTask(rootSessionId, rootPath, role, opts)
      modelOpts = routeChoice ? { provider: routeChoice.provider, model: routeChoice.model } : await resolveModelOptionsAsync(rootAgent, opts.model)
      if (!modelOpts) return { ok: false, reason: 'could not resolve provider/model for member spawn (select a model on the Lead session first or configure modelPool)' }
      const child = randomUUID()
      const freshState = ledgerStore.ensure(rootSessionId, rootPath).state
      ensurePool(freshState)
      const memberPrev = memberIdForSpawn !== undefined ? freshState.pool.members[memberIdForSpawn] : undefined
      // Persist role assignment + logical member history BEFORE startActivation so agent/created and guard see it.
      const roleEvents = [
        { type: 'member_role', sessionId: child, role, taskId, rolePreset: presetForRole(role), ...(memberIdForSpawn !== undefined ? { memberId: memberIdForSpawn } : {}) },
      ]
      if (memberIdForSpawn !== undefined) {
        roleEvents.push({
          type: 'pool_member', memberId: memberIdForSpawn, role,
          domainTags: mergeDomainTags(memberPrev?.domainTags, taskTags),
          lastTaskId: taskId,
          lastSessionId: child,
          taskCount: (memberPrev?.taskCount ?? 0) + (memberPrev?.lastTaskId === taskId ? 0 : 1),
        })
      }
      const roleRes = ledgerStore.commitBatch(rootSessionId, rootPath, roleEvents)
      if (!roleRes.ok) return { ok: false, reason: 'could not persist member role: ' + roleRes.reason }
      roles.bySessionId.set(child, role)
      controllers.set(child, controller)
      const act = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: role + '-' + taskId.slice(0, 16),
        parent: rootAgent,
        childId: child,
        prompt: [{ type: 'text', text: STANDBY_PROMPT }],
        agentPreset: presetForRole(role),
        agentOptions: modelOpts,
        delivery: 'caller',
        maxDepth: 2,
        signal: controller.signal,
      })
      // Observe activation lifecycle without blocking this tool call.
      act.result.catch(() => {}).finally(() => { controllers.delete(child) })
      return { ok: true, childId: child }
    }

    // Step 0: ensure a published continuable member exists so official reassign(owner) succeeds.
    const boardBefore = await readBoardTask(rootAgent, taskId)
    const existingOwnerSession = boardBefore?.ownerId
    const isKnownMember = existingOwnerSession && ledgerStore.ensure(rootSessionId, rootPath).state.members?.[existingOwnerSession] && !ledgerStore.ensure(rootSessionId, rootPath).state.members[existingOwnerSession].cancelled
    const existingLive = existingOwnerSession ? Boolean(ctx.agents?.get?.(existingOwnerSession)) : false
    if (existingOwnerSession && existingLive && boardBefore.status === 'in_progress' && (isKnownMember || prevDispatch?.sessionId === existingOwnerSession) && (!prevDispatch || prevDispatch.status === 'intent')) {
      childId = existingOwnerSession
      reused = true
      memberId = prevDispatch?.memberId ?? poolMemberIdForSession(state, existingOwnerSession)
    } else if (role === 'builder' && prevDispatch?.sessionId && prevDispatch?.status === 'done' && opts.allowReuse) {
      childId = prevDispatch.sessionId
      reused = true
      memberId = prevDispatch?.memberId ?? poolMemberIdForSession(state, prevDispatch.sessionId)
    } else {
      // M1a logical member selection: reuse an idle same-role identity when one exists, otherwise
      // create a new logical member only if the unified capacity gate allows it. With reuseSession=false
      // (the default) every dispatch still gets a fresh execution session below. With reuseSession=true
      // (M1b) an idle member's live idle session may be reused instead (turnLease-bound writes only).
      ensurePool(state)
      const boardById = new Map((ctx.agentTeams.listTasks(rootAgent) ?? []).map(t => [t.id, t]))
      taskTags = state.tasks[taskId]?.domainTags ?? []
      const slotBudget = rootSlotBudget(rootAgent)
      if (isReusableRole(role)) {
        const selectedMember = selectPoolMember(state, { role, taskTags, boardById })
        if (selectedMember !== undefined) {
          memberId = selectedMember.id
          if (state.pool.config.reuseSession === true && opts.freshSession !== true) {
            reusePlan = await planSessionReuse(ledgerStore.ensure(rootSessionId, rootPath).state, selectedMember, { boardById })
          }
          if (reusePlan === undefined && slotBudget <= 0) {
            return { taskId, ok: false, skipped: true, reason: 'host slot budget exhausted (idle logical member ' + selectedMember.id + ' still needs a fresh execution session)' }
          }
        } else {
          const capacity = canSpawnMore({ state, slotBudget, softLimit: POOL_SOFT_LIMIT })
          if (!capacity.ok) return { taskId, ok: false, skipped: true, reason: capacity.reason }
          // With autoScale ON the background cycle must not create members implicitly: growth is
          // budgeted to the guarded auto-scale path (+1 per cycle, 30s cooldown, backlog/never gates).
          if (opts.allowNewMember === false) return { taskId, ok: false, skipped: true, reason: 'auto-scale guard: no idle ' + role + ' logical member; new members are created only by the auto-scale cycle (+1 per cycle)' }
          memberId = nextMemberId(state, role)
        }
      } else if (slotBudget <= 0) {
        // Critic sessions are ephemeral and never enter the reusable roster: they still need a host slot.
        return { taskId, ok: false, skipped: true, reason: 'host slot budget exhausted' }
      }
      if (reusePlan !== undefined) {
        // Same-session reuse: no new activation; the logical member identity and its session both continue.
        reused = true
        childId = reusePlan.sessionId
        const freshState = ledgerStore.ensure(rootSessionId, rootPath).state
        const memberPrev = ensurePool(freshState).members[memberId]
        const roleRes = ledgerStore.commitBatch(rootSessionId, rootPath, [
          { type: 'member_role', sessionId: childId, role, taskId, rolePreset: presetForRole(role), memberId, reusedSession: true },
          {
            type: 'pool_member', memberId, role,
            domainTags: mergeDomainTags(memberPrev?.domainTags, taskTags),
            lastTaskId: taskId,
            lastSessionId: childId,
            taskCount: (memberPrev?.taskCount ?? 0) + (memberPrev?.lastTaskId === taskId ? 0 : 1),
          },
        ])
        if (!roleRes.ok) return { taskId, ok: false, reason: 'could not persist reused member role: ' + roleRes.reason }
        roles.bySessionId.set(childId, role)
      } else {
        const spawned = await spawnFreshExecutionContext(memberId)
        if (!spawned.ok) return { taskId, ok: false, reason: spawned.reason }
        childId = spawned.childId
      }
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
    briefId = randomUUID()
    const reuseSourceLease = reusePlan !== undefined
      ? Object.values(ledgerStore.ensure(rootSessionId, rootPath).state.dispatches ?? {}).find(d => d?.sessionId === reusePlan.sessionId)
      : undefined
    const actualModelKey = routeChoice?.key
      ?? (reused ? (prevDispatch?.modelKey ?? reuseSourceLease?.modelKey) : undefined)
      ?? (modelOpts?.provider && modelOpts?.model ? modelOpts.provider + '/' + modelOpts.model : undefined)
    const intentRes = ledgerStore.commit(rootSessionId, rootPath, {
      type: 'dispatch_lease', taskId, attempt, workEpoch: latestEntry.workEpoch, sessionId: childId, dispatchKey: dk,
      status: 'intent', role, ...(memberId !== undefined ? { memberId } : {}),
      briefId, sessionReused: reusePlan !== undefined,
      authorizedAfterSeq: reusePlan !== undefined ? reusePlan.authorizedAfterSeq : null,
      authorizedBriefMessageId: null,
      modelKey: actualModelKey, modelSource: routeChoice?.fromPool ? 'pool' : (reused ? (prevDispatch?.modelSource ?? 'reused') : 'default'), cooldownBaseMs: opts.cooldownBaseMs ?? 30_000, writeScopes: effectiveScopes(boardTask, entry), startedAt: Date.now(), leaseExpiresAt: Date.now() + (opts.leaseMs ?? 30 * 60_000),
    })
    if (!intentRes.ok) return { taskId, ok: false, reason: 'intent NOT persisted, refusing to send: ' + intentRes.reason }
    boom('after_intent')

    // Build assignment payload
    const handoff = buildUpstreamHandoffText(taskId, ctx.agentTeams.listTasks(rootAgent), ledgerStore.ensure(rootSessionId, rootPath).state, entry)
    let message = buildAssignmentMessage({ dk, taskId, subject: boardTask.subject, entry, handoffText: handoff, root: rootPath, role })
    message = withBriefContract(message, { briefId, dk, taskId, epoch: entry.workEpoch })

    let deliveredMessageId
    if (reusePlan !== undefined) {
      const delivery = await deliverToExistingMember({ id: rootSessionId, agent: rootAgent }, childId, message, { dispatchKey: dk, briefId, timeoutMs: opts.deliveryTimeoutMs })
      if (!delivery.delivered) {
        // No proof the brief reached the reused session: never resend; retire that session and fall
        // back to a brand-new execution session (new childId) for the same logical member.
        const oldSessionId = childId
        // Mark the undelivered intent first so a crash mid-fallback can never leave a resendable intent.
        ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'delivery_unknown', reason: 'reuse delivery was not accepted; falling back to a fresh session' })
        ledgerStore.commit(rootSessionId, rootPath, { type: 'member_role', sessionId: oldSessionId, role, taskId, cancelled: true, ...(memberId !== undefined ? { memberId } : {}) })
        roles.bySessionId.delete(oldSessionId)
        const spawned = await spawnFreshExecutionContext(memberId)
        if (!spawned.ok) {
          ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'delivery_unknown', reason: 'reuse delivery failed and fresh fallback unavailable: ' + spawned.reason })
          return { taskId, ok: false, reason: 'reused session delivery was not accepted (' + delivery.reason + ') and fresh session spawn failed: ' + spawned.reason }
        }
        reused = false
        reusePlan = undefined
        childId = spawned.childId
        const fallbackBoard = await readBoardTask(rootAgent, taskId)
        if (fallbackBoard && (fallbackBoard.ownerId !== childId || fallbackBoard.status !== 'in_progress')) {
          await ctx.agentTeams.updateTask(rootAgent, { taskId, expectedRevision: fallbackBoard.revision, action: 'reassign', owner: ctx.agents.get(childId)?.session?.id ?? childId })
        }
        entry = ledgerStore.ensure(rootSessionId, rootPath).state.tasks[taskId] ?? entry
        dk = makeDispatchKey(taskId, entry.workEpoch, attempt)
        briefId = randomUUID()
        const fallbackIntent = ledgerStore.commit(rootSessionId, rootPath, {
          type: 'dispatch_lease', taskId, attempt, workEpoch: entry.workEpoch, sessionId: childId, dispatchKey: dk,
          status: 'intent', role, ...(memberId !== undefined ? { memberId } : {}),
          briefId, sessionReused: false, authorizedAfterSeq: null, authorizedBriefMessageId: null,
          modelKey: routeChoice?.key ?? (modelOpts?.provider && modelOpts?.model ? modelOpts.provider + '/' + modelOpts.model : undefined),
          modelSource: routeChoice?.fromPool ? 'pool' : 'default', cooldownBaseMs: opts.cooldownBaseMs ?? 30_000,
          writeScopes: effectiveScopes(fallbackBoard ?? boardTask, entry),
          startedAt: Date.now(), leaseExpiresAt: Date.now() + (opts.leaseMs ?? 30 * 60_000),
          reusedFromSessionId: oldSessionId, fallbackReason: 'reuse-delivery-not-accepted: ' + delivery.reason,
        })
        if (!fallbackIntent.ok) return { taskId, ok: false, reason: 'fallback intent NOT persisted, refusing to send: ' + fallbackIntent.reason }
        const fallbackHandoff = buildUpstreamHandoffText(taskId, ctx.agentTeams.listTasks(rootAgent), ledgerStore.ensure(rootSessionId, rootPath).state, entry)
        message = buildAssignmentMessage({ dk, taskId, subject: fallbackBoard?.subject ?? boardTask.subject, entry, handoffText: fallbackHandoff, root: rootPath, role })
        message = withBriefContract(message, { briefId, dk, taskId, epoch: entry.workEpoch })
        await deliverPrompt({ id: rootSessionId, agent: rootAgent }, childId, message, controller)
      } else {
        deliveredMessageId = delivery.messageId
      }
    } else {
      await deliverPrompt({ id: rootSessionId, agent: rootAgent }, childId, message, controller)
    }
    boom('after_send')

    const ackRes = ledgerStore.commit(rootSessionId, rootPath, {
      type: 'dispatch_lease', taskId, status: 'acked',
      ...(reusePlan !== undefined ? { authorizedBriefMessageId: deliveredMessageId ?? null } : {}),
    })
    if (routeChoice?.halfOpen) ledgerStore.commit(rootSessionId, rootPath, { type: 'route_health', key: routeChoice.key, halfOpenStart: true })
    return { taskId, ok: true, childId, attempt, workEpoch: entry.workEpoch, dispatchKey: dk, briefId, reused, ackSaved: ackRes.ok, messagePreview: message.slice(0, 160) }
  }

  async function revokeDeadDispatch(rootAgent, rootSessionId, rootPath, taskId, d) {
    const board = await readBoardTask(rootAgent, taskId)
    if (board?.status === 'completed' || board?.status === 'deleted') {
      const res = ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'done', reason: 'board-terminal' })
      return { taskId, action: res.ok ? 'board-terminal' : 'board-terminal-persist-failed' }
    }
    const res = ledgerStore.commitBatch(rootSessionId, rootPath, [
      { type: 'dispatch_lease', taskId, status: 'cancelled', reason: 'member-unavailable-takeover' },
      { type: 'member_role', sessionId: d.sessionId, role: d.role ?? 'builder', taskId, cancelled: true, ...(d.memberId !== undefined ? { memberId: d.memberId } : {}) },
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
          let msg = buildAssignmentMessage({ dk: d.dispatchKey, taskId, subject: boardTask?.subject ?? taskId, entry, root: rootPath, role: d.role ?? 'builder' })
          msg = withBriefContract(msg, { briefId: d.briefId, dk: d.dispatchKey, taskId, epoch: entry?.workEpoch ?? d.workEpoch })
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

  /** Plan validity for an unreconciled claim: same plan workEpoch/target/role and still in_progress. */
  function reconcilePlanBlocker(state, reservation, sNow) {
    const entry = state.tasks?.[reservation.taskId]
    if (entry === undefined) return 'the task has no ledger plan (not enrolled)'
    if (!Number.isSafeInteger(reservation.workEpoch) || entry.workEpoch !== reservation.workEpoch) {
      return 'plan workEpoch changed (reservation ' + String(reservation.workEpoch) + ' -> ' + String(entry.workEpoch) + ')'
    }
    if ((entry.role ?? 'builder') !== (reservation.role ?? 'builder')) {
      return 'plan role changed (' + String(reservation.role ?? 'builder') + ' -> ' + String(entry.role ?? 'builder') + ')'
    }
    if (taskTargetChanged(entry, sNow)) return 'official task target changed since the plan'
    if (!Array.isArray(entry.criteria) || entry.criteria.length === 0) return 'the task plan has no criteria'
    if (sNow.status !== 'in_progress') return 'official task status is ' + String(sNow.status) + ', not in_progress'
    return undefined
  }

  /** True when the reserving member/session already holds another non-terminal lease on a different task. */
  function reservationHasOtherMemberLease(state, reservation, boardById) {
    for (const d of Object.values(state.dispatches ?? {})) {
      if (!d || typeof d !== 'object' || d.taskId === reservation.taskId) continue
      if (TERMINAL_DISPATCH_STATUSES.includes(d.status)) continue
      const leaseMember = d.memberId ?? state.members?.[d.sessionId]?.memberId
      const sameMember = (reservation.memberId !== undefined && leaseMember === reservation.memberId)
        || (reservation.sessionId !== undefined && d.sessionId === reservation.sessionId)
      if (!sameMember) continue
      const board = boardById?.get?.(d.taskId)
      if (board && (board.status === 'completed' || board.status === 'deleted')) continue
      return d.taskId
    }
    return undefined
  }

  /** Persist an auditable reconcile branch decision on the reservation (same-status writes are legal). */
  function reconcilePersist(rootSessionId, rootPath, taskId, nextStatus, reason, extra = {}) {
    const res = ledgerStore.commit(rootSessionId, rootPath, {
      type: 'pool_reservation', taskId, status: nextStatus, reconciledAt: Date.now(), reconcileReason: reason.slice(0, 600), ...extra,
    })
    return res.ok ? undefined : res.reason
  }

  /** Commit a formal execution lease + committed reservation after the latest snapshot confirmed the claim. */
  async function commitReconciledClaim({ rootAgent, rootSessionId, rootPath, taskId, reservation, sNow }) {
    const rec = ledgerStore.ensure(rootSessionId, rootPath)
    const stateNow = rec.state
    const entryNow = stateNow.tasks?.[taskId]
    const taskRole = entryNow?.role ?? reservation.role ?? 'builder'
    const now = Date.now()
    let execSessionId = typeof reservation.executionSessionId === 'string' && reservation.executionSessionId !== '' ? reservation.executionSessionId : undefined
    let liveAgent = false
    if (execSessionId !== undefined) {
      try { liveAgent = Boolean(ctx.agents?.get?.(execSessionId)) } catch { liveAgent = false }
    }
    let spawnedRoute
    if (!liveAgent) {
      const spawned = await spawnClaimExecutionSession({
        rootAgent, rootSessionId, rootPath, taskId, role: taskRole, memberId: reservation.memberId, taskTags: entryNow?.domainTags ?? [],
      })
      if (!spawned.ok) {
        const reason = 'execution session start failed (' + spawned.reason + '); kept reconciling, no formal lease and no brief'
        const fail = reconcilePersist(rootSessionId, rootPath, taskId, 'reconciling', reason, { reconcilingReason: reason.slice(0, 400), reconcilingAt: Date.now() })
        return { status: 'reconciling', reason: reason + (fail !== undefined ? ' (marker persist failed: ' + fail + ')' : '') }
      }
      execSessionId = spawned.childId
      spawnedRoute = spawned
    }
    // Async spawns are a window for a concurrent plan change: re-confirm the ledger plan/epoch before
    // writing any formal lease. Anything stale stays awaiting-replan with no lease and no brief.
    const freshState = ledgerStore.ensure(rootSessionId, rootPath).state
    const freshEntry = freshState.tasks?.[taskId]
    const freshBlocker = reconcilePlanBlocker(freshState, reservation, sNow)
    if (freshBlocker !== undefined) {
      const reason = 'plan no longer confirmed while preparing the reconciled lease (' + freshBlocker + '); awaiting-replan, no formal lease'
      const mark = reconcilePersist(rootSessionId, rootPath, taskId, 'awaiting-replan', reason, {
        awaitingReplanAt: Date.now(), planEpochBefore: reservation.workEpoch, planEpochAfter: freshEntry?.workEpoch,
      })
      return { status: 'awaiting-replan', reason: reason + (mark !== undefined ? ' (marker persist failed: ' + mark + ')' : '') }
    }
    const epochNow = freshEntry.workEpoch
    const existingLease = freshState.dispatches?.[taskId]
    const sameReservationLease = existingLease !== undefined && existingLease !== null
      && existingLease.sessionId === execSessionId
      && (existingLease.briefId === reservation.briefId
        || (reservation.executionSessionId !== undefined && existingLease.sessionId === reservation.executionSessionId))
    if (sameReservationLease && ['intent', 'acked', 'running'].includes(existingLease.status)
      && typeof existingLease.briefId === 'string' && existingLease.briefId === reservation.briefId
      && typeof existingLease.dispatchKey === 'string') {
      const reason = 'a formal lease for this reservation already exists (' + existingLease.dispatchKey + ', ' + existingLease.status + '); reservation committed without a new dispatch or brief'
      const mark = reconcilePersist(rootSessionId, rootPath, taskId, 'committed', reason, {
        dispatchKey: existingLease.dispatchKey, executionSessionId: execSessionId, casRevision: sNow.revision,
        workEpoch: epochNow, committedAt: now,
      })
      return mark === undefined ? { status: 'committed', reason } : { status: 'reconciling', reason: 'could not persist the committed marker: ' + mark }
    }
    const retrySameBrief = sameReservationLease && existingLease.status === 'reconciliation_required'
      && typeof existingLease.briefId === 'string' && existingLease.briefId === reservation.briefId
      && typeof existingLease.dispatchKey === 'string'
    let attempt
    let dk
    let briefId
    if (retrySameBrief) {
      attempt = Number.isSafeInteger(existingLease.attempt) ? existingLease.attempt : 1
      dk = existingLease.dispatchKey
      briefId = existingLease.briefId
    } else {
      attempt = (Number.isSafeInteger(existingLease?.attempt) ? existingLease.attempt : 0) + 1
      dk = makeDispatchKey(taskId, epochNow, attempt)
      briefId = typeof reservation.briefId === 'string' && reservation.briefId !== '' ? reservation.briefId : randomUUID()
    }
    const modelKey = spawnedRoute?.routeChoice?.key
      ?? (spawnedRoute?.modelOpts?.provider && spawnedRoute?.modelOpts?.model ? spawnedRoute.modelOpts.provider + '/' + spawnedRoute.modelOpts.model : undefined)
      ?? existingLease?.modelKey
    if (!retrySameBrief) {
      const leaseRes = ledgerStore.commitBatch(rootSessionId, rootPath, [
        {
          type: 'dispatch_lease', taskId, attempt, workEpoch: epochNow, sessionId: execSessionId, dispatchKey: dk,
          status: 'intent', role: taskRole, ...(reservation.memberId !== undefined ? { memberId: reservation.memberId } : {}),
          briefId, sessionReused: false, authorizedAfterSeq: null, authorizedBriefMessageId: null,
          ...(modelKey !== undefined ? { modelKey } : {}), modelSource: 'reconcile', cooldownBaseMs: 30_000,
          writeScopes: effectiveScopes(sNow, freshEntry), startedAt: now, leaseExpiresAt: now + 30 * 60_000,
          claimedBy: reservation.sessionId, claimReservation: true, reconciledAt: now,
        },
        {
          type: 'pool_reservation', taskId, status: 'committed', dispatchKey: dk, executionSessionId: execSessionId,
          casRevision: sNow.revision, workEpoch: epochNow, committedAt: now, reconciledAt: now,
          reconcileReason: 'late claim reassign confirmed against the latest official snapshot; formal lease written',
        },
      ])
      if (!leaseRes.ok) {
        const reason = 'formal lease could not be persisted (' + leaseRes.reason + '); kept reconciling, no brief delivered'
        const fail = reconcilePersist(rootSessionId, rootPath, taskId, 'reconciling', reason, {
          reconcilingReason: reason.slice(0, 400), executionSessionId: execSessionId, reconcilingAt: Date.now(),
        })
        return { status: 'reconciling', reason: reason + (fail !== undefined ? ' (marker persist failed: ' + fail + ')' : '') }
      }
    } else {
      const reason = 'redelivering the existing formal lease ' + dk + ' after a failed brief delivery'
      const mark = reconcilePersist(rootSessionId, rootPath, taskId, 'committed', reason, {
        dispatchKey: dk, executionSessionId: execSessionId, casRevision: sNow.revision, workEpoch: epochNow, committedAt: now,
      })
      if (mark !== undefined) return { status: 'reconciling', reason: 'could not persist the committed marker: ' + mark }
    }
    const stateForMessage = ledgerStore.ensure(rootSessionId, rootPath).state
    const handoff = buildUpstreamHandoffText(taskId, ctx.agentTeams.listTasks(rootAgent), stateForMessage, freshEntry)
    let message = buildAssignmentMessage({ dk, taskId, subject: sNow.subject ?? taskId, entry: freshEntry, handoffText: handoff, root: rootPath, role: taskRole })
    message = withBriefContract(message, { briefId, dk, taskId, epoch: epochNow })
    let delivered
    if (liveAgent) {
      // Never resend blindly to an existing session: the delivery helper checks the session log first.
      delivered = await deliverToExistingMember({ id: rootSessionId, agent: rootAgent }, execSessionId, message, { dispatchKey: dk, briefId, timeoutMs: 30_000 })
    } else {
      const controller = controllers.get(execSessionId) ?? new AbortController()
      controllers.set(execSessionId, controller)
      try {
        await deliverPrompt({ id: rootSessionId, agent: rootAgent }, execSessionId, message, controller)
        delivered = { delivered: true }
      } catch (error) {
        delivered = { delivered: false, reason: error instanceof Error ? error.message : String(error) }
      }
    }
    if (!delivered.delivered) {
      const failureText = 'claim brief delivery failed during reconcile: ' + (delivered.reason ?? 'unknown')
      ledgerStore.commitBatch(rootSessionId, rootPath, [
        { type: 'dispatch_lease', taskId, status: 'reconciliation_required', reason: failureText.slice(0, 300) },
        { type: 'pool_reservation', taskId, status: 'reconciling', reconcilingReason: failureText.slice(0, 300), executionSessionId: execSessionId, reconcilingAt: Date.now() },
      ])
      return { status: 'reconciling', reason: failureText + '; dispatch marked reconciliation_required and the reservation stays reconciling' }
    }
    const ackRes = ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'acked' })
    return {
      status: 'committed',
      reason: 'formal lease written (' + dk + ', attempt ' + attempt + ', epoch ' + epochNow + ', execution session ' + execSessionId + '); reservation committed and writes unfrozen'
        + (ackRes.ok ? '' : ' (ack could not be persisted: ' + ackRes.reason + ')'),
    }
  }

  /**
   * M2b reconciliation of one unreconciled claim reservation. The latest official getTask snapshot
   * decides the branch; elapsed time is never used as evidence. Caller already holds the root claim
   * mutex so claim acceptance and reconcile can never interleave on the same root.
   */
  async function reconcileReservation(rootAgent, rootSessionId, rootPath, taskId) {
    const rec = ledgerStore.ensure(rootSessionId, rootPath)
    if (!rec.healthy) return { status: 'unknown', reason: 'ledger unhealthy: ' + rec.lastError }
    const state = rec.state
    const reservation = state.pool?.reservations?.[taskId]
    if (reservation === undefined) return { status: 'unknown', reason: 'reservation disappeared before reconcile' }
    const frozen = (reason, extra = {}) => {
      const mark = reconcilePersist(rootSessionId, rootPath, taskId, 'frozen', reason, { frozenReason: reason.slice(0, 400), frozenAt: Date.now(), ...extra })
      return { status: 'frozen', reason: reason + (mark !== undefined ? ' (marker persist failed: ' + mark + ')' : '') }
    }
    let sNow
    try { sNow = await ctx.agentTeams.getTask(rootAgent, taskId) } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      return frozen('latest official snapshot unavailable (' + why + '); kept frozen, no board change, no lease and no redispatch')
    }
    if (sNow === undefined || sNow === null) {
      return frozen('latest official snapshot returned no task; kept frozen, no board change, no lease and no redispatch')
    }
    if (sNow.status === 'completed' || sNow.status === 'deleted') {
      const reason = 'official task ' + sNow.status + '; reservation closed with no new lease'
      const res = ledgerStore.commitBatch(rootSessionId, rootPath, [
        { type: 'pool_reservation', taskId, status: 'rolled_back', rollbackReason: reason, rolledBackAt: Date.now(), reconciledAt: Date.now(), reconcileReason: reason },
        { type: 'member_role', sessionId: reservation.sessionId, role: reservation.role ?? 'builder', restoreRecord: reservation.prevMemberRecord ?? null },
      ])
      if (!res.ok) return frozen('official task ' + sNow.status + ' but closing the reservation could not be persisted (' + res.reason + '); kept frozen')
      return { status: 'rolled_back', reason }
    }
    if (sNow.status !== 'pending' && sNow.status !== 'in_progress') {
      return frozen('official task status ' + String(sNow.status) + ' is not pending/in_progress/completed/deleted; unknown states stay frozen')
    }
    const prevBoard = reservation.prevBoard
    if (prevBoard === null || typeof prevBoard !== 'object') {
      return frozen('reservation has no prevBoard snapshot; ownership cannot be verified, kept frozen')
    }
    const prevOwner = prevBoard.ownerId
    const owner = sNow.ownerId
    if (owner !== undefined && owner !== reservation.sessionId && owner !== prevOwner) {
      return frozen('official owner ' + String(owner) + ' is a third party (neither the reserving session ' + String(reservation.sessionId) + ' nor prevBoard.ownerId ' + String(prevOwner ?? 'undefined') + '); kept frozen, no board change and no redispatch')
    }
    if (owner === reservation.sessionId) {
      const blockers = []
      const recordedRevision = Number.isSafeInteger(reservation.casRevision) ? reservation.casRevision
        : (Number.isSafeInteger(reservation.casResultRevision) ? reservation.casResultRevision : undefined)
      const baselineRevision = Number.isSafeInteger(reservation.expectedRevision) ? reservation.expectedRevision : prevBoard.revision
      const expectedResultRevision = recordedRevision !== undefined
        ? recordedRevision
        : (Number.isSafeInteger(baselineRevision) ? baselineRevision + 1 : undefined)
      if (!Number.isSafeInteger(sNow.revision) || expectedResultRevision === undefined || sNow.revision !== expectedResultRevision) {
        blockers.push('official revision ' + String(sNow.revision) + ' does not confirm the claim reassign result revision ' + String(expectedResultRevision)
          + (recordedRevision === undefined ? ' (expectedRevision + 1)' : ''))
      }
      const planBlocker = reconcilePlanBlocker(state, reservation, sNow)
      if (planBlocker !== undefined) blockers.push(planBlocker)
      const boardById = new Map((ctx.agentTeams.listTasks(rootAgent) ?? []).filter(t => t && t.id !== undefined).map(t => [t.id, t]))
      const otherLease = reservationHasOtherMemberLease(state, reservation, boardById)
      if (otherLease !== undefined) blockers.push('member ' + String(reservation.memberId ?? reservation.sessionId) + ' holds another non-terminal lease on ' + otherLease)
      const existingLease = state.dispatches?.[taskId]
      if (existingLease !== undefined && existingLease !== null) {
        const sameReservationSession = reservation.executionSessionId !== undefined && existingLease.sessionId === reservation.executionSessionId
        if (!TERMINAL_DISPATCH_STATUSES.includes(existingLease.status) && !sameReservationSession) {
          blockers.push('the task already has a non-terminal dispatch lease held by session ' + String(existingLease.sessionId) + ' (' + String(existingLease.status) + ')')
        } else if (TERMINAL_DISPATCH_STATUSES.includes(existingLease.status) && existingLease.briefId === reservation.briefId) {
          blockers.push('the reservation lease is already terminal (' + String(existingLease.status) + ')')
        }
      }
      if (blockers.length > 0) {
        const reason = 'official owner is the reserving session but ' + blockers.join('; ') + '; awaiting-replan (still frozen, no formal lease, no redispatch)'
        const mark = reconcilePersist(rootSessionId, rootPath, taskId, 'awaiting-replan', reason, {
          awaitingReplanAt: Date.now(), planEpochBefore: reservation.workEpoch, planEpochAfter: state.tasks?.[taskId]?.workEpoch,
        })
        return { status: 'awaiting-replan', reason: reason + (mark !== undefined ? ' (marker persist failed: ' + mark + ')' : '') }
      }
      return commitReconciledClaim({ rootAgent, rootSessionId, rootPath, taskId, reservation, sNow })
    }
    // Owner is prevBoard.ownerId (or the task became unowned). Unchanged owner+revision is a late in-flight
    // reassign: keep it frozen, never delete the reservation and never redispatch from here.
    if (owner === prevOwner && sNow.revision === prevBoard.revision) {
      const reason = 'official board still shows prevBoard owner/revision (' + String(prevOwner ?? 'undefined') + ', revision ' + String(prevBoard.revision)
        + '); the reassign may still be in flight, kept frozen (reconciling) with no cleanup, no release and no redispatch'
      const mark = reconcilePersist(rootSessionId, rootPath, taskId, 'reconciling', reason, { reconcilingReason: reason.slice(0, 400), reconcilingAt: Date.now() })
      return { status: 'reconciling', reason: reason + (mark !== undefined ? ' (marker persist failed: ' + mark + ')' : '') }
    }
    // The only legal rollback path: CAS-restore ownership to prevBoard.ownerId ?? undefined and require
    // revision advance + an immediately following getTask confirmation before any local release.
    let casResult
    try {
      casResult = await ctx.agentTeams.updateTask(rootAgent, { taskId, expectedRevision: sNow.revision, action: 'reassign', owner: prevOwner ?? undefined })
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      return frozen('rollback reassign failed (' + why + '); kept frozen, reservation not released')
    }
    if (!Number.isSafeInteger(casResult?.revision) || casResult.revision <= sNow.revision) {
      return frozen('rollback CAS did not advance the official revision (' + String(sNow.revision) + ' -> ' + String(casResult?.revision)
        + '); kept frozen for the Lead, no local release and no other ownership change')
    }
    let reRead
    try { reRead = await ctx.agentTeams.getTask(rootAgent, taskId) } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      return frozen('rollback CAS advanced to revision ' + casResult.revision + ' but the confirmation re-read failed (' + why + '); kept frozen, reservation not released')
    }
    if (reRead === undefined || reRead === null || reRead.revision !== casResult.revision || reRead.ownerId !== prevOwner) {
      return frozen('rollback CAS advanced to revision ' + casResult.revision + ' but the confirmation re-read shows revision ' + String(reRead?.revision)
        + ' owner ' + String(reRead?.ownerId ?? 'undefined') + '; concurrent change detected, kept frozen (no release)')
    }
    const simulated = structuredClone(state)
    simulated.pool ??= {}
    simulated.pool.reservations ??= {}
    if (simulated.pool.reservations[taskId] !== undefined) simulated.pool.reservations[taskId].status = 'rolled_back'
    const boardNow = (() => { try { return ctx.agentTeams.listTasks(rootAgent) ?? [] } catch { return [] } })()
    const boardWithReRead = boardNow.filter(t => t && t.id !== taskId).concat([reRead])
    const targetCheck = checkTaskDispatchable({ boardTasks: boardWithReRead, ledgerState: simulated, taskId, root: rootPath })
    if (!targetCheck.dispatchable) {
      return frozen('rollback CAS + confirmation re-read matched but the restored task is not dispatchable (' + targetCheck.reason + '); kept frozen, reservation not released')
    }
    const reason = 'latest official snapshot no longer shows the reserving session as owner; rollback CAS advanced revision '
      + String(sNow.revision) + ' -> ' + String(casResult.revision) + ' and the confirmation re-read matched owner ' + String(prevOwner ?? 'undefined')
      + '; ownership restored, member_role restored and reservation released'
    const res = ledgerStore.commitBatch(rootSessionId, rootPath, [
      { type: 'pool_reservation', taskId, status: 'rolled_back', rollbackReason: reason.slice(0, 600), rolledBackAt: Date.now(), reconciledAt: Date.now(), reconcileReason: 'reconcile rollback released the reservation' },
      { type: 'member_role', sessionId: reservation.sessionId, role: reservation.role ?? 'builder', restoreRecord: reservation.prevMemberRecord ?? null },
    ])
    if (!res.ok) return frozen('rollback CAS/re-read matched but the local release could not be persisted (' + res.reason + '); kept frozen')
    return { status: 'rolled_back', reason }
  }

  /** Lead-only reconcile entry: processes one taskId or every unreconciled reservation inside the claim mutex. */
  async function reconcileReservations(rootAgent, rootSessionId, rootPath, rawArgs) {
    return withRootClaimLock(rootSessionId, async () => {
      const lines = ['team_orchestrate reconcile (Lead only; latest official snapshot decides, never elapsed time):']
      const filterTaskId = typeof rawArgs.taskId === 'string' && rawArgs.taskId.trim() !== '' ? rawArgs.taskId.trim() : undefined
      const initial = ledgerStore.ensure(rootSessionId, rootPath)
      if (!initial.healthy) return { text: 'Ledger unhealthy (fail-closed): ' + initial.lastError }
      ensurePool(initial.state)
      const all = Object.entries(initial.state.pool.reservations ?? {})
      const selected = filterTaskId !== undefined
        ? all.filter(([tid]) => tid === filterTaskId)
        : all.filter(([, r]) => r !== null && typeof r === 'object' && UNRECONCILED_RESERVATION_STATUSES.includes(r.status))
      if (selected.length === 0) {
        return { text: lines[0] + '\n' + (filterTaskId !== undefined
          ? 'No claim reservation exists for task ' + filterTaskId + '.'
          : 'No unreconciled claim reservations.') }
      }
      for (const [taskId] of selected) {
        const current = ledgerStore.ensure(rootSessionId, rootPath)
        if (!current.healthy) { lines.push('- ' + taskId + ': ledger unhealthy; reconcile stopped (' + current.lastError + ')'); break }
        const reservation = current.state.pool?.reservations?.[taskId]
        if (reservation === undefined) { lines.push('- ' + taskId + ': reservation no longer exists'); continue }
        if (!UNRECONCILED_RESERVATION_STATUSES.includes(reservation.status)) {
          lines.push('- ' + taskId + ': already ' + reservation.status + '; nothing to reconcile')
          continue
        }
        const before = reservation.status
        const outcome = await reconcileReservation(rootAgent, rootSessionId, rootPath, taskId)
        lines.push('- ' + taskId + ' [' + before + ' -> ' + outcome.status + ']: ' + outcome.reason)
      }
      return { text: lines.join('\n') }
    })
  }

  /** Advisory candidate-invitation text: never a dispatch brief, never a write grant. */
  function buildInviteText({ taskId, revision, subject, memberId, expiresAt }) {
    const excerpt = String(subject ?? taskId).replace(/\s+/g, ' ').trim().slice(0, 160)
    return [
      '[EFT-INVITE task=' + taskId + ' revision=' + String(revision) + ' expiresAt=' + String(expiresAt) + '] Candidate claim invitation from the Team Lead — advisory only, NOT an assignment, and it grants NO write permission and NO execution lease.',
      'Member ' + memberId + ': official Team task ' + taskId + ' is ready and unowned: ' + excerpt,
      'If you are willing to take it, call team_orchestrate(action:"claim", taskId:"' + taskId + '", expectedRevision:' + String(revision)
        + ') before the invitation window expires (~' + Math.round(INVITE_WINDOW_MS / 1000) + 's). To decline without penalty, call the same action with decline:true and a note. Silence simply lets the window expire; it does not block advance or other members.',
      'Do not edit files or run write tools in this invitation turn: a successful claim receives the formal brief and write lease in a separate execution session.',
    ].join('\n')
  }

  /** Reuse an existing live, idle claim/invitation session for this member (it already has no write right). */
  async function findInviteSession(state, { memberId, role, boardById }) {
    const candidates = []
    const prefer = state.pool?.members?.[memberId]?.lastSessionId
    if (typeof prefer === 'string' && prefer !== '') candidates.push(prefer)
    for (const [sid, m] of Object.entries(state.members ?? {})) {
      if (!m || m.memberId !== memberId || m.role !== role || m.claimOnly !== true || m.cancelled === true) continue
      if (!candidates.includes(sid)) candidates.push(sid)
    }
    for (const sid of candidates) {
      const record = state.members?.[sid]
      // Only a claim/invitation-only session is reusable for invitations; an execution session keeps its own semantics.
      if (!record || record.role !== role || record.claimOnly !== true || record.cancelled === true) continue
      if (activeLeasesForSession(state, sid, { boardById }).length > 0) continue
      let agent
      try { agent = ctx.agents?.get?.(sid) } catch { agent = undefined }
      if (!agent || agent.status !== 'idle') continue
      let events
      try { events = await agent.session.readEvents(0) } catch { continue }
      if (!Array.isArray(events)) continue
      if (!evaluateSessionIdle(events, { status: agent.status }).ok) continue
      return sid
    }
    return undefined
  }

  /** Fresh invitation session: registered as claimOnly (no execution lease, write guard always refuses it). */
  async function spawnInviteSession({ rootAgent, rootSessionId, rootPath, taskId, role, memberId }) {
    const routeChoice = routeForTask(rootSessionId, rootPath, role, {})
    const modelOpts = routeChoice
      ? { provider: routeChoice.provider, model: routeChoice.model }
      : await resolveModelOptionsAsync(rootAgent)
    if (!modelOpts) return { ok: false, reason: 'could not resolve provider/model for the invitation session (select a model on the Lead session first or configure modelPool)' }
    const child = randomUUID()
    const roleRes = ledgerStore.commit(rootSessionId, rootPath, {
      type: 'member_role', sessionId: child, role, taskId, rolePreset: presetForRole(role), memberId, claimOnly: true,
    })
    if (!roleRes.ok) return { ok: false, reason: 'could not persist the invitation session role: ' + roleRes.reason }
    roles.bySessionId.set(child, role)
    const controller = new AbortController()
    controllers.set(child, controller)
    let act
    try {
      act = await ctx.subagents.startActivation({
        provider: 'spawn',
        label: 'invite-' + role + '-' + taskId.slice(0, 16),
        parent: rootAgent,
        childId: child,
        prompt: [{ type: 'text', text: STANDBY_PROMPT }],
        agentPreset: presetForRole(role),
        agentOptions: modelOpts,
        delivery: 'caller',
        maxDepth: 2,
        signal: controller.signal,
      })
    } catch (error) {
      controllers.delete(child)
      ledgerStore.commit(rootSessionId, rootPath, { type: 'member_role', sessionId: child, restoreRecord: null })
      roles.bySessionId.delete(child)
      return { ok: false, reason: 'invitation session start failed: ' + (error instanceof Error ? error.message : String(error)) }
    }
    if (act?.result && typeof act.result.catch === 'function') act.result.catch(() => {}).finally(() => { controllers.delete(child) })
    return { ok: true, childId: child }
  }

  /**
   * M2b candidate invitations after the advance-dispatch pass: only when pullClaim is on, only for
   * ready enrolled tasks left unassigned (tasks selected by this advance are excluded), at most two
   * outstanding invitations per task, one ever per task+member. Sending never touches the board,
   * never creates a lease and never grants write rights; it only records a pool_invite audit event.
   */
  async function deliverCandidateInvites(rootAgent, rootSessionId, rootPath, { excludeTaskIds = [], onlyTaskIds } = {}) {
    const rec0 = ledgerStore.ensure(rootSessionId, rootPath)
    if (!rec0.healthy) return []
    ensurePool(rec0.state)
    if (rec0.state.pool.config.pullClaim !== true) return []
    const board0 = ctx.agentTeams.listTasks(rootAgent)
    const targets = planCandidateInvites({ boardTasks: board0, ledgerState: rec0.state, root: rootPath, excludeTaskIds })
      .filter(target => onlyTaskIds === undefined || onlyTaskIds.has(target.taskId))
    const out = []
    for (const target of targets) {
      const rec = ledgerStore.ensure(rootSessionId, rootPath)
      if (!rec.healthy) break
      const state = rec.state
      ensurePool(state)
      if (state.pool.config.pullClaim !== true) break
      if (state.pool.invites?.[target.taskId]?.[target.memberId] !== undefined) {
        out.push({ ...target, sent: false, reason: 'already invited earlier for this task' })
        continue
      }
      if (activeInvitesForTask(state, target.taskId).length >= MAX_INVITES_PER_TASK) continue
      const boardNow = ctx.agentTeams.listTasks(rootAgent)
      const boardById = new Map(boardNow.filter(t => t && t.id !== undefined).map(t => [t.id, t]))
      const taskNow = boardById.get(target.taskId)
      if (!taskNow || taskNow.status !== 'pending' || taskNow.ready !== true || taskNow.ownerId !== undefined) {
        out.push({ ...target, sent: false, reason: 'task is no longer a ready unowned pending task' })
        continue
      }
      const gate = checkTaskDispatchable({ boardTasks: boardNow, ledgerState: state, taskId: target.taskId, root: rootPath })
      if (!gate.dispatchable) {
        out.push({ ...target, sent: false, reason: gate.reason })
        continue
      }
      const member = state.pool.members?.[target.memberId]
      if (!member || member.role !== target.role || member.retired === true || memberIsBusy(state, target.memberId, boardById)) {
        out.push({ ...target, sent: false, reason: 'member is no longer idle and matching' })
        continue
      }
      const now = Date.now()
      const expiresAt = now + INVITE_WINDOW_MS
      let inviteSessionId = await findInviteSession(state, { memberId: target.memberId, role: target.role, boardById })
      let spawned = false
      if (inviteSessionId === undefined) {
        const spawn = await spawnInviteSession({ rootAgent, rootSessionId, rootPath, taskId: target.taskId, role: target.role, memberId: target.memberId })
        if (!spawn.ok) {
          out.push({ ...target, sent: false, reason: spawn.reason })
          continue
        }
        inviteSessionId = spawn.childId
        spawned = true
      }
      const controller = controllers.get(inviteSessionId) ?? new AbortController()
      controllers.set(inviteSessionId, controller)
      try {
        await deliverPrompt({ id: rootSessionId, agent: rootAgent }, inviteSessionId, buildInviteText({
          taskId: target.taskId, revision: taskNow.revision, subject: target.subject, memberId: target.memberId, expiresAt,
        }), controller)
      } catch (error) {
        if (spawned) {
          ledgerStore.commit(rootSessionId, rootPath, { type: 'member_role', sessionId: inviteSessionId, restoreRecord: null })
          roles.bySessionId.delete(inviteSessionId)
        }
        out.push({ ...target, sent: false, reason: 'invitation delivery failed: ' + (error instanceof Error ? error.message : String(error)) })
        continue
      }
      const inviteRes = ledgerStore.commit(rootSessionId, rootPath, {
        type: 'pool_invite', taskId: target.taskId, memberId: target.memberId, role: target.role, sessionId: inviteSessionId,
        boardRevision: taskNow.revision, invitedAt: now, expiresAt, subject: target.subject,
      })
      if (!inviteRes.ok) {
        out.push({ ...target, sent: true, sessionId: inviteSessionId, expiresAt, reason: 'invitation delivered but the pool_invite record could not be persisted: ' + inviteRes.reason })
        continue
      }
      out.push({ taskId: target.taskId, memberId: target.memberId, role: target.role, sessionId: inviteSessionId, expiresAt, sent: true })
    }
    return out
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
        const targetChg = taskTargetChanged(entry, b)
        if (reopened || ownerChg || targetChg) syncEvents.push({ type: 'epoch', taskId: tid, reason: reopened ? 'official-reopen' : (ownerChg ? 'official-owner-change' : 'official-target-change') })
        syncEvents.push({ type: 'board_seen', taskId: tid, status: b.status, ownerId: b.ownerId, revision: b.revision, writeScopes: b.writeScopes ?? entry.writeScopes, subjectSnapshot: b.subject, descriptionSnapshot: b.description })
      }
      if (syncEvents.length) ledgerStore.commitBatch(rootSessionId, rootPath, syncEvents)
      state = ledgerStore.ensure(rootSessionId, rootPath).state
      const slotBudget = Math.min(rawArgs.maxParallel ?? 3, rootSlotBudget(rootAgent))
      const plan = planAdvance({ boardTasks: wantedBoard, ledgerState: state, root: rootPath, maxParallel: Math.max(0, slotBudget), defaultRole: rawArgs.role ?? 'builder' })
      const results = []
      const failpoint = rawArgs.failpoint
      for (const item of plan.selected) {
        const r = await dispatchTask(rootAgent, rootSessionId, rootPath, item.taskId, item.role ?? rawArgs.role ?? 'builder', { failpoint, modelPool: rawArgs.modelPool, cooldownBaseMs: rawArgs.cooldownBaseMs, deliveryTimeoutMs: rawArgs.deliveryTimeoutMs, allowNewMember: rawArgs.autoScaleGuard === true ? false : true })
        results.push(r)
        if (failpoint) break
      }
      const invites = await deliverCandidateInvites(rootAgent, rootSessionId, rootPath, {
        excludeTaskIds: plan.selected.map(item => item.taskId),
        onlyTaskIds: filterIds,
      })
      const outLines = ['team_orchestrate advance (non-blocking, official Team board is authoritative):']
      if (recon.length) outLines.push('Reconciled prior intents: ' + JSON.stringify(recon))
      for (const r of results) {
        if (r.ok) outLines.push('- Started ' + r.taskId + ' (child ' + r.childId.slice(0, 8) + ', model ' + (ledgerStore.ensure(rootSessionId, rootPath).state.dispatches?.[r.taskId]?.modelKey ?? '?') + ', epoch ' + r.workEpoch + ', dk ' + r.dispatchKey + ')')
        else if (r.skipped) outLines.push('- Skipped(capacity) ' + r.taskId + ': ' + r.reason)
        else outLines.push('- FAILED to start ' + r.taskId + ': ' + r.reason)
      }
      for (const s of plan.skipped.slice(0, 12)) outLines.push('- Skipped ' + s.taskId + ': ' + s.reason)
      for (const inv of invites) {
        if (inv.sent === true) {
          outLines.push('- Invited ' + inv.memberId + ' for ' + inv.taskId + ' (invitation session ' + String(inv.sessionId).slice(0, 8)
            + ', expires at ' + inv.expiresAt + '; advisory only — no lease, no write grant, board unchanged)')
        } else if (inv.reason !== undefined) {
          outLines.push('- Invite skipped for ' + inv.taskId + '/' + inv.memberId + ': ' + inv.reason)
        }
      }
      return { text: outLines.join('\n'), results, plan, invites }
  }

  const auto = createAutoAdvanceController({
    debounceMs: autoDebounceMs,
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
      // M3b: rotate idle over-context members BEFORE advance so a stale session is never picked,
      // and keep the advance pass from implicitly creating members while autoScale is ON (the
      // guarded auto-scale check below is the only growth path of the background cycle).
      const autoScaleOn = normalizePoolConfig(ensurePool(recNow.state).config).autoScale === true
      if (autoScaleOn) rotateIdlePoolMembers(rootSessionId, rootPath, boardBefore, clock())
      const result = await runAdvanceCore(rootAgent, rootSessionId, rootPath, { maxParallel: 3, autoScaleGuard: autoScaleOn })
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
      if (autoScaleOn) {
        // Runs only after every existing pause point above: auto-scale never bypasses Lead
        // verification, manual acceptance, delivery reconciliation or max-attempts halts.
        const scaleBoard = ctx.agentTeams.listTasks(rootAgent).filter(t => t.status !== 'deleted')
        await runAutoScaleCycle(rootAgent, rootSessionId, rootPath, scaleBoard)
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
    description: 'Non-blocking Environment First Team orchestration on enrolled tasks only. advance launches currently ready enrolled tasks (the optional role argument applies to every selected task in this call; default builder) and returns immediately without waiting for workers to finish. Each dispatch reuses an idle same-role logical member (domainTags affinity ranks candidates) with a fresh execution session, or creates a new logical member only within the pool capacity gate. When reuseSession is on, an idle member whose last execution session is still live and idle (no open turn or unanswered tool call) gets the new brief in that same session under a turnLease write binding instead; otherwise it falls back to a fresh execution session. With pullClaim on, advance also sends at most two advisory candidate invitations (60s window, per task+member dedupe, no write grant) to idle matching pool members for ready tasks this advance did not dispatch; advance dispatch always has priority. status reports task/credential/dispatch state plus the member pool and scheduling baseline metrics. retry interrupts the old worker, advances workEpoch, and spawns a fresh worker session. cancel revokes a dispatch lease and interrupts the worker. set_pool_config toggles the four independent feature switches (default all false). claim is a member-only action, disabled while pullClaim is false: with pullClaim on, a non-root member may accept an unowned pending task at its expectedRevision (official reassign CAS + pool_reservation + a separate fresh execution session that receives the formal brief) or decline with a note that never changes the board. The claiming session itself gets no write lease. reconcile is a Lead-only recovery action for unreconciled claim reservations (reserving/reconciling/frozen/awaiting-replan): it reads the latest official getTask snapshot, writes the formal lease only when the official owner/revision/plan still confirm the claim, keeps unknown or third-party-owned states frozen, and releases locally only after an official rollback reassign advances revision and a confirmation re-read matches. Management actions (advance, reconcile, retry, cancel, set_auto, set_pool_config) are restricted to the Team Lead; members may only call status and claim. Only official Team tasks track lifecycle.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['advance', 'reconcile', 'status', 'retry', 'cancel', 'set_auto', 'set_pool_config', 'claim'], description: 'Orchestration action. set_auto toggles optional background auto-advance (default off). set_pool_config toggles the independent member-pool switches. claim (members only, requires pullClaim:true) accepts or declines an unowned pending task at expectedRevision. reconcile (Lead only) recovers unreconciled claim reservations from the latest official snapshot, optionally for one taskId.' },
        enabled: { type: 'boolean', description: 'For set_auto: true enables background auto-advance (with budget/stop guards), false disables it.' },
        reuseSession: { type: 'boolean', description: 'For set_pool_config (default false): enable same-session context reuse for logical members. Only idle members whose last session is live/idle with no open turn or unanswered tool call are reused; reused sessions are turnLease-bound for writes and require a tagged first-line report. Real-host behavior still awaits the P0-reuse probe, so this stays off by default.' },
        pullClaim: { type: 'boolean', description: 'For set_pool_config (default false): enable controlled member pull-claim/decline invitations (M2).' },
        peerCoord: { type: 'boolean', description: 'For set_pool_config (default false): enable controlled peer coordination messages (M3a).' },
        autoScale: { type: 'boolean', description: 'For set_pool_config (default false): enable budgeted automatic pool scaling (M3b).' },
        wallClockMs: { type: 'number', description: 'For set_auto: global wall-clock budget in ms (default 1800000, max 7200000).' },
        maxAttempts: { type: 'number', description: 'For set_auto: per-task max dispatch attempts before pausing for Lead (default 2, max 5).' },
        taskIds: { type: 'array', items: { type: 'string' }, description: 'Optional subset of task ids (for advance/retry/cancel).' },
        role: { type: 'string', enum: ['builder', 'scout', 'critic'], description: 'Member role for advance/retry (default builder).' },
        maxParallel: { type: 'number', description: 'Max simultaneously orchestrated tasks per advance (default 3, capped by host root budget).' },
        note: { type: 'string', description: 'Retry reason and context summary; for claim decline: optional mismatch note for the Lead.' },
        taskId: { type: 'string', description: 'For claim: the official task id to accept or decline. For reconcile: optional single task id to reconcile (defaults to every unreconciled reservation).' },
        expectedRevision: { type: 'number', description: 'For claim (required): the official board revision the member saw; the reassign uses it as its CAS precondition.' },
        decline: { type: 'boolean', description: 'For claim: true records a no-penalty mismatch note instead of accepting the task; the board and leases stay unchanged.' },
        sessionId: { type: 'string', description: 'For claim: not accepted; the claimant is always exec.agent.session.id. Passing another session id is refused.' },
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
      const action = String(rawArgs?.action ?? '')
      const rootAgent = resolveRootAgent(ctx, agent)
      if (rootAgent === undefined) {
        // Never fall back to the caller: an unresolved member must not be treated as the Lead.
        return { text: 'team_orchestrate could not resolve the Team Lead (root session) for this caller (fail-closed); refusing to ' + (action === 'status' ? 'read the team state.' : 'act.') }
      }
      const isRoot = agent.id === rootAgent.id
      if (isRoot && action === 'claim') {
        return { text: 'team_orchestrate action "claim" is for non-root members only: the Team Lead assigns work via advance and cannot claim tasks.' }
      }
      if (!isRoot && action !== 'status' && action !== 'claim') {
        return { text: 'team_orchestrate action "' + action + '" is restricted to the Team Lead. Members may only call action "status" or "claim".' }
      }
      const rootSessionId = String(rootAgent.session.id)
      let rootPath = workspaceRootSync(rootAgent)
      // Member status stays read-only: do not create workspace directories or mutate the role registry for it.
      if (isRoot) {
        try { if (ctx.workingDirectory?.ensure) rootPath = await ctx.workingDirectory.ensure(rootAgent, exec.signal) } catch {}
      }
      const rec = ledgerStore.ensure(rootSessionId, rootPath)
      if (!rec.healthy) return { text: 'Ledger unhealthy (fail-closed): ' + rec.lastError }
      if (isRoot) roles.loadRootMembers(rootSessionId, rootPath)
      const filterIds = Array.isArray(rawArgs.taskIds) ? new Set(rawArgs.taskIds.map(String)) : undefined
      const boardTasks = ctx.agentTeams.listTasks(rootAgent)
      const wantedBoard = filterIds ? boardTasks.filter(t => filterIds.has(t.id)) : boardTasks

      try {
        if (rawArgs.action === 'claim') {
          return await handleClaim(rootAgent, rootSessionId, rootPath, agent, rawArgs)
        }
        if (rawArgs.action === 'reconcile') {
          const r = await reconcileReservations(rootAgent, rootSessionId, rootPath, rawArgs)
          return { text: r.text }
        }
        if (rawArgs.action === 'set_pool_config') {
          const patch = {}
          for (const key of POOL_CONFIG_KEYS) if (typeof rawArgs[key] === 'boolean') patch[key] = rawArgs[key]
          if (Object.keys(patch).length === 0) {
            return { text: 'Pool config unchanged (pass boolean reuseSession/pullClaim/peerCoord/autoScale to change). Current: ' + formatPoolConfig(normalizePoolConfig(ensurePool(rec.state).config)) }
          }
          const res = ledgerStore.commit(rootSessionId, rootPath, { type: 'pool_config', ...patch })
          if (!res.ok) return { text: 'set_pool_config NOT saved (fail-closed; ledger unchanged): ' + res.reason }
          const config = normalizePoolConfig(ensurePool(res.rec.state).config)
          // Turning autoScale off clears only ephemeral guard state (cooldown/reminders); it never
          // revokes an in-flight lease or un-retires a rotated member.
          if (config.autoScale !== true) autoScaleRuntime.delete(rootSessionId)
          const notes = ['Pool config updated: ' + formatPoolConfig(config)]
          if (config.reuseSession) notes.push('Note: reuseSession is ON. An idle member whose last execution session is live and idle (no open turn, no unanswered tool call) receives the new brief in that same session under a turnLease write binding; otherwise the dispatch falls back to a fresh execution session. The real-host event/batch contract is still pending the P0-reuse probe, so keep this switch off until that probe passes.')
          notes.push('Switches are independent; disabling one never revokes an in-flight lease or drops a pending reconciliation.')
          return { text: notes.join('\n') }
        }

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
            let stopFailure
            if (prev?.sessionId) {
              roles.bySessionId.delete(prev.sessionId)
              ledgerStore.commit(rootSessionId, rootPath, { type: 'member_role', sessionId: prev.sessionId, role: prev.role ?? 'builder', taskId, cancelled: true, ...(prev.memberId !== undefined ? { memberId: prev.memberId } : {}) })
              try {
                ctx.subagents.interrupt(prev.sessionId, { kind: 'ancestor', agent: rootAgent })
              } catch (error) {
                stopFailure = error instanceof Error ? error.message : String(error)
                oldStopped = false
                ctx.logger?.warn?.('team_orchestrate retry: failed to interrupt worker session ' + prev.sessionId + ': ' + stopFailure)
              }
              try {
                const oldAgent = ctx.agents.get(prev.sessionId)
                if (oldAgent?.whenIdle) await Promise.race([oldAgent.whenIdle(), new Promise(r => setTimeout(r, 4000))])
                const st = oldAgent?.status
                if (stopFailure === undefined) oldStopped = st === undefined || st !== 'running'
              } catch { oldStopped = false }
            }
            ledgerStore.commit(rootSessionId, rootPath, { type: 'epoch', taskId, reason: 'orchestrate-retry', note: rawArgs.note ?? prev?.lastSummary ?? '' })
            if (!oldStopped) {
              ledgerStore.commit(rootSessionId, rootPath, { type: 'dispatch_lease', taskId, status: 'reconciliation_required' })
              lines.push(taskId + ': ' + (stopFailure !== undefined ? 'old worker interrupt failed: ' + stopFailure : 'old worker did not confirm stop within timeout') + '; marked reconciliation_required (no new worker spawned).')
              continue
            }
            // Retry always gets a fresh execution session: the old worker was force-interrupted and the
            // epoch advanced, so its context/turn must not be re-authorized for the retried attempt.
            const r = await dispatchTask(rootAgent, rootSessionId, rootPath, taskId, rawArgs.role ?? prev?.role ?? 'builder', { failpoint, modelPool: rawArgs.modelPool, cooldownBaseMs: rawArgs.cooldownBaseMs, deliveryTimeoutMs: rawArgs.deliveryTimeoutMs, freshSession: true })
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
            let interruptFailure
            if (d.sessionId) {
              try {
                ctx.subagents.interrupt(d.sessionId, { kind: 'ancestor', agent: rootAgent })
              } catch (error) {
                interruptFailure = error instanceof Error ? error.message : String(error)
                ctx.logger?.warn?.('team_orchestrate cancel: failed to interrupt worker session ' + d.sessionId + ': ' + interruptFailure)
              }
              ledgerStore.commit(rootSessionId, rootPath, { type: 'member_role', sessionId: d.sessionId, role: d.role ?? 'builder', taskId, cancelled: true, ...(d.memberId !== undefined ? { memberId: d.memberId } : {}) })
              roles.bySessionId.delete(d.sessionId)
            }
            lines.push(taskId + (interruptFailure !== undefined
              ? ': lease cancelled; worker interrupt failed: ' + interruptFailure + ' (official task board status unchanged).'
              : ': lease cancelled and worker interrupted (official task board status unchanged).'))
          }
          return { text: lines.join('\n') }
        }

        const curRec = ledgerStore.ensure(rootSessionId, rootPath)
        const lines = ['team_orchestrate status (root ' + rootSessionId.slice(0, 8) + '):', 'Model pool: ' + (curRec.state.routePool?.length ? curRec.state.routePool.map(m => m.provider + '/' + m.model + '[' + m.strengths.join('/') + ']').join(', ') : 'default (single model)')]
        const poolNow = ensurePool(curRec.state)
        const boardAll = ctx.agentTeams.listTasks(rootAgent)
        const boardById = new Map(boardAll.map(t => [t.id, t]))
        const memberSummary = Object.values(poolNow.members).map(m => m.id + '[' + m.role + ', '
          + (m.retired === true ? 'retired' : (memberIsBusy(curRec.state, m.id, boardById) ? 'busy' : 'idle'))
          + (m.domainTags?.length ? ', tags ' + m.domainTags.join('/') : '') + ']').join(', ')
        lines.push('Logical member pool (' + activePoolMemberCount(curRec.state) + ' active, soft limit ' + POOL_SOFT_LIMIT + '): ' + (memberSummary || 'empty'))
        lines.push('Pool switches: ' + formatPoolConfig(poolNow.config))
        const ids = Object.keys(curRec.state.tasks)
        if (ids.length === 0) lines.push('No enrolled tasks. Use team_acceptance(action:"plan") first — advance never dispatches unenrolled tasks.')
        for (const id of ids) {
          const b = ctx.agentTeams.listTasks(rootAgent).find(t => t.id === id)
          const d = curRec.state.dispatches[id]
          lines.push('')
          lines.push('Task ' + id + ' [' + (b?.status ?? 'not-on-board') + '] role=' + (d?.role ?? 'n/a') + ' dispatch=' + (d ? d.status + ' (attempt ' + d.attempt + ')' : 'none'))
          lines.push(formatTaskVerification(curRec.state.tasks[id], evaluateTaskAcceptance(curRec.state, id, { root: rootPath })))
        }
        lines.push('')
        lines.push('Scheduling baseline: ' + formatPoolMetrics(collectPoolMetrics(curRec.state, { boardTasks: boardAll, now: Date.now() })))
        return { text: lines.join('\n') }
      } catch (error) {
        return { text: 'team_orchestrate ' + rawArgs.action + ' halted: ' + (error instanceof Error ? error.message : String(error)) + '\nNote: official board and persisted ledger retain state committed before the failure; re-run status or advance to reconcile.' }
      }
    },
  }
}
