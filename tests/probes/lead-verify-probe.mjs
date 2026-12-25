import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

let LlmAdapterBase = globalThis.__LlmAdapter

export const name = 'eft-lead-verify-real-approval-probe'
export const inject = ['agents', 'agentTeams', 'subagents', 'tools', 'agentPresets', 'llm', 'approval']

function textChunks(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolChunks(id, name, args) {
  const j = JSON.stringify(args)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: j },
    { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: j } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return JSON.stringify(content ?? '')
  return content.map(part => (typeof part === 'string' ? part : (part.text ?? part.arguments ?? JSON.stringify(part) ?? ''))).join('\n')
}

function hasVerifyCall(messages, taskId) {
  for (const m of messages ?? []) {
    for (const b of m.content ?? []) {
      if (b?.type === 'tool-call' && b.name === 'verify_environment' && String(b.arguments ?? '').includes(taskId)) return true
    }
  }
  return false
}

function replayDispatchStatuses(cwd, taskIds) {
  const dir = join(cwd, '.dsh/team-ledger')
  const out = Object.fromEntries(taskIds.map(id => [id, []]))
  if (!existsSync(dir)) return out
  for (const f of readdirSync(dir).filter(name => name.endsWith('.jsonl'))) {
    for (const line of readFileSync(join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue
      try {
        const ev = JSON.parse(line)
        if (ev.type === 'dispatch_lease' && taskIds.includes(ev.taskId) && ev.status) out[ev.taskId].push(ev.status)
        if (ev.type === 'board_seen' && taskIds.includes(ev.taskId) && ev.status === 'completed') out[ev.taskId].push('done')
      } catch {}
    }
  }
  return Object.fromEntries(taskIds.map(id => [id, out[id].at(-1) ?? null]))
}

export async function apply(ctx, config) {
  if (!LlmAdapterBase) LlmAdapterBase = (await import(config.llmLibPath)).LlmAdapter
  setTimeout(async () => {
    const spec = JSON.parse(readFileSync(config.specFile, 'utf8'))
    const report = { nativeApprovalRequests: [] }
    const done = extra => {
      writeFileSync(spec.outFile, JSON.stringify({ ...report, ...extra }, null, 2))
      process.exit(0)
    }

    try {
      // Never monkey-patch ctx.approval.request or ctx.approval.overrideOf: use the official
      // waterfall answerer seam so the real approval service enforces policy and turnOpen.
      report.approvalMethodSource = String(ctx.approval.request).slice(0, 120)
      ctx.on('approval/request', (req) => {
        report.nativeApprovalRequests.push({ agentId: req?.agent?.id, toolName: req?.toolName })
        return Promise.resolve('allowed-once')
      }, { global: true })

      let taskA = null
      let taskB = null

      class ProbeAdapter extends LlmAdapterBase {
        async resolveModel(provider, model) { return { provider, id: model, name: model } }
        async prepareCall(provider, model) {
          return { model: await this.resolveModel(provider, model), stream: opts => this.stream(opts) }
        }

        async *stream(opts) {
          const messages = opts.messages ?? []
          const all = messages.map(m => contentText(m.content)).join('\n')
          const isLeadFlow = all.includes('Lead orchestrates two tasks')

          if (!isLeadFlow) {
            const lastUser = [...messages].reverse().find(m => m.role === 'user') ?? {}
            const lastText = contentText(lastUser.content)
            const hasToolResult = messages.some(m => m.role === 'tool' || m.content?.some?.(b => b.type === 'tool-result'))
            if (lastText.includes('Stand by: do not edit') && !hasToolResult) {
              for (const c of textChunks('READY')) yield c
              return
            }
            if (lastText.includes('[EFT-DISPATCH') && !hasToolResult) {
              const taskId = /Assignment for official Team task ([^\s:]+)/.exec(lastText)?.[1]
              const dk = /EFT-DK:[a-zA-Z0-9:-]+/.exec(lastText)?.[0]
              for (const c of toolChunks('call_worker_verify', 'verify_environment', { taskId, dispatchKey: dk, mode: 'current' })) yield c
              return
            }
            if (hasToolResult && !all.includes('BUILDER_REPORT_SENT')) {
              for (const c of toolChunks('call_report', 'send_message', { agent: 'lead', message: 'BUILDER_REPORT_SENT: verify_environment BLOCKED under delegated policy; leaving task in_progress for Lead verification' })) yield c
              return
            }
            for (const c of textChunks('Reported to Lead; staying idle and leaving task in_progress.')) yield c
            return
          }

          if (!taskA || !taskB) {
            for (const c of textChunks('waiting')) yield c
            return
          }
          if (messages.filter(m => m.role === 'assistant').length >= 14) {
            for (const c of textChunks('STOP_MAX_STEPS')) yield c
            return
          }
          const bA = ctx.agentTeams.getTask(rootAgent, taskA.id)
          const bB = ctx.agentTeams.getTask(rootAgent, taskB.id)
          if (!hasVerifyCall(messages, taskA.id)) {
            for (const c of toolChunks('lead_v_a', 'verify_environment', { mode: 'current', taskId: taskA.id, checkIds: ['unitA'] })) yield c
            return
          }
          if (bA.status !== 'completed') {
            for (const c of toolChunks('lead_c_a', 'team_task_update', { task_id: taskA.id, expected_revision: bA.revision, action: 'complete' })) yield c
            return
          }
          if (bB.status === 'pending') {
            for (const c of toolChunks('lead_claim_b', 'team_task_update', { task_id: taskB.id, expected_revision: bB.revision, action: 'claim' })) yield c
            return
          }
          if (!hasVerifyCall(messages, taskB.id)) {
            for (const c of toolChunks('lead_v_b', 'verify_environment', { mode: 'current', taskId: taskB.id, checkIds: ['unitB'] })) yield c
            return
          }
          if (bB.status !== 'completed') {
            for (const c of toolChunks('lead_c_b', 'team_task_update', { task_id: taskB.id, expected_revision: bB.revision, action: 'complete' })) yield c
            return
          }
          for (const c of textChunks('LEAD_ACCEPTANCE_DONE')) yield c
        }
      }

      ctx.llm.registerAdapter(['mock-lead-verify'], new ProbeAdapter())
      let handle
      for (let attempt = 0; attempt < 20; attempt++) {
        try {
          handle = await ctx.agents.create({
            meta: { cwd: spec.cwd },
            agentOptions: { provider: 'mock-lead-verify', model: 'm' },
            setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') },
          })
          break
        } catch (err) {
          if (!String(err?.message ?? err).includes('never started') || attempt === 19) throw err
          await new Promise(r => setTimeout(r, 300))
        }
      }
      const rootAgent = handle.agent
      await new Promise(r => setTimeout(r, 300))

      const runTool = async (name, args, ag = rootAgent) => {
        const res = await ctx.tools.execute({ calls: [{ name, arguments: args, callId: Math.random().toString(36).slice(2) }], agent: ag, signal: new AbortController().signal })
        const r = res.results[0]?.result ?? res.results[0]
        return { isError: Boolean(r?.isError), text: r?.content?.map(b => b.text ?? '').join('\n') ?? JSON.stringify(r) }
      }

      await runTool('team_task_create', { subject: 'task A', description: 'verify marker A', write_scopes: ['src/a'] })
      await runTool('team_task_create', { subject: 'task B', description: 'verify marker B', write_scopes: ['src/b'] })
      const ts = ctx.agentTeams.listTasks(rootAgent).filter(t => t.status !== 'deleted')
      taskA = ts[0]
      taskB = ts[1]
      for (const [t, checkId] of [[taskA, 'unitA'], [taskB, 'unitB']]) {
        await runTool('team_acceptance', {
          action: 'plan', taskId: t.id, mode: 'machine', role: 'builder',
          criteria: [{ id: 'c', description: checkId + ' passes', checkIds: [checkId] }],
          writeScopes: t.writeScopes,
        })
      }
      await runTool('team_orchestrate', { action: 'advance', taskIds: [taskA.id] })

      const childId = ctx.agentTeams.getTask(rootAgent, taskA.id).ownerId
      report.childId = childId
      let childAgent = ctx.agents.get(childId)
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 150))
        childAgent = childAgent ?? ctx.agents.get(childId)
        if (childAgent) {
          const evs = await childAgent.session.readEvents(0)
          const sentReport = evs.some(e => e.type === 'tool/call' && e.data?.name === 'send_message')
          const turns = evs.filter(e => e.type === 'turn/end').length
          if (sentReport && turns >= 3) break
        }
      }
      if (childAgent?.whenIdle) await childAgent.whenIdle()
      await new Promise(r => setTimeout(r, 400))

      const childEvents = childAgent ? await childAgent.session.readEvents(0) : []
      report.childApprovalPolicyOverride = ctx.approval.overrideOf(childAgent?.session)
      report.childHasNeverEvent = childEvents.some(e => e.type === 'approval/policy' && e.data?.policy === 'never')
      report.childApprovalAskedCount = childEvents.filter(e => e.type === 'approval/asked').length
      const childToolResults = childEvents.filter(e => e.type === 'tool/result').map(e => (e.data?.message?.content ?? []).map(b => b.text ?? '').join(''))
      report.childVerifyBlockedText = childToolResults.some(t => t.includes('BLOCKED') && t.includes('approval policy is "never"'))
      report.childCompletedAttempt = childEvents.some(e => e.type === 'tool/call' && e.data?.name === 'team_task_update')
      report.taskAStatusAfterBuilder = ctx.agentTeams.getTask(rootAgent, taskA.id).status
      report.markersBeforeLead = [existsSync(join(spec.cwd, 'proof-a.txt')), existsSync(join(spec.cwd, 'proof-b.txt'))]

      rootAgent.followup({
        role: 'user',
        content: [{ type: 'text', text: 'Lead orchestrates two tasks: verify each task separately with verify_environment({ taskId }) then complete each on the official board.' }],
        source: { kind: 'user' },
        id: 'lead-real-verify-turn',
      })
      for (let i = 0; i < 120; i++) {
        await new Promise(r => setTimeout(r, 150))
        const bA = ctx.agentTeams.getTask(rootAgent, taskA.id)
        const bB = ctx.agentTeams.getTask(rootAgent, taskB.id)
        if (bA.status === 'completed' && bB.status === 'completed') {
          await new Promise(r => setTimeout(r, 500))
          if (rootAgent.status !== 'running') break
        }
      }
      if (rootAgent.whenIdle) await Promise.race([rootAgent.whenIdle(), new Promise(r => setTimeout(r, 5000))])
      await new Promise(r => setTimeout(r, 400))

      const rootEvents = await rootAgent.session.readEvents(0)
      report.rootApprovalAsked = rootEvents.filter(e => e.type === 'approval/asked').map(e => e.data)
      report.rootApprovalDecided = rootEvents.filter(e => e.type === 'approval/decided').map(e => e.data)
      report.markersAfterLead = [existsSync(join(spec.cwd, 'proof-a.txt')), existsSync(join(spec.cwd, 'proof-b.txt'))]
      report.taskAFinalStatus = ctx.agentTeams.getTask(rootAgent, taskA.id).status
      report.taskBFinalStatus = ctx.agentTeams.getTask(rootAgent, taskB.id).status
      report.dispatchStatuses = replayDispatchStatuses(spec.cwd, [taskA.id, taskB.id])
      report.verifyToolResults = rootEvents.filter(e => e.type === 'tool/result').map(e => JSON.stringify(e.data).slice(0, 900))

      await handle.dispose()
      done({
        ok: report.childHasNeverEvent === true
          && report.childApprovalPolicyOverride === 'never'
          && report.childApprovalAskedCount === 0
          && report.childVerifyBlockedText === true
          && report.childCompletedAttempt === false
          && report.taskAStatusAfterBuilder === 'in_progress'
          && report.markersBeforeLead.every(x => x === false)
          && report.markersAfterLead.every(x => x === true)
          && report.taskAFinalStatus === 'completed'
          && report.taskBFinalStatus === 'completed'
          && report.rootApprovalAsked.length === 2
          && report.rootApprovalDecided.length === 2
          && report.rootApprovalDecided.every(d => d.outcome === 'allowed-once')
          && Object.values(report.dispatchStatuses).every(s => s === 'done'),
      })
    } catch (error) {
      report.error = String(error.stack || error)
      done({ ok: false })
    }
  }, 450)
}
