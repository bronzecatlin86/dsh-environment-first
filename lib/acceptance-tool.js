import { applyPlan, isExternalOwnerChange, taskTargetChanged } from './ledger.js'
import { evaluateTaskAcceptance, formatTaskVerification, signManualCriterion, workspaceFingerprint } from './acceptance.js'
import { approvalPolicyFor } from './approval.js'
import { resolveRootAgent } from './root-identity.js'
import { parseDomainTagsInput } from './member-pool.js'

export const TEAM_ACCEPTANCE_TOOL_NAME = 'team_acceptance'

export function createTeamAcceptanceTool({ ctx, ledgerStore, enabled }) {
  function workspaceRootSync(rootAgent) {
    const current = ctx.workingDirectory?.get?.(rootAgent?.session)
    if (typeof current === 'string' && current !== '') return current
    const cwd = rootAgent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : (ctx.workingDirectory?.defaultDirectory ?? process.cwd())
  }

  async function workspaceRootAsync(rootAgent, exec) {
    if (typeof ctx.workingDirectory?.ensure === 'function') {
      try { return await ctx.workingDirectory.ensure(rootAgent, exec.signal) } catch {}
    }
    return workspaceRootSync(rootAgent)
  }

  function reconcileEvents(tasks, state) {
    const events = []
    const byId = new Map((tasks ?? []).map(t => [t.id, t]))
    for (const [taskId, entry] of Object.entries(state.tasks)) {
      const board = byId.get(taskId)
      if (board === undefined) {
        if (entry.seenStatus !== undefined || entry.seenHasOwner) {
          events.push({ type: 'epoch', taskId, reason: 'task-missing-on-board' })
          events.push({ type: 'board_seen', taskId, status: undefined, ownerId: undefined, writeScopes: entry.writeScopes })
        }
        continue
      }
      const reopened = entry.seenStatus === 'completed' && board.status !== 'completed'
      const ownerChanged = isExternalOwnerChange(state, entry, board.ownerId, taskId)
      const targetChanged = taskTargetChanged(entry, board)
      if (reopened || ownerChanged || targetChanged) {
        const reason = reopened ? 'official-reopen' : (ownerChanged ? 'official-owner-change' : 'official-target-change')
        events.push({ type: 'epoch', taskId, reason })
      }
      const scopes = Array.isArray(board.writeScopes) ? board.writeScopes : entry.writeScopes
      events.push({ type: 'board_seen', taskId, status: board.status, ownerId: board.ownerId, revision: board.revision, writeScopes: scopes, subjectSnapshot: board.subject, descriptionSnapshot: board.description })
    }
    return events
  }

  return {
    name: TEAM_ACCEPTANCE_TOOL_NAME,
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string' } }, required: ['text'] },
      render(_args, value) { return [{ type: 'text', text: value.text }] },
    },
    description: 'Manage and verify Environment First Team acceptance credentials on official Team tasks. Enroll a task with criteria (machine checks or Lead manual evidence) to hard-gate team_task_update(complete). Machine credentials are issued only by verify_environment(taskId) real runs; manual evidence is signed by the Lead only. Use action:"inspect" to read a task\'s evidence, member report, and credential status without file tools. The official task board remains the only task lifecycle state.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['plan', 'verify', 'retry', 'status', 'set_maintainer', 'inspect'], description: 'Required action.' },
        taskId: { type: 'string', description: 'Official Team task id.' },
        mode: { type: 'string', enum: ['machine', 'manual'] },
        role: { type: 'string', enum: ['builder', 'scout', 'critic'], description: 'Optional default worker role for team_orchestrate dispatch of this task.' },
        criteria: {
          type: 'array',
          items: {
            type: 'object',
            properties: { id: { type: 'string' }, description: { type: 'string' }, checkIds: { type: 'array', items: { type: 'string' } } },
            required: ['id', 'description'],
            additionalProperties: false,
          },
        },
        checkIds: { type: 'array', items: { type: 'string' } },
        writeScopes: { type: 'array', items: { type: 'string' } },
        domainTags: { type: 'array', items: { type: 'string' }, description: 'Optional 1-3 short domain tags for logical member affinity (soft tag, not a permission).' },
        criterionId: { type: 'string' },
        evidence: { type: 'string' },
        note: { type: 'string' },
        memberId: { type: 'string' },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined || agent === null) return { text: 'team_acceptance requires an owning agent.' }
      if (!enabled(agent)) return { text: 'team_acceptance is available when official Team mode is enabled.' }
      const rootAgent = resolveRootAgent(ctx, agent)
      if (rootAgent === undefined) return { text: 'team_acceptance could not resolve the root Team session (fail-closed); refusing to write ledger.' }
      const rootSessionId = String(rootAgent.session.id)
      const isRoot = agent.id === rootAgent.id
      const root = await workspaceRootAsync(rootAgent, exec)

      if (args.action === 'inspect') {
        // Read-only evidence projection: never commits ledger events or reads file contents.
        const taskId = String(args.taskId ?? '').trim()
        if (taskId === '') return { text: 'inspect requires taskId.' }
        const peekRec = typeof ledgerStore.peek === 'function' ? ledgerStore.peek(rootSessionId) : ledgerStore.ensure(rootSessionId, root)
        const policy = approvalPolicyFor(ctx, rootAgent)
        const lines = [
          'Task inspection (read-only): ' + taskId,
          'Host approval policy: ' + (policy ?? 'unknown') + (policy === 'never' ? ' (machine verification BLOCKED; switch to "ask" for one-shot prompts)' : ''),
        ]
        let boardTask
        try { boardTask = ctx.agentTeams.getTask(rootAgent, taskId) } catch {}
        if (boardTask) {
          lines.push('Board: status=' + boardTask.status + ', revision=' + boardTask.revision
            + ', owner=' + (boardTask.ownerName ?? boardTask.ownerId ?? 'none')
            + ', blockedBy=[' + (boardTask.blockedBy ?? []).join(', ') + '], ready=' + boardTask.ready)
          lines.push('Subject: ' + String(boardTask.subject ?? '').slice(0, 300))
        } else {
          lines.push('Board: task not found on official board.')
        }
        const entry = peekRec?.state?.tasks?.[taskId]
        if (!entry) {
          lines.push('Enrollment: NOT enrolled (call team_acceptance action:"plan" to set acceptance criteria; unenrolled tasks are never dispatched by team_orchestrate).')
          return { text: lines.join('\n') }
        }
        const dispatch = peekRec.state.dispatches?.[taskId]
        lines.push('Enrollment: mode=' + entry.mode + ', role=' + (entry.role ?? 'builder') + ', workEpoch=' + entry.workEpoch
          + (dispatch ? ', dispatch=' + dispatch.status + ' (attempt ' + (dispatch.attempt ?? '?') + ', role ' + (dispatch.role ?? '?') + ')' : ', dispatch=none'))
        for (const c of entry.criteria) {
          lines.push('- Criterion ' + c.id + (c.checkIds?.length ? ' [checks: ' + c.checkIds.join(', ') + ']' : '') + ': ' + c.description)
        }
        if (typeof entry.lastSummary === 'string' && entry.lastSummary.trim() !== '') {
          const summaryEpoch = entry.lastSummaryEpoch ?? 0
          const staleNote = summaryEpoch < entry.workEpoch ? ' [STALE: from earlier workEpoch ' + summaryEpoch + ', current is ' + entry.workEpoch + ']' : ''
          lines.push('Latest member report (unverified member self-report, not proof)' + staleNote + ':')
          lines.push(entry.lastSummary.slice(0, 3000))
        } else {
          lines.push('Latest member report: none recorded yet.')
        }
        lines.push(formatTaskVerification(entry, evaluateTaskAcceptance(peekRec.state, taskId, { root })))
        return { text: lines.join('\n') }
      }

      const rec = ledgerStore.ensure(rootSessionId, root)

      try {
        if (!rec.healthy) {
          return { text: 'Ledger is unhealthy (fail-closed): ' + (rec.lastError ?? 'unreadable') + '. Refusing to modify. Inspect .dsh/team-ledger and repair or reset it manually.' }
        }
        if (args.action === 'plan') {
          if (!isRoot) return { text: 'Only the Team Lead can enroll tasks into EFT verification.' }
          const taskId = String(args.taskId ?? '').trim()
          if (taskId === '') return { text: 'plan requires taskId.' }
          let boardTask
          try { boardTask = ctx.agentTeams.getTask(rootAgent, taskId) } catch (error) {
            return { text: 'plan refused: official Team task ' + taskId + ' does not exist (' + (error instanceof Error ? error.message : String(error)) + ').' }
          }
          const checkIds = Array.isArray(args.checkIds) ? args.checkIds : []
          const mode = args.mode ?? (checkIds.length > 0 || (Array.isArray(args.criteria) && args.criteria.some(c => Array.isArray(c.checkIds) && c.checkIds.length > 0)) ? 'machine' : 'manual')
          if (args.role === 'critic' && mode === 'machine') {
            return { text: 'plan refused: role "critic" is read-only and does not run verify_environment to issue machine credentials. Enroll critic review tasks with mode:"manual" (and checkIds:[] on criteria) and close them via Lead team_acceptance(action:"verify") after checking Observed findings by real runs.' }
          }
          let domainTags
          if (args.domainTags !== undefined) {
            const parsedTags = parseDomainTagsInput(args.domainTags)
            if (!parsedTags.ok) return { text: 'plan refused: ' + parsedTags.reason + '.' }
            domainTags = parsedTags.tags
          }
          const scopes = Array.isArray(args.writeScopes) && args.writeScopes.length > 0 ? args.writeScopes : (boardTask.writeScopes ?? [])
          const normalizedPreview = applyPlan(structuredClone(rec.state), { taskId, mode, criteria: args.criteria, checkIds })
          const res = ledgerStore.commit(rootSessionId, root, {
            type: 'plan', taskId, mode: normalizedPreview.mode, criteria: normalizedPreview.criteria, checkIds, writeScopes: scopes,
            domainTags,
            subjectSnapshot: boardTask.subject, descriptionSnapshot: boardTask.description, taskStatus: boardTask.status, ownerId: boardTask.ownerId, taskRevision: boardTask.revision, role: args.role,
            seenHasOwner: boardTask.ownerId !== undefined,
          })
          if (!res.ok) return { text: 'plan NOT saved (fail-closed; ledger unchanged): ' + res.reason }
          return { text: 'Enrolled task ' + taskId + ' in EFT verification.' + (domainTags?.length ? ' Domain tags: ' + domainTags.join(', ') + '.' : '') + '\n' + formatTaskVerification(res.rec.state.tasks[taskId], evaluateTaskAcceptance(res.rec.state, taskId, { root })) }
        }

        const syncEvents = reconcileEvents(ctx.agentTeams.listTasks(rootAgent), rec.state)
        if (syncEvents.length > 0) ledgerStore.commitBatch(rootSessionId, root, syncEvents)
        const state = rec.state

        if (args.action === 'verify') {
          const taskId = String(args.taskId ?? '').trim()
          const entry = state.tasks[taskId]
          if (entry === undefined) return { text: 'Task ' + taskId + ' is not enrolled. Call team_acceptance(action:"plan", taskId) first.' }
          if (entry.mode === 'machine') {
            return { text: 'Machine acceptance status for ' + taskId + ':\n' + formatTaskVerification(entry, evaluateTaskAcceptance(state, taskId, { root })) }
          }
          if (!isRoot) return { text: 'Manual acceptance credentials can only be signed by the Team Lead.' }
          let liveScopes
          try { liveScopes = ctx.agentTeams.getTask(rootAgent, taskId).writeScopes } catch {}
          const signed = signManualCriterion(state, taskId, String(args.criterionId ?? ''), { evidence: args.evidence, signedById: agent.id, signedByName: 'Lead', root, scopes: liveScopes })
          if (!signed.ok) return { text: 'Manual verify refused: ' + signed.reason }
          const res = ledgerStore.commit(rootSessionId, root, signed.event)
          if (!res.ok) return { text: 'Manual credential NOT saved (fail-closed): ' + res.reason }
          return { text: 'Manual credential recorded for criterion ' + args.criterionId + '.\n' + formatTaskVerification(res.rec.state.tasks[taskId], evaluateTaskAcceptance(res.rec.state, taskId, { root })) }
        }

        if (args.action === 'retry') {
          if (!isRoot) return { text: 'Only the Team Lead can reset a task attempt (retry).' }
          const taskId = String(args.taskId ?? '').trim()
          if (state.tasks[taskId] === undefined) return { text: 'Task ' + taskId + ' is not enrolled via team_acceptance.' }
          const res = ledgerStore.commit(rootSessionId, root, { type: 'epoch', taskId, reason: 'lead-retry', note: args.note ?? '' })
          if (!res.ok) return { text: 'retry NOT saved (fail-closed): ' + res.reason }
          const entry = res.rec.state.tasks[taskId]
          return { text: 'Started work epoch ' + entry.workEpoch + ' for task ' + taskId + '; previous credentials are stale.\n' + formatTaskVerification(entry, evaluateTaskAcceptance(res.rec.state, taskId, { root })) }
        }

        if (args.action === 'set_maintainer') {
          if (!isRoot) return { text: 'Only the Team Lead can designate the environment maintainer.' }
          const memberId = String(args.memberId ?? '').trim()
          if (memberId === '') return { text: 'set_maintainer requires memberId.' }
          const res = ledgerStore.commit(rootSessionId, root, { type: 'meta', maintainerId: memberId })
          if (!res.ok) return { text: 'set_maintainer NOT saved (fail-closed): ' + res.reason }
          return { text: 'Environment maintainer set to ' + memberId + ' (persisted; only the maintainer may modify .dsh/verify.json).' }
        }

        const tasks = ctx.agentTeams.listTasks(rootAgent)
        const lines = ['Environment First Team acceptance ledger (official Team board owns task status):']
        const managedIds = Object.keys(state.tasks)
        if (managedIds.length === 0) lines.push('No tasks enrolled yet. Use team_acceptance(action:"plan", taskId, ...) to enroll a task.')
        for (const id of managedIds) {
          const board = tasks.find(t => t.id === id)
          lines.push('')
          lines.push('Task ' + id + (board ? ' [' + board.status + ', owner ' + (board.ownerName ?? board.ownerId ?? 'none') + ']' : ' [not on board]') + ' — ' + state.tasks[id].subjectSnapshot)
          lines.push(formatTaskVerification(state.tasks[id], evaluateTaskAcceptance(state, id, { root })))
        }
        lines.push('Environment maintainer: ' + (state.maintainerId ?? rootAgent.id) + ' (owns .dsh/verify.json changes).')
        return { text: lines.join('\n') }
      } catch (error) {
        return { text: 'team_acceptance ' + String(args.action) + ' failed (fail-closed): ' + (error instanceof Error ? error.message : String(error)) }
      }
    },
  }
}
