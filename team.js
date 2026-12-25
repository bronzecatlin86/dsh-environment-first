import { randomUUID } from 'node:crypto'

import {
  collectTeamIssues,
  formatLeadSituationalPanel,
  formatTeamGuardMessage,
  leadToolDenial,
  LEAD_RESTRICT_DENY,
  LEAD_ROLE_ANCHOR,
  shouldAutoEnableTeam,
  shouldAutoEnableTeamOnPresetSelection,
  TEAM_PROTOCOL,
} from './lib/team.js'
import { effectiveScopes, observeOfficialTaskEvent, sharedLedgerStore, taskTargetChanged } from './lib/ledger.js'
import { checkCompleteGuard, checkWriteGuard, evaluateTaskAcceptance, workspaceFingerprint } from './lib/acceptance.js'
import { approvalPolicyFor } from './lib/approval.js'
import { createTeamAcceptanceTool } from './lib/acceptance-tool.js'
import { createTeamOrchestrateTool } from './lib/orchestrate-tool.js'
import {
  checkTurnLeaseWriteGuard, createTurnLeaseTracker, extractLatestReportText, handleTurnLeaseEvent,
  isReusedSession, rebuildTurnLeaseTracker, turnLeaseInfo, validateMemberReport,
} from './lib/dispatch.js'
import { classifyRouteFailure } from './lib/routing.js'
import { createRoleRegistry, isReadOnlyRole, READ_ONLY_ALLOW, ROLE_PERSONAS } from './lib/roles.js'
import { createPeerCoordGuard, createPeerTurnTracker } from './lib/peer-coord.js'
import { rememberRootSession, resolveRootAgent } from './lib/root-identity.js'

export const name = 'environment-first-team'
export const inject = ['agentTeams', 'subagents', 'agents', 'systemPrompt', 'tools', 'workingDirectory']

const GUARD_SECTION = 'team:environment-first'
const GUARD_SECTION_RETIREMENT = 'The Environment First Team protocol is no longer available.'
const GUARDED_TOOLS = ['team_task_update', 'write', 'edit', 'apply_patch', 'environment_scaffold']

export function apply(ctx) {
  const roots = new Set()
  const turns = new Map()
  // Per reused-member-session turnLease state (in-memory; rebuilt from session events on cold start).
  const turnTrackers = new Map()
  const remindedTaskSignatures = new Map()
  const roleOverlayApplied = new WeakSet()
  const leadRestrictDisposers = new Map()
  const ledgerStore = sharedLedgerStore(ctx.logger)
  const peerTurns = createPeerTurnTracker()
  const peerCoord = createPeerCoordGuard({
    ctx,
    ledgerStore,
    rootOf: agent => rootAgentOf(agent),
    rootPathOf: agent => workspaceRootSync(agent),
    turnOf: sessionId => peerTurns.turnOf(sessionId),
  })
  const roles = createRoleRegistry({ ledgerStore, ctx, peerCoord })

  // Hide site-work tool schemas from root Lead in Team mode (execution guard is the hard boundary).
  // Idempotent per agent instance; lifted as soon as Team turns off, or the agent/plugin disposes.
  function reconcileLeadPolicy(agent) {
    if (agent === undefined || agent === null) return
    const shouldRestrict = isRoot(agent) && enabled(agent)
    const existing = leadRestrictDisposers.get(agent)
    if (shouldRestrict && existing === undefined) {
      const restrict = agent.ctx?.tools?.restrict
      if (typeof restrict === 'function') {
        try {
          const dispose = restrict.call(agent.ctx.tools, { deny: [...LEAD_RESTRICT_DENY] })
          leadRestrictDisposers.set(agent, typeof dispose === 'function' ? dispose : () => {})
        } catch (error) {
          ctx.logger?.warn?.('environment-first Lead tool schema restriction failed (execution guard still active): ' + (error instanceof Error ? error.message : String(error)))
        }
      }
    } else if (!shouldRestrict && existing !== undefined) {
      leadRestrictDisposers.delete(agent)
      try { existing() } catch {}
    }
  }

  function reconcileAllLeadPolicies() {
    for (const agent of ctx.agents?.list?.() ?? []) reconcileLeadPolicy(agent)
  }

  function disposeLeadPolicies() {
    for (const [agent, dispose] of leadRestrictDisposers) {
      try { dispose() } catch {}
      leadRestrictDisposers.delete(agent)
    }
  }

  function rootAgentOf(agent) {
    return resolveRootAgent(ctx, agent) ?? agent
  }

  function workspaceRootSync(rootAgent) {
    const current = ctx.workingDirectory?.get?.(rootAgent?.session)
    if (typeof current === 'string' && current !== '') return current
    const cwd = rootAgent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : (ctx.workingDirectory?.defaultDirectory ?? process.cwd())
  }

  function stateFor(sessionId) {
    let state = turns.get(sessionId)
    if (state === undefined) {
      state = { turn: undefined, touched: new Set(), remindedTurn: undefined }
      turns.set(sessionId, state)
    }
    return state
  }

  function memberRootSessionId(session) {
    const parentId = session?.header?.parentSession
    if (parentId === undefined) return undefined
    try {
      const live = ctx.agents?.get?.(session.id)
      return String(resolveRootAgent(ctx, live ?? { session, id: session.id })?.session?.id ?? parentId)
    } catch { return String(parentId) }
  }

  /** Feed every member session event into the turnLease tracker; only reuse-bound sessions are tracked. */
  function trackMemberTurnEvent(session, event) {
    if (session?.header?.parentSession === undefined) return
    try {
      const rootId = memberRootSessionId(session)
      if (rootId === undefined) return
      const rec = ledgerStore.peek(rootId)
      if (!rec?.healthy || !isReusedSession(rec.state, session.id)) return
      let tracker = turnTrackers.get(session.id)
      if (tracker === undefined) {
        tracker = createTurnLeaseTracker()
        turnTrackers.set(session.id, tracker)
      }
      const info = turnLeaseInfo(rec.state, session.id)
      handleTurnLeaseEvent(tracker, event, { lease: info.lease })
    } catch (error) {
      ctx.logger?.warn?.('environment-first turnLease tracking skipped for session ' + String(session?.id) + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  /** Cold recovery: replay committed session events; anything not reconstructable stays denied. */
  async function recoverMemberTurnTracker(agent) {
    const session = agent?.session
    if (session === undefined || session.header?.parentSession === undefined) return
    try {
      const rootId = memberRootSessionId(session)
      if (rootId === undefined) return
      const rec = ledgerStore.peek(rootId)
      if (!rec?.healthy || !isReusedSession(rec.state, session.id)) return
      if (typeof session.readEvents !== 'function') return
      const events = await session.readEvents(0)
      const info = turnLeaseInfo(rec.state, session.id)
      const recovered = rebuildTurnLeaseTracker(events, { lease: info.lease })
      const existing = turnTrackers.get(session.id)
      if (existing === undefined) {
        turnTrackers.set(session.id, recovered)
        return
      }
      // Keep already-observed live state; only fill in the turns/calls the snapshot contributes.
      for (const [turn, entry] of recovered.turns) if (!existing.turns.has(turn)) existing.turns.set(turn, entry)
      for (const [callId, binding] of recovered.calls) if (!existing.calls.has(callId)) existing.calls.set(callId, binding)
    } catch (error) {
      ctx.logger?.warn?.('environment-first turnLease recovery skipped for session ' + String(session?.id) + ': ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  function enabled(agent) {
    try { return ctx.agentTeams.isEnabled(agent) === true } catch { return false }
  }

  function isRoot(agent) {
    try { return ctx.subagents.rootOf(agent) === agent } catch { return false }
  }

  function applyRoleOverlay(agent) {
    if (agent === undefined || agent === null || roleOverlayApplied.has(agent)) return
    let role
    try { role = roles.roleOf(agent) } catch (error) {
      ctx.logger?.warn?.('environment-first role lookup failed: ' + (error instanceof Error ? error.message : String(error)))
      return
    }
    if (!isReadOnlyRole(role)) return
    const persona = ROLE_PERSONAS[role]
    if (persona === undefined) return
    try {
      if (typeof agent.ctx?.tools?.restrict === 'function') {
        agent.ctx.tools.restrict({ allow: [...READ_ONLY_ALLOW] })
      }
    } catch (error) {
      ctx.logger?.warn?.('environment-first role tool restriction failed for ' + role + ': ' + (error instanceof Error ? error.message : String(error)))
    }
    try {
      if (typeof agent.ctx?.systemPrompt?.section === 'function') {
        agent.ctx.systemPrompt.section({
          name: 'environment-first-role',
          order: (ctx.systemPrompt.getSectionOrder?.('TEAM_POLICY') ?? 600) + 50,
          text: persona,
        })
      }
    } catch (error) {
      ctx.logger?.warn?.('environment-first role persona injection failed for ' + role + ': ' + (error instanceof Error ? error.message : String(error)))
    }
    roleOverlayApplied.add(agent)
  }

  async function enableForNewRoot(agent, source, signal) {
    const session = agent.session
    const origin = session?.header?.origin
    if (origin === 'subagent') return
    roots.add(session.id)
    rememberRootSession(agent)
    if (source !== 'startup') return
    if (enabled(agent)) return
    let events = []
    if (session.seq > session.inheritedEventCount) {
      events = await session.readEvents(session.inheritedEventCount)
    }
    if (!shouldAutoEnableTeam({ source, origin, enabled: false, events })) return
    await ctx.agentTeams.setEnabled(agent, true, signal)
    reconcileLeadPolicy(agent)
  }

  async function enableForPresetSelection(agent, session, signal) {
    const origin = session?.header?.origin
    if (origin === 'subagent') return
    if (enabled(agent) || signal?.aborted) return
    const readOwned = async () => session.seq > session.inheritedEventCount
      ? await session.readEvents(session.inheritedEventCount)
      : []
    let events = await readOwned()
    if (!shouldAutoEnableTeamOnPresetSelection({ origin, enabled: false, events })) return
    // Re-read after the first await: the user may have switched preset again or disabled Team meanwhile.
    events = await readOwned()
    if (signal?.aborted || enabled(agent)) return
    if (!shouldAutoEnableTeamOnPresetSelection({ origin, enabled: false, events })) return
    roots.add(session.id)
    rememberRootSession(agent)
    await ctx.agentTeams.setEnabled(agent, true, signal)
    reconcileLeadPolicy(agent)
  }

  async function captureAssistantSummary(session, parentId) {
    try {
      const rootId = String(parentId)
      const rec = ledgerStore.peek(rootId)
      if (!rec || !rec.healthy) return
      const dispatch = Object.values(rec.state.dispatches ?? {}).find(d => d.sessionId === session.id && !['cancelled', 'superseded', 'done'].includes(d.status))
      if (!dispatch) return
      const entry = rec.state.tasks?.[dispatch.taskId]
      if (entry === undefined) return
      if (typeof entry.lastSummaryAt === 'number' && entry.lastSummaryAt >= (dispatch.startedAt ?? 0)) return
      let events
      try { events = await session.readEvents?.(0) ?? [] } catch { return }
      const found = extractLatestReportText(events, { afterTime: dispatch.startedAt })
      if (!found) return
      const latest = ledgerStore.peek(rootId)
      if (!latest || !latest.healthy) return
      const cur = latest.state.dispatches?.[dispatch.taskId]
      if (!cur || cur.sessionId !== session.id || ['cancelled', 'superseded', 'done'].includes(cur.status)) return
      if (typeof entry.lastSummaryAt === 'number' && entry.lastSummaryAt >= (dispatch.startedAt ?? 0)) return
      // Reused-session reports must carry the exact first-line tag of the current non-terminal lease;
      // untagged or mismatched text is never attributed by session guessing and never advances state.
      const report = validateMemberReport(latest.state, session.id, found.text)
      if (!report.ok) {
        ctx.logger?.warn?.('environment-first report capture ignored for reused member session ' + String(session.id).slice(0, 12) + ': ' + report.reason)
        return
      }
      ledgerStore.commitBatch(rootId, latest.rootPath, [
        { type: 'last_summary', taskId: dispatch.taskId, text: found.text.slice(0, 2500), source: found.source },
        { type: 'last_summary_meta', taskId: dispatch.taskId, summaryEpoch: report.lease !== undefined ? report.lease.workEpoch : entry.workEpoch },
      ])
    } catch {}
  }

  function recordEvent(session, event) {
    if (session === undefined || session === null) return
    // Member turns are not root-tracked below, so the peer-coordination turn
    // budget reads its own boundary stream for every session.
    peerTurns.observe(session.id, event)
    trackMemberTurnEvent(session, event)
    if (event.type === 'agent-preset/selected' && event.data?.agentPreset === 'environment-first-team') {
      const agent = ctx.agents?.get?.(session.id)
      if (agent !== undefined) {
        queueMicrotask(() => {
          void enableForPresetSelection(agent, session).catch(error => {
            ctx.logger?.warn?.('environment-first team auto-enable after preset selection failed: '
              + (error instanceof Error ? error.message : String(error)))
          })
        })
      }
    }
    if (event.type === 'team/mode' && event.data?.enabled === true) {
      roots.add(session.id)
      rememberRootSession(ctx.agents.get?.(session.id))
    }
    if (event.type === 'turn/end' && session.header?.parentSession !== undefined) {
      void captureAssistantSummary(session, session.header.parentSession)
    }
    // Track route health for model cooldowns from orchestrated worker session outcomes
    if (event.type === 'assistant/attempt' || event.type === 'turn/end' || event.type === 'assistant/message') {
      const parentId = session.header?.parentSession
      if (parentId !== undefined) {
        const recH = ledgerStore.peek(String(parentId))
        if (recH && recH.healthy) {
          const activeLease = Object.values(recH.state.dispatches ?? {}).find(d => d.sessionId === session.id && !['cancelled', 'superseded', 'done'].includes(d.status))
          if (activeLease?.modelKey) {
            const raw = JSON.stringify(event.data ?? {})
            let signal = 'success'
            if (event.type === 'turn/end') {
              signal = event.data?.reason?.kind === 'error' ? classifyRouteFailure(String(event.data?.reason?.error?.message ?? raw)) : 'success'
            } else if (event.type === 'assistant/attempt') {
              // Only classify if it contains an error finish chunk and not just a successful message
              if (/\"kind\":\"error\"|"kind":s*"error"/.test(raw) || raw.includes('429') || raw.includes('overloaded') || raw.includes('NO_ADAPTER')) {
                signal = classifyRouteFailure(raw)
                if (signal === 'other') signal = undefined
              } else signal = undefined
            } else if (event.type === 'assistant/message') {
              signal = 'success'
            }
            if (signal === 'overload') {
              ledgerStore.commit(String(parentId), undefined, { type: 'route_health', key: activeLease.modelKey, overload: true, baseCooldownMs: activeLease.cooldownBaseMs ?? 30_000 })
            } else if (signal === 'success' && (recH.state.routes?.[activeLease.modelKey]?.failures ?? 0) > 0) {
              ledgerStore.commit(String(parentId), undefined, { type: 'route_health', key: activeLease.modelKey, reset: true })
            }
          }
        }
      }
    }
    if (event.type === 'tool/call' && event.data?.name === 'send_message') {
      const parentId = session.header?.parentSession
      if (parentId !== undefined) {
        const rootSessionId = String(resolveRootAgent(ctx, ctx.agents.get(session.id) ?? { session, id: session.id })?.session?.id ?? parentId)
        const recR = ledgerStore.peek(rootSessionId) ?? ledgerStore.peek(String(parentId))
        if (recR && recR.healthy) {
          const rawArgs = event.data?.arguments
          let msgText = ''
          try { const p = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs; msgText = typeof p?.message === 'string' ? p.message : '' } catch {}
          const ownerRootId = String(recR.state.rootSessionId)
          const memberTaskId = Object.keys(recR.state.dispatches ?? {}).find(tid => recR.state.dispatches[tid]?.sessionId === session.id && !['cancelled', 'superseded'].includes(recR.state.dispatches[tid]?.status))
          if (msgText && memberTaskId !== undefined && recR.state.tasks[memberTaskId]) {
            const report = validateMemberReport(recR.state, session.id, msgText)
            if (!report.ok) {
              ctx.logger?.warn?.('environment-first report capture ignored for reused member session ' + String(session.id).slice(0, 12) + ': ' + report.reason)
            } else {
              ledgerStore.commitBatch(ownerRootId, recR.rootPath, [
                { type: 'last_summary', taskId: memberTaskId, text: msgText.slice(0, 2500), source: 'send_message' },
                { type: 'last_summary_meta', taskId: memberTaskId, summaryEpoch: report.lease !== undefined ? report.lease.workEpoch : recR.state.tasks[memberTaskId].workEpoch },
              ])
            }
          }
        }
      }
    }
    if (!roots.has(session.id)) return
    if (event.type === 'team/task') {
      const task = event.data?.task
      const id = task?.id
      if (id !== undefined) {
        stateFor(session.id).touched.add(id)
        const rec = ledgerStore.peek(String(session.id))
        if (rec !== undefined && rec.healthy && rec.state.tasks[id] !== undefined) {
          const temp = structuredClone(rec.state)
          if (observeOfficialTaskEvent(temp, task)) {
            ledgerStore.commit(String(session.id), undefined, { type: 'epoch', taskId: id, reason: 'official-state-change' })
          }
          ledgerStore.commit(String(session.id), undefined, { type: 'board_seen', taskId: id, status: task.status, ownerId: task.ownerId, revision: task.revision, writeScopes: task.writeScopes, subjectSnapshot: task.subject, descriptionSnapshot: task.description })
        }
      }
      return
    }
    if (event.type === 'turn/start') {
      const state = stateFor(session.id)
      state.turn = event.data?.turn
      state.touched = new Set()
      state.remindedTurn = undefined
      return
    }
    if (event.type === 'turn/end') turns.delete(session.id)
  }

  async function handleStop({ agent, turn, signal }) {
    if (agent === undefined || agent === null) return
    if (signal?.aborted || !isRoot(agent) || !enabled(agent)) return
    const state = stateFor(agent.session.id)
    if (state.remindedTurn === turn) return
    const touched = state.turn === turn || state.turn === undefined ? state.touched : new Set()
    const tasks = ctx.agentTeams.listTasks(agent)
    const rec = ledgerStore.peek(String(agent.session.id))
    const credentialNotes = []
    if (rec !== undefined && !rec.healthy) {
      credentialNotes.push('the EFT verification ledger is unhealthy/unreadable (fail-closed) — inspect or reset .dsh/team-ledger')
    } else if (rec !== undefined) {
      const root = workspaceRootSync(agent)
      const noteOnce = (id, signature, text) => {
        const key = String(agent.session.id) + '\u0000' + String(id)
        if (remindedTaskSignatures.get(key) === signature) return
        remindedTaskSignatures.set(key, signature)
        credentialNotes.push(text)
      }
      for (const id of new Set([...touched, ...Object.keys(rec.state.dispatches ?? {})])) {
        const board = tasks.find(t => t.id === id)
        const entry = rec.state.tasks[id]
        if (entry === undefined) continue
        if (board?.status === 'completed') {
          const completedVerdict = evaluateTaskAcceptance(rec.state, id, { root })
          if (!completedVerdict.ok) {
            noteOnce(id, 'completed-stale:' + entry.workEpoch + ':' + (entry.seenRevision ?? '') + ':' + String(completedVerdict.workspaceHash ?? ''),
              'completed task ' + id + ' has stale/missing EFT acceptance credentials — reopen or re-verify it')
          }
          continue
        }
        if (board?.status !== 'in_progress') continue
        const ownerRunning = (() => { try { return board.ownerId ? ctx.agents.get(board.ownerId)?.status === 'running' : false } catch { return false } })()
        if (ownerRunning) continue
        const verdict = evaluateTaskAcceptance(rec.state, id, { root })
        const d = rec.state.dispatches?.[id]
        const hasActiveLease = Boolean(d && !['done', 'cancelled', 'superseded'].includes(d.status))
        if (verdict.ok) {
          noteOnce(id, 'valid:' + entry.workEpoch + ':' + String(verdict.workspaceHash ?? ''),
            'task ' + id + ' has valid credentials but is still in_progress — run team_task_update(action:"complete", task_id:"' + id + '") or account for it')
        } else if (entry.mode === 'machine' && entry.lastSummaryEpoch === entry.workEpoch && entry.lastSummary && (touched.has(id) || hasActiveLease)) {
          noteOnce(id, 'reported:' + entry.workEpoch + ':' + (entry.lastSummaryAt ?? '') + ':' + String(entry.lastSummary).length,
            'task ' + id + ' reported results and awaits Lead verification — run verify_environment({ taskId: "' + id + '" }) in your turn, then team_task_update(action:"complete", task_id:"' + id + '") (or reopen/state why)')
        } else if (touched.has(id)) {
          noteOnce(id, 'idle:' + entry.workEpoch + ':' + (entry.updatedAt ?? '') + ':' + (entry.seenRevision ?? ''),
            'task ' + id + ' is in_progress and its owner is idle — assign, message, or account for the next step')
        }
      }
    }
    const activeLeaseIds = new Set()
    for (const [tid, d] of Object.entries(rec?.state?.dispatches ?? {})) {
      if (['intent', 'acked', 'running', 'delivery_unknown'].includes(d.status)) activeLeaseIds.add(tid)
    }
    const issues = [...collectTeamIssues({
      tasks, touchedIds: new Set([...touched].filter(id => !activeLeaseIds.has(id))), rootId: agent.id, statusOf: id => ctx.agents.get(id)?.status,
    }), ...credentialNotes]
    if (issues.length === 0) return
    state.remindedTurn = turn
    agent.steer({
      role: 'user', id: randomUUID(),
      content: [{ type: 'text', text: formatTeamGuardMessage(issues) }],
      source: { kind: 'environment-first-team-guard' },
    })
  }

  ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (agent === undefined || agent === null) return
    await enableForNewRoot(agent, source, signal)
    const rootAgent = rootAgentOf(agent)
    roles.loadRootMembers(String(rootAgent?.session?.id), undefined)
    await recoverMemberTurnTracker(agent)
    applyRoleOverlay(agent)
    reconcileLeadPolicy(agent)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent === undefined || agent === null) return
    const disposeRestrict = leadRestrictDisposers.get(agent)
    leadRestrictDisposers.delete(agent)
    if (disposeRestrict !== undefined) {
      try { disposeRestrict() } catch {}
    }
    roots.delete(agent.session.id)
    turns.delete(agent.session.id)
    turnTrackers.delete(agent.session.id)
    peerTurns.forget(agent.session.id)
    peerCoord.forgetSession(String(agent.session.id))
    const prefix = String(agent.session.id) + '\u0000'
    for (const key of [...remindedTaskSignatures.keys()]) {
      if (key.startsWith(prefix)) remindedTaskSignatures.delete(key)
    }
  })

  let orchToolRef
  ctx.on('session/event', (session, event) => {
    recordEvent(session, event)
    if (event.type === 'team/mode') {
      reconcileAllLeadPolicies()
    }
    if (event.type === 'turn/end' || (event.type === 'team/task' && event.data?.task?.status === 'completed')) {
      const rootSessionId = session.header?.parentSession ? String(session.header.parentSession) : String(session.id)
      orchToolRef?.triggerAutoForRoot?.(rootSessionId)
    }
  }, { global: true })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    try {
      await handleStop({ agent, turn, signal })
    } catch (error) {
      ctx.logger?.warn?.('environment-first team guard skipped: ' + (error instanceof Error ? error.message : String(error)))
    }
  })

  if (typeof ctx.tools?.guard === 'function') {
    ctx.tools.guard(execution => {
      const agent = execution.agent
      if (agent === undefined || agent === null) return undefined
      const roleDenial = roles.guardExecution(execution)
      if (roleDenial !== undefined) return roleDenial
      const name = execution.name ?? execution.toolName
      const args = execution.arguments ?? execution.args ?? {}
      // Lead direct-work boundary: evaluated before write/complete checks, never skipped for root Lead in Team.
      if (isRoot(agent) && enabled(agent)) {
        const leadDenial = leadToolDenial(name, args)
        if (leadDenial !== undefined) return leadDenial
      }
      if (!GUARDED_TOOLS.includes(name)) return undefined
      let teamEnabled = false
      try { teamEnabled = enabled(agent) } catch { teamEnabled = false }
      if (!teamEnabled) return undefined

      const rootAgent = rootAgentOf(agent)
      const rootSessionId = String(rootAgent.session.id)
      const root = workspaceRootSync(rootAgent)
      try {
        if (name === 'team_task_update') {
          if (args?.action !== 'complete') return undefined
          const rec = ledgerStore.ensure(rootSessionId, root)
          const boardTaskId = args?.task_id
          const hasAnyManaged = Object.keys(rec.state.tasks).length > 0 || rec.existsOnDisk
          let liveBoardTask
          try { liveBoardTask = ctx.agentTeams.getTask(rootAgent, boardTaskId) } catch {}
          // Sync latest board state into a throwaway evaluation view for this specific task (no disk writes in guard).
          try {
            const board = liveBoardTask
            const entry = rec.state.tasks[boardTaskId]
            if (entry !== undefined && board !== undefined) {
              if ((entry.seenStatus === 'completed' && board.status !== 'completed') || ((entry.seenHasOwner !== (board.ownerId !== undefined)) || (entry.seenHasOwner && entry.seenOwnerId !== board.ownerId)) || taskTargetChanged(entry, board)) {
                // Live board says reopened/owner-changed even if event listener missed it: require fresh epoch.
                const adjusted = structuredClone(rec.state)
                adjusted.tasks[boardTaskId].workEpoch += 1
                adjusted.tasks[boardTaskId].epochStartedSeq = Number.MAX_SAFE_INTEGER
                return checkCompleteGuard({ rec: { ...rec, state: adjusted }, root, args, getWorkspace: scopes => workspaceFingerprint(root, scopes), taskScopes: effectiveScopes(board, entry) })
              }
            }
          } catch {}
          if (!rec.healthy && !hasAnyManaged) return undefined
          return checkCompleteGuard({ rec, root, args, getWorkspace: scopes => workspaceFingerprint(root, scopes), taskScopes: liveBoardTask ? effectiveScopes(liveBoardTask, rec.state.tasks[boardTaskId]) : undefined })
        }

        // Write guard: maintainer and ledger-forgery protections apply even before first enrollment.
        const rec = ledgerStore.ensure(rootSessionId, root)
        if (!rec.healthy) {
          return 'Environment First Team: ledger is unhealthy/unreadable (fail-closed); refusing write-tool mutations until repaired. Run environment tools only through verify_environment.'
        }
        let tasks = []
        try { tasks = ctx.agentTeams.listTasks(agent) } catch {}
        if (name === 'write' || name === 'edit' || name === 'apply_patch') {
          const turnDenial = checkTurnLeaseWriteGuard({
            state: rec.state,
            sessionId: agent.session?.id,
            callId: execution.callId,
            toolName: name,
            args,
            root,
            tracker: turnTrackers.get(String(agent.session?.id)),
            tasks,
          })
          if (turnDenial !== undefined) return turnDenial
        }
        return checkWriteGuard({
          state: rec.state, tasks, agentId: agent.id, rootId: rootAgent.id, root, agentSessionId: agent.session?.id, toolName: name, args,
        })
      } catch (error) {
        // Fail closed on complete for potentially managed tasks; never silently allow on error.
        if (name === 'team_task_update' && args?.action === 'complete') {
          return 'Environment First Team: verification guard encountered an internal error (fail-closed): ' + (error instanceof Error ? error.message : String(error))
        }
        if (name === 'write' || name === 'edit' || name === 'apply_patch') {
          // Legacy fresh-session behavior is unchanged; reused-session writes fail closed on internal errors.
          try {
            const recNow = ledgerStore.peek(rootSessionId)
            if (recNow?.healthy && isReusedSession(recNow.state, String(agent.session?.id ?? ''))) {
              return 'Environment First Team: reuse-session write guard encountered an internal error (fail-closed): ' + (error instanceof Error ? error.message : String(error))
            }
          } catch {}
        }
        return undefined
      }
    })
  }

  if (typeof ctx.tools?.register === 'function') {
    ctx.tools.register(createTeamAcceptanceTool({ ctx, ledgerStore, enabled }))
    orchToolRef = createTeamOrchestrateTool({ ctx, ledgerStore, roles, enabled })
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        orchToolRef?.autoController?.dispose?.()
        disposeLeadPolicies()
      })
    }
    ctx.tools.register(orchToolRef)
  }

  ctx.systemPrompt.section({
    name: GUARD_SECTION,
    retirement: GUARD_SECTION_RETIREMENT,
    order: (ctx.systemPrompt.getSectionOrder?.('TEAM_POLICY') ?? 600) + 1,
    text: ({ agent }) => (enabled(agent) && isRoot(agent)) ? TEAM_PROTOCOL : '',
  })

  ctx.systemPrompt.section({
    name: 'environment-first-lead-role',
    order: (ctx.systemPrompt.getSectionOrder?.('TEAM_POLICY') ?? 600) + 2,
    text: ({ agent }) => (isRoot(agent) && enabled(agent)) ? LEAD_ROLE_ANCHOR : '',
  })

  ctx.systemPrompt.section({
    name: 'environment-first-lead-situation',
    order: (ctx.systemPrompt.getSectionOrder?.('TEAM_POLICY') ?? 600) + 3,
    text: ({ agent }) => {
      if (!isRoot(agent) || !enabled(agent)) return ''
      let tasks = []
      try { tasks = ctx.agentTeams.listTasks(agent) ?? [] } catch {}
      const rec = ledgerStore.peek(String(agent.session?.id))
      const state = rec?.healthy ? rec.state : { tasks: {}, rootSessionId: String(agent.session?.id) }
      return formatLeadSituationalPanel({
        tasks,
        state,
        maintainerId: state.maintainerId ?? agent.id,
        approvalPolicy: approvalPolicyFor(ctx, agent),
      })
    },
  })
}
