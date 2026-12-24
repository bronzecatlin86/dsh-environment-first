let LlmAdapterBase
import { writeFileSync, readFileSync } from 'node:fs'
function textChunks(text) { return [ { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text }, { type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }, { type: 'finish', reason: { kind: 'stop' } } ] }
function errChunks(msg) { return [ { type: 'finish', reason: { kind: 'error', failure: { message: msg, code: 'RATE_LIMIT' } } } ] }
export const name = 'routing-probe'
export const inject = ['agents', 'agentTeams', 'subagents', 'tools', 'agentPresets', 'llm', 'approval']
export async function apply(ctx, config) {
  LlmAdapterBase = (await import(config.llmLibPath)).LlmAdapter
  setTimeout(async () => {
    const spec = JSON.parse(readFileSync(config.specFile, 'utf8'))
    const report = { calledProviders: [], events: [] }
    const done = extra => { writeFileSync(spec.outFile, JSON.stringify({ ...report, ...extra }, null, 2)); process.exit(0) }
    try {
      ctx.approval.request = async () => 'allowed-once'
      ctx.approval.overrideOf = () => 'ask'
      class ProbeAdapter extends LlmAdapterBase {
        constructor(failWith429) { super(); this.failWith429 = failWith429 }
        async resolveModel(provider, model) { return { provider, id: model, name: model } }
        async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: opts => this.stream(opts) } }
        async *stream(opts) {
          report.calledProviders.push(this.failWith429 ? 'p-fail' : 'p-ok')
          // Root Lead model is not driven by stream unless prompted; we only drive child prompts here.
          for (const c of (this.failWith429 ? errChunks('429 Too Many Requests: rate limit exceeded') : textChunks('READY'))) yield c
        }
      }
      ctx.llm.registerAdapter(['p-fail'], new ProbeAdapter(true))
      ctx.llm.registerAdapter(['p-ok'], new ProbeAdapter(false))
      const handle = await ctx.agents.create({
        meta: { cwd: spec.cwd }, agentOptions: { provider: 'p-ok', model: 'lead-m' },
        setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') },
      })
      const rootAgent = handle.agent
      await new Promise(r => setTimeout(r, 300))
      const runTool = async (name, args) => {
        const res = await ctx.tools.execute({ calls: [{ name, arguments: args, callId: Math.random().toString(36).slice(2) }], agent: rootAgent, signal: new AbortController().signal })
        const r = res.results[0]?.result ?? res.results[0]
        return { isError: Boolean(r?.isError), text: r?.content?.map(b => b.text ?? '').join('\n') ?? JSON.stringify(r) }
      }
      // Create two independent enrolled machine tasks (non-overlapping writeScopes)
      await runTool('team_task_create', { subject: 'task A', description: 'a', write_scopes: ['src/a.js'] })
      await runTool('team_task_create', { subject: 'task B', description: 'b', write_scopes: ['src/b.js'] })
      const ts = ctx.agentTeams.listTasks(rootAgent)
      for (const t of ts) await runTool('team_acceptance', { action: 'plan', taskId: t.id, mode: 'machine', role: 'builder', criteria: [{ id: 'c', description: 'pass', checkIds: ['unit'] }], writeScopes: t.writeScopes })
      // First advance with pool p1, p2 (all tasks use role builder so p1 coding chosen first)
      report.adv1 = (await runTool('team_orchestrate', { action: 'advance', taskIds: [ts[0].id], modelPool: [
        { provider: 'p-fail', model: 'm1', strengths: ['coding'], costTier: 2 },
        { provider: 'p-ok', model: 'm2', strengths: ['coding'], costTier: 2 },
      ] })).text
      // Wait for first worker to hit 429 so route_health records overload
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 150))
        const status = await runTool('team_orchestrate', { action: 'status' })
        // Check ledger routes by dispatching next task and inspecting model chosen
      }
      report.adv2 = (await runTool('team_orchestrate', { action: 'advance', taskIds: [ts[1].id] })).text
      await new Promise(r => setTimeout(r, 800))
      await handle.dispose()
      const usedFailForSecond = report.adv2.includes('model p-fail/m1')
      done({ ok: report.adv1.includes('model p-fail/m1') && report.adv2.includes('model p-ok/m2') && !usedFailForSecond, adv1: report.adv1.slice(0, 300), adv2: report.adv2.slice(0, 300), called: report.calledProviders })
    } catch (e) { report.error = String(e.stack || e); done({ ok: false }) }
  }, 450)
}