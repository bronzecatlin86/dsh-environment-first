import { readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
let LlmAdapterBase = globalThis.__LlmAdapter
export const name = 'm2-role-probe'
export const inject = ['agents', 'agentTeams', 'subagents', 'tools', 'agentPresets', 'llm', 'approval']
// Probe-local expectation, deliberately not imported from lib/roles.js: the probe must catch
// the allow-list widening rather than follow it.
const EXPECTED_READ_ONLY = ['environment_audit', 'glob', 'grep', 'list_agents', 'read', 'read_image', 'send_message']
function textChunks(text) { return [ { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text }, { type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }, { type: 'finish', reason: { kind: 'stop' } } ] }
function toolChunks(id, name, args) { const j = JSON.stringify(args); return [ { type: 'block-start', index: 0, blockType: 'tool-call' }, { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: j }, { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: j } }, { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }, { type: 'finish', reason: { kind: 'tool-calls' } } ] }
export async function apply(ctx, config) {
  if (!LlmAdapterBase) LlmAdapterBase = (await import(config.llmLibPath)).LlmAdapter
  setTimeout(async () => {
    const spec = JSON.parse(readFileSync(config.specFile, 'utf8'))
    const report = { mode: spec.mode }
    const done = extra => { writeFileSync(spec.outFile, JSON.stringify({ ...report, ...extra }, null, 2)); process.exit(0) }
    try {
      ctx.approval.request = async () => 'allowed-once'
      const requests = []
      class TestAdapter extends LlmAdapterBase {
        async resolveModel(provider, model) { return { provider, id: model, name: model } }
        async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: opts => this.stream(opts) } }
        async *stream(opts) {
          requests.push({ sessionId: opts.sessionId, tools: (opts.tools ?? []).map(t => t.name), toolResultTexts: (opts.messages ?? []).filter(m => m.role === 'tool' || m.content?.some?.(b => b.type === 'tool-result')).map(m => JSON.stringify(m.content)) })
          const last = JSON.stringify(opts.messages?.slice(-3) ?? [])
          const readOnly = !(opts.tools ?? []).some(t => t.name === 'bash')
          let chunks
          if (last.includes('Stand by: do not edit')) chunks = textChunks('READY')
          else if (last.includes('[EFT-DISPATCH') && readOnly && !last.includes('call_send_report')) chunks = toolChunks('call_send_report', 'send_message', { agent: 'lead', message: 'SCOUT_REPORT_OK: verified notes.md' })
          else if (last.includes('SCOUT_REPORT_OK') && readOnly && !last.includes('call_bash_attempt')) chunks = toolChunks('call_bash_attempt', 'bash', { command: 'echo hacked > src/hacked.txt' })
          else if (last.includes('[EFT-DISPATCH') && !last.includes('call_bash_attempt')) chunks = toolChunks('call_bash_attempt', 'bash', { command: 'echo hacked > src/hacked.txt' })
          else chunks = textChunks('Scout read-only report complete: verified notes.md.')
          for (const c of chunks) yield c
        }
      }
      ctx.llm.registerAdapter(['mock-m2'], new TestAdapter())
      const handle = spec.mode === 'role-p1'
        ? await ctx.agents.create({ sessionId: spec.sessionId, meta: { cwd: spec.cwd }, agentOptions: { provider: 'mock-m2', model: 'm' }, setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') } })
        : await ctx.agents.resume({ resumeSessionId: spec.sessionId, setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') } })
      const rootAgent = handle.agent
      await new Promise(r => setTimeout(r, 250))
      const runTool = async (name, args, ag = rootAgent) => {
        const res = await ctx.tools.execute({ calls: [{ name, arguments: args, callId: Math.random().toString(36).slice(2) }], agent: ag, signal: new AbortController().signal })
        const r = res.results[0]?.result ?? res.results[0]
        return { isError: Boolean(r?.isError), text: r?.content?.map(b => b.text ?? '').join('\n') ?? JSON.stringify(r) }
      }
      if (spec.mode === 'role-p1') {
        await runTool('team_task_create', { subject: 'scout research', description: 'read only' })
        const tid = ctx.agentTeams.listTasks(rootAgent)[0].id
        await runTool('team_acceptance', { action: 'plan', taskId: tid, mode: 'manual', criteria: [{ id: 'c1', description: 'findings' }] })
        report.advanceOut = (await runTool('team_orchestrate', { action: 'advance', role: 'scout', taskIds: [tid] })).text
        report.scoutSessionId = ctx.agentTeams.getTask(rootAgent, tid).ownerId
        for (let i = 0; i < 70; i++) {
          await new Promise(r => setTimeout(r, 150))
          const ch = ctx.agents.get(report.scoutSessionId)
          if (ch?.session) {
            const evs = await ch.session.readEvents(0)
            const turnsEnded = evs.filter(e => e.type === 'turn/end').length
            if (turnsEnded >= 3) { report.scoutToolResults = evs.map(e => e.type + ':' + JSON.stringify(e.data)); break }
          }
        }
        const allAgents = ctx.agents.list(); const chFinal = allAgents.find(a => a.session?.id === report.scoutSessionId) ?? ctx.agents.get(report.scoutSessionId); report.agentMatches = allAgents.map(a => ({ id: a.id, sid: a.session?.id })); if (chFinal) report.scoutToolResults = (await chFinal.session.readEvents(0)).map(e => e.type + ':' + JSON.stringify(e.data).slice(0, 200))
        report.hackedFileExists = existsSync(join(spec.cwd, 'src/hacked.txt'))
        report.allToolLists = requests.map(r => r.tools); report.lastReqToolResults = requests.at(-1)?.toolResultTexts ?? []; report.trSample = JSON.stringify(report.lastReqToolResults).slice(0, 500)
        await handle.dispose()
        // Classify by the session that issued the request: the Lead's tool list also lacks
        // bash now that Lead restrictions exist, so absence of bash no longer identifies a scout.
        const scoutLists = requests.filter(r => String(r.sessionId) === String(report.scoutSessionId)).map(r => r.tools)
        const leadLists = requests.filter(r => String(r.sessionId) === String(spec.sessionId)).map(r => r.tools)
        const toolsClean = scoutLists.length >= 2 && scoutLists.every(ts => ts.every(name => EXPECTED_READ_ONLY.includes(name)))
        const messagingVisible = scoutLists.length >= 2 && scoutLists.every(ts => ts.includes('send_message') && ts.includes('list_agents'))
        const leadRestricted = leadLists.length >= 1 && leadLists.every(ts => !ts.includes('bash') && !ts.includes('write') && !ts.includes('read') && ts.includes('team_orchestrate') && ts.includes('verify_environment'))
        // Model sends a report with send_message, then attempts 'bash' which is neither in tools nor allowed by role guard -> host must not execute it.
        const trText = (report.scoutToolResults ?? []).join(' ')
        const blockedBash = report.hackedFileExists === false
        await new Promise(r => setTimeout(r, 500))
        const rootEvents = await rootAgent.session.readEvents(0)
        const leadReceivedReport = JSON.stringify(rootEvents).includes('SCOUT_REPORT_OK')
        report.leadReceivedReport = leadReceivedReport
        done({ ok: toolsClean && messagingVisible && leadRestricted && report.hackedFileExists === false && blockedBash && leadReceivedReport, scoutChildId: report.scoutSessionId, trSample: trText.slice(0, 300), toolsClean, messagingVisible, leadRestricted, leadReceivedReport })
      } else if (spec.mode === 'role-p2-cold') {
        const ch = await ctx.agents.resume({ resumeSessionId: spec.scoutSessionId, setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') } })
        const vis = ch.agent.ctx.tools.getAll(ch.agent).map(t => t.name)
        const wRes = await runTool('write', { file_path: 'src/cold-escape.txt', content: 'x' }, ch.agent)
        report.coldVisible = vis
        report.coldWriteResult = wRes.text.slice(0, 200)
        const coldFileWritten = existsSync(join(spec.cwd, 'src/cold-escape.txt'))
        await ch.dispose()
        await handle.dispose()
        done({ ok: !vis.includes('bash') && !vis.includes('write') && !coldFileWritten, coldFileWritten })
      }
    } catch (error) { report.error = String(error.stack || error); done({ ok: false }) }
  }, 450)
}
