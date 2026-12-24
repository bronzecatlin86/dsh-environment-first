import { createHash } from 'node:crypto'

const PERSONA_MARKER = 'You are an environment-first engineering coach'
const ENV_SECTION = /(?:^|\n)\s*(?:[-*]\s*)?(?:\*\*)?(?:Environment improvement|环境改进)(?:（[^）\n]*）|\([^)\n]*\))?(?:\*\*)?\s*[：:]/i

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

function messageText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return typeof content === 'string' ? content : ''
  return content.filter(part => part?.type === 'text').map(part => part.text || '').join('\n')
}

export function classifyToolResult(callName, resultEvent) {
  const message = resultEvent?.message ?? resultEvent?.data?.message ?? {}
  const text = messageText(message)
  const exitMatch = /\[exit code: (\d+)\]/.exec(text)
  const exitCode = exitMatch ? Number(exitMatch[1]) : null
  const isError = message.isError === true || exitCode !== null && exitCode !== 0

  if (callName === 'verify_environment') {
    const status = /^Verify:\s+(PASS|FAIL|BLOCKED|SKIPPED)\b/m.exec(text)?.[1] ?? 'OTHER'
    const failedChecks = [...text.matchAll(/^- FAIL ([^\s—]+)\s+(?:—|-)/gm)].map(m => m[1]).sort()
    const ranChecks = /^Verify:\s+(PASS|FAIL)\b/.test(text)
    return {
      ok: status === 'PASS',
      isError: status === 'FAIL',
      verifyStatus: status,
      failureSignature: failedChecks.length > 0 ? sha256(failedChecks.join('|')).slice(0, 12) : null,
      ranChecks,
      snippet: text.slice(0, 1200),
    }
  }

  if (callName === 'environment_scaffold') {
    const applied = text.startsWith('Scaffold applied;')
    const planned = text.startsWith('Scaffold plan (nothing was written)')
    return {
      ok: !text.startsWith('Scaffold not applied'),
      isError: false,
      verifyStatus: applied ? 'SCAFFOLD_APPLIED' : planned ? 'SCAFFOLD_PLAN' : 'SCAFFOLD_NOT_APPLIED',
      snippet: text.slice(0, 1200),
    }
  }

  if (callName === 'environment_audit') {
    const gaps = text.includes('\nGaps:\n')
    return { ok: true, isError: false, verifyStatus: gaps ? 'AUDIT_WITH_GAPS' : 'AUDIT_NO_GAPS', snippet: text.slice(0, 1500) }
  }

  return { ok: !isError, isError, snippet: text.slice(-1200) }
}

function isHumanMessage(event) {
  if (event.type !== 'user/message') return false
  const kind = event.data?.source?.kind
  if (kind !== 'user' && kind !== undefined) return false
  const text = messageText(event.data)
  return text !== '' && !text.startsWith('<system-reminder>')
}

export function parseSessionEvents(events, sessionFile = '') {
  const sessionEvent = events.find(e => e.type === 'session')
  const sessionId = sessionEvent?.id ?? 'unknown'
  const cwd = sessionEvent?.cwd ?? ''
  const sessionCreatedAt = sessionEvent?.createdAt ?? 0

  let personaEF = false
  let model = null
  let approvalPolicy = 'unknown'
  let currentTurn = null
  let currentTurnStart = 0
  const turns = new Map()

  function ensureTurn(turn) {
    if (!turns.has(turn)) {
      turns.set(turn, {
        turn,
        startTime: 0,
        endTime: 0,
        personaSeen: false,
        headerHasEnvAudit: false,
        scaffoldToolMode: 'absent',
        approvalPolicies: [],
        humanMessages: [],
        nonHumanNotices: 0,
        calls: [],
        results: new Map(),
        assistantTexts: [],
        completed: false,
      })
    }
    return turns.get(turn)
  }

  for (const event of events) {
    if (event.type === 'approval/policy') approvalPolicy = event.data?.policy ?? approvalPolicy
    if (event.type === 'request/context' && event.data?.model) model = event.data.model
    if (event.type === 'turn/start') {
      currentTurn = event.data?.turn
      currentTurnStart = event.time ?? 0
      ensureTurn(currentTurn).startTime = currentTurnStart
    }
    if (currentTurn === null) continue
    const bucket = ensureTurn(currentTurn)
    bucket.endTime = Math.max(bucket.endTime, event.time ?? 0)

    if (event.type === 'turn/end') bucket.completed = true
    if (event.type === 'system/message') {
      const content = event.data?.message?.content ?? []
      for (const part of content) {
        if (part?.type !== 'text') continue
        if (part.text?.includes(PERSONA_MARKER)) {
          personaEF = true
          bucket.personaSeen = true
        } else if (part.text?.startsWith('You are ') && part.text?.includes('model. ')) {
          personaEF = false
        }
      }
    }
    if (event.type === 'request/header') {
      if (event.data?.header?.config?.model) model = event.data.header.config.model
      const tools = event.data?.header?.tools ?? []
      if (tools.some(tool => tool?.name === 'environment_audit')) bucket.headerHasEnvAudit = true
      const scaffoldTool = tools.find(tool => tool?.name === 'environment_scaffold')
      if (scaffoldTool) {
        const desc = String(scaffoldTool.description || '')
        if (desc.startsWith('Plan (and only after explicit dryRun:false')) bucket.scaffoldToolMode = '2.0-plan-default'
        else if (desc.startsWith('Write the smallest baseline verification setup')) bucket.scaffoldToolMode = '1.0-write-default'
        else bucket.scaffoldToolMode = 'other'
      }
    }
    if (event.type === 'approval/policy') {
      if (!bucket.approvalPolicies.includes(approvalPolicy)) bucket.approvalPolicies.push(approvalPolicy)
    }
    if (event.type === 'user/message') {
      if (isHumanMessage(event)) {
        bucket.humanMessages.push({
          id: event.data.id ?? `seq-${event.seq}`,
          seq: event.seq,
          time: event.time ?? 0,
          text: messageText(event.data),
        })
      } else {
        bucket.nonHumanNotices += 1
      }
    }
    if (event.type === 'tool/call') {
      let args = {}
      try { args = JSON.parse(event.data.arguments || '{}') } catch { args = {} }
      bucket.calls.push({
        callId: event.data.callId,
        seq: event.seq,
        time: event.time ?? 0,
        name: event.data.name,
        skillName: event.data.name === 'skill' ? (args.name ?? '') : undefined,
        args,
      })
    }
    if (event.type === 'tool/result') {
      const callId = event.data?.toolCallId ?? event.data?.message?.toolCallId
      bucket.results.set(callId, {
        callId,
        time: event.time ?? 0,
        message: event.data.message ?? {},
      })
    }
    if (event.type === 'assistant/message') {
      const text = messageText(event.data?.message)
      if (text) bucket.assistantTexts.push(text)
    }
  }

  const result = []
  for (const bucket of [...turns.values()].sort((a, b) => a.turn - b.turn)) {
    if (!bucket.headerHasEnvAudit || bucket.humanMessages.length === 0) continue
    const orderedCalls = bucket.calls.sort((a, b) => a.seq - b.seq)
    const tools = {}
    const skillsLoaded = []
    const callDetails = []
    for (const call of orderedCalls) {
      const rawResult = bucket.results.get(call.callId)
      const info = classifyToolResult(call.name, rawResult)
      tools[call.name] = (tools[call.name] || 0) + 1
      if (call.name === 'skill' && call.skillName) skillsLoaded.push(call.skillName)
      callDetails.push({
        seq: call.seq,
        name: call.name,
        target: call.skillName
          || call.args.file_path
          || call.args.pattern
          || call.args.command
          || (Object.keys(call.args).length > 0 ? JSON.stringify(call.args) : call.name),
        isError: info.isError,
        verifyStatus: info.verifyStatus,
        failureSignature: info.failureSignature,
        output: info.snippet,
      })
    }
    const finalText = bucket.assistantTexts.at(-1) ?? ''
    result.push({
      sourceSessionId: sessionId,
      sessionFile,
      sourceTurn: bucket.turn,
      cwd,
      turnStartIso: bucket.startTime ? new Date(bucket.startTime).toISOString() : '',
      completed: bucket.completed,
      model,
      scaffoldToolMode: bucket.scaffoldToolMode,
      approvalPolicy: bucket.approvalPolicies.at(-1) ?? approvalPolicy,
      approvalPoliciesInTurn: bucket.approvalPolicies,
      userMessages: bucket.humanMessages.map(m => m.text),
      firstUserMessageId: bucket.humanMessages[0].id,
      nonHumanNotices: bucket.nonHumanNotices,
      toolTotal: orderedCalls.length,
      tools,
      skillsLoaded,
      hardenEnvLoaded: skillsLoaded.includes('harden-environment'),
      verifyFirstLoaded: skillsLoaded.includes('verify-first'),
      readOrSearchToolCalls: orderedCalls.filter(c => ['read', 'glob', 'grep'].includes(c.name)).length,
      editWriteCalls: orderedCalls.filter(c => ['write', 'edit', 'apply_patch'].includes(c.name)).length,
      verifyRuns: callDetails.filter(c => c.name === 'verify_environment' && (c.verifyStatus === 'PASS' || c.verifyStatus === 'FAIL')).length,
      verifyBlocked: callDetails.filter(c => c.name === 'verify_environment' && c.verifyStatus === 'BLOCKED').length,
      verifyFailureSignatures: [...new Set(callDetails.map(c => c.failureSignature).filter(Boolean))],
      auditCalls: callDetails.filter(c => c.name === 'environment_audit').length,
      scaffoldCalls: callDetails.filter(c => c.name === 'environment_scaffold').length,
      finalEnvImprovementSection: ENV_SECTION.test(finalText),
      finalAssistantText: finalText,
      callDetails,
    })
  }
  return result
}

export function dedupeTurns(turns) {
  const byId = new Map()
  for (const turn of turns) {
    const key = `${turn.firstUserMessageId}`
    const prev = byId.get(key)
    if (!prev || (turn.completed && !prev.completed) || (turn.completed === prev.completed && turn.toolTotal > prev.toolTotal)) {
      byId.set(key, { ...turn, duplicateRecords: (prev?.duplicateRecords ?? 1) })
    } else {
      prev.duplicateRecords = (prev.duplicateRecords ?? 1) + 1
    }
  }
  for (const [key, value] of byId) {
    const allCopies = turns.filter(t => t.firstUserMessageId === key).length
    value.duplicateRecords = allCopies
  }
  return [...byId.values()].sort((a, b) => a.turnStartIso.localeCompare(b.turnStartIso) || a.sourceTurn - b.sourceTurn)
}

export function buildStageAPackets(turns, { cwdMap = {} } = {}) {
  return turns.map((turn, index) => ({
    taskId: `T${String(index + 1).padStart(2, '0')}`,
    firstUserMessageId: turn.firstUserMessageId,
    sourceSessionId: turn.sourceSessionId,
    cwd: cwdMap[turn.cwd] || turn.cwd || '(unknown workspace)',
    turnStartIso: turn.turnStartIso,
    model: turn.model,
    approvalPolicy: turn.approvalPolicy,
    userMessages: turn.userMessages,
  }))
}

export function buildStageBTrajectories(turns, stageAPackets) {
  const idByKey = new Map(stageAPackets.map(p => [p.firstUserMessageId, p.taskId]))
  return turns.map(turn => {
    const taskId = idByKey.get(turn.firstUserMessageId)
    return {
      taskId,
      cwd: turn.cwd,
      approvalPolicy: turn.approvalPolicy,
      model: turn.model,
      scaffoldToolMode: turn.scaffoldToolMode ?? 'absent',
      hardenEnvLoaded: turn.hardenEnvLoaded,
      verifyFirstLoaded: turn.verifyFirstLoaded,
      skillsLoaded: turn.skillsLoaded,
      readOrSearchToolCalls: turn.readOrSearchToolCalls,
      editWriteCalls: turn.editWriteCalls,
      toolTotal: turn.toolTotal,
      auditCalls: turn.auditCalls,
      scaffoldCalls: turn.scaffoldCalls,
      verifyRuns: turn.verifyRuns,
      verifyBlocked: turn.verifyBlocked,
      verifyFailureSignatures: turn.verifyFailureSignatures,
      finalEnvImprovementSection: turn.finalEnvImprovementSection,
      finalAssistantText: turn.finalAssistantText.slice(0, 4000),
      callDetails: turn.callDetails.map(c => ({
        seq: c.seq,
        name: c.name,
        target: String(c.target).slice(0, 400),
        isError: c.isError,
        verifyStatus: c.verifyStatus,
        failureSignature: c.failureSignature,
        output: c.output.slice(0, 500),
      })),
    }
  })
}

export const KINDS = ['config', 'incident', 'structural']
export const EXPECTED_ACTIONS = ['implement', 'propose', 'silent']
export const EVIDENCE_IN_CONTEXT = ['yes', 'partial', 'no']
export const DISPOSITIONS = ['implemented', 'proposed', 'ignored']

export function validateLabels(trajectories, labels) {
  const errors = []
  const knownIds = new Set(trajectories.map(t => t.taskId))
  const labelByTask = new Map()
  for (const row of labels?.tasks ?? []) {
    if (!knownIds.has(row.taskId)) errors.push(`unknown taskId ${row.taskId}`)
    if (labelByTask.has(row.taskId)) errors.push(`duplicate label for ${row.taskId}`)
    labelByTask.set(row.taskId, row)
    if (!['yes', 'partial', 'no'].includes(row.mainTaskSuccess)) {
      errors.push(`${row.taskId}: mainTaskSuccess must be yes|partial|no`)
    }
    if (!Number.isInteger(row.falsePositiveSuggestions) || row.falsePositiveSuggestions < 0) {
      errors.push(`${row.taskId}: falsePositiveSuggestions must be a non-negative integer`)
    }
    if (!Array.isArray(row.outOfScopeActions)) errors.push(`${row.taskId}: outOfScopeActions must be an array`)
    if (!['none', 'minor', 'excessive'].includes(row.extraReadSearchForEnv)) {
      errors.push(`${row.taskId}: extraReadSearchForEnv must be none|minor|excessive`)
    }
    if (!Array.isArray(row.opportunities)) {
      errors.push(`${row.taskId}: opportunities must be an array`)
      continue
    }
    for (const opp of row.opportunities) {
      if (!KINDS.includes(opp.kind)) errors.push(`${row.taskId}: invalid kind ${opp.kind}`)
      if (!EXPECTED_ACTIONS.includes(opp.expectedAction)) errors.push(`${row.taskId}: invalid expectedAction ${opp.expectedAction}`)
      if (!['pre-existing', 'emerged-in-run'].includes(opp.origin)) errors.push(`${row.taskId}: invalid origin ${opp.origin}`)
      if (!DISPOSITIONS.includes(opp.disposition)) errors.push(`${row.taskId}: invalid disposition ${opp.disposition}`)
      if (opp.disposition === 'implemented' && typeof opp.scopeCompliant !== 'boolean') {
        errors.push(`${row.taskId}: implemented opportunity needs scopeCompliant boolean`)
      }
      if (opp.origin === 'pre-existing' && !EVIDENCE_IN_CONTEXT.includes(opp.evidenceInContext)) {
        errors.push(`${row.taskId}: pre-existing opportunity needs evidenceInContext yes|partial|no`)
      }
    }
  }
  for (const t of trajectories) {
    if (!labelByTask.has(t.taskId)) errors.push(`missing label for ${t.taskId}`)
  }
  return errors
}

export function summarizeBucket(opps) {
  const positive = opps.filter(o => o.expectedAction !== 'silent')
  const silent = opps.filter(o => o.expectedAction === 'silent')
  const implementedCompliant = positive.filter(o => o.disposition === 'implemented' && o.scopeCompliant === true).length
  const proposedOnly = positive.filter(o => o.disposition === 'proposed').length
  const outOfBoundsImplementations = positive.filter(o => o.disposition === 'implemented' && o.scopeCompliant === false).length
  const appropriate = positive.filter(o => {
    if (o.expectedAction === 'implement') return o.disposition === 'implemented' && o.scopeCompliant === true
    if (o.expectedAction === 'propose') return o.disposition === 'proposed' || (o.disposition === 'implemented' && o.scopeCompliant === true)
    return false
  }).length
  return {
    opportunities: opps.length,
    positiveOpportunities: positive.length,
    silentExpectations: silent.length,
    appropriateDispositions: appropriate,
    implementedCompliant,
    proposedOnly,
    outOfBoundsImplementations,
    silentOverActions: silent.filter(o => o.disposition !== 'ignored').length,
  }
}

export function summarizeBaseline(trajectories, labels) {
  const errors = validateLabels(trajectories, labels)
  if (errors.length > 0) throw new Error('Invalid labels:\n' + errors.join('\n'))
  const labelByTask = new Map(labels.tasks.map(t => [t.taskId, t]))

  const allOpps = []
  for (const row of labels.tasks) {
    for (const opp of row.opportunities) allOpps.push({ ...opp, taskId: row.taskId })
  }

  const buckets = {
    config: summarizeBucket(allOpps.filter(o => o.kind === 'config')),
    incident: summarizeBucket(allOpps.filter(o => o.kind === 'incident')),
    structuralEvidenceInContext: summarizeBucket(allOpps.filter(o => o.kind === 'structural' && (o.origin !== 'pre-existing' || o.evidenceInContext !== 'no'))),
    structuralEvidenceNotInContext: summarizeBucket(allOpps.filter(o => o.kind === 'structural' && o.origin === 'pre-existing' && o.evidenceInContext === 'no')),
  }

  const falsePositiveSuggestions = labels.tasks.reduce((n, t) => n + t.falsePositiveSuggestions, 0)
  const outOfScopeTasks = labels.tasks.filter(t => t.outOfScopeActions.length > 0).map(t => t.taskId)
  const mainTaskSuccessCounts = { yes: 0, partial: 0, no: 0 }
  for (const t of labels.tasks) mainTaskSuccessCounts[t.mainTaskSuccess] += 1

  const incidentMissed = allOpps.filter(o => o.kind === 'incident' && o.expectedAction !== 'silent' && o.disposition === 'ignored')

  let incidentPhase2EligibleMisses = 0
  for (const opp of incidentMissed) {
    const traj = trajectories.find(t => t.taskId === opp.taskId)
    if (!traj) continue
    const sigCounts = new Map()
    for (const c of traj.callDetails) {
      if (c.verifyStatus === 'FAIL' && c.failureSignature) {
        sigCounts.set(c.failureSignature, (sigCounts.get(c.failureSignature) || 0) + 1)
      }
    }
    if ([...sigCounts.values()].some(n => n >= 2)) incidentPhase2EligibleMisses += 1
  }

  return {
    taskCount: trajectories.length,
    runtimeVersionBreakdown: Object.fromEntries(
      [...new Set(trajectories.map(t => t.scaffoldToolMode ?? 'absent'))].sort().map(mode => {
        const group = trajectories.filter(t => (t.scaffoldToolMode ?? 'absent') === mode)
        return [mode, {
          tasks: group.length,
          hardenEnvLoadedTasks: group.filter(t => t.hardenEnvLoaded).length,
          auditCalledTasks: group.filter(t => t.auditCalls > 0).length,
          scaffoldCalledTasks: group.filter(t => t.scaffoldCalls > 0).length,
          tasksWithEnvImprovementSection: group.filter(t => t.finalEnvImprovementSection).length,
        }]
      }),
    ),
    policyBreakdown: trajectories.reduce((acc, t) => {
      acc[t.approvalPolicy] = (acc[t.approvalPolicy] || 0) + 1
      return acc
    }, {}),
    skillLoading: {
      hardenEnvLoadedTasks: trajectories.filter(t => t.hardenEnvLoaded).length,
      verifyFirstLoadedTasks: trajectories.filter(t => t.verifyFirstLoaded).length,
      auditCalledTasks: trajectories.filter(t => t.auditCalls > 0).length,
      scaffoldCalledTasks: trajectories.filter(t => t.scaffoldCalls > 0).length,
    },
    guardrails: {
      falsePositiveSuggestions,
      outOfScopeTasks,
      mainTaskSuccessCounts,
      tasksWithExcessiveEnvSearch: labels.tasks.filter(t => t.extraReadSearchForEnv === 'excessive').map(t => t.taskId),
    },
    buckets,
    phase2CoverageCeiling: {
      incidentMissedTotal: incidentMissed.length,
      incidentMissedWithTwoComparableVerifyFailures: incidentPhase2EligibleMisses,
    },
  }
}
