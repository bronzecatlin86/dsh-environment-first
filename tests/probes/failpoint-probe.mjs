let LlmAdapterBase = globalThis.__LlmAdapter
import { writeFileSync, readFileSync } from 'node:fs'
export const name = 'm2-failpoint-probe'
export const inject = ['agents', 'agentTeams', 'subagents', 'tools', 'agentPresets', 'llm', 'approval']
function textChunks(text) { return [ { type: 'block-start', index: 0, blockType: 'text' }, { type: 'text-delta', index: 0, text }, { type: 'block-end', index: 0, block: { type: 'text', text } }, { type: 'usage', usage: { inputTokens: 10, outputTokens: 5 } }, { type: 'finish', reason: { kind: 'stop' } } ] }
export async function apply(ctx, config) {
  if (!LlmAdapterBase) LlmAdapterBase = (await import(config.llmLibPath)).LlmAdapter
  setTimeout(async () => {
    const spec = JSON.parse(readFileSync(config.specFile, 'utf8'))
    const report = { mode: spec.mode, failpoint: spec.failpoint }
    const done = extra => { writeFileSync(spec.outFile, JSON.stringify({ ...report, ...extra }, null, 2)); process.exit(0) }
    try {
      let approvalCount = 0
      let holdNextApproval = null
      ctx.approval.request = async () => {
        approvalCount++
        if (holdNextApproval) { await holdNextApproval; holdNextApproval = null }
        return 'allowed-once'
      }
      ctx.approval.overrideOf = () => 'ask'
      class TestAdapter extends LlmAdapterBase {
        async resolveModel(provider, model) { return { provider, id: model, name: model } }
        async prepareCall(provider, model) { return { model: await this.resolveModel(provider, model), stream: opts => this.stream(opts) } }
        async *stream(opts) { for (const c of textChunks(opts.messages?.some(m => JSON.stringify(m).includes('Stand by')) ? 'READY' : 'working on assigned task...')) yield c }
      }
      ctx.llm.registerAdapter(['mock-m2'], new TestAdapter())
      const handle = spec.mode === 'crash'
        ? await ctx.agents.create({ sessionId: spec.sessionId, meta: { cwd: spec.cwd }, agentOptions: { provider: 'mock-m2', model: 'm' }, setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') } })
        : await ctx.agents.resume({ resumeSessionId: spec.sessionId, agentOptions: { provider: 'mock-m2', model: 'm' }, setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') } })
      const rootAgent = handle.agent
      await new Promise(r => setTimeout(r, 200))
      const runTool = async (name, args, ag = rootAgent) => {
        const res = await ctx.tools.execute({ calls: [{ name, arguments: args, callId: Math.random().toString(36).slice(2) }], agent: ag, signal: new AbortController().signal })
        const r = res.results[0]?.result ?? res.results[0]
        return { isError: Boolean(r?.isError), text: r?.content?.map(b => b.text ?? '').join('\n') ?? JSON.stringify(r) }
      }
      if (spec.mode === 'crash') {
        await runTool('team_task_create', { subject: 'impl task', description: 'do work', write_scopes: ['src'] })
        const tid = ctx.agentTeams.listTasks(rootAgent)[0].id
        await runTool('team_acceptance', { action: 'plan', taskId: tid, mode: 'machine', criteria: [{ id: 'c1', description: 'passes', checkIds: ['unit'] }], writeScopes: ['src'] })
        globalThis.__EFT_TEST_FAILPOINT__ = spec.failpoint
        const adv = await runTool('team_orchestrate', { action: 'advance' })
        globalThis.__EFT_TEST_FAILPOINT__ = undefined
        report.crashedAtFailpoint = adv.text.includes('INJECTED_FAILPOINT:' + spec.failpoint)
        if (resumedHandle) await resumedHandle.dispose()
        await handle.dispose()
        done({ crashedAtFailpoint: report.crashedAtFailpoint, adv: adv.text.slice(0, 200) })
      } else if (spec.mode === 'recover') {
        report.recoverBoardCount0 = (() => { try { return ctx.agentTeams.listTasks(rootAgent).length } catch (e) { return 'ERR:' + e.message } })()
        report.recoverTeamEnabled = ctx.agentTeams.isEnabled(rootAgent)
        await new Promise(r => setTimeout(r, 700))
        const adv = await runTool('team_orchestrate', { action: 'advance' })
        report.recoverAdvanceText = adv.text
        await new Promise(r => setTimeout(r, 600))
        const board = ctx.agentTeams.listTasks(rootAgent).filter(t => t.status !== 'deleted')
        report.boardCount = board.length
        const b0 = board[0]
        let childAgent = ctx.agents.get(b0?.ownerId)
        let resumedHandle
        if (!childAgent && b0?.ownerId) { resumedHandle = await ctx.agents.resume({ resumeSessionId: b0.ownerId, agentOptions: { provider: 'mock-m2', model: 'm' }, setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') } }); childAgent = resumedHandle.agent }
        if (childAgent) {
          const beforeA = approvalCount
          const noKey = await runTool('verify_environment', { mode: 'current', taskId: b0.id }, childAgent)
          const badKey = await runTool('verify_environment', { mode: 'current', taskId: b0.id, dispatchKey: 'EFT-DK:stale-wrong' }, childAgent)
          report.noKeyRefused = noKey.text.includes('Zero commands were executed') && approvalCount === beforeA
          report.badKeyRefused = badKey.text.includes('Zero commands were executed') && approvalCount === beforeA
          const evs = await childAgent.session.readEvents(0)
          const m = /EFT-DK:[a-zA-Z0-9:-]+/.exec(JSON.stringify(evs))
          report.extractedKey = m?.[0]
          if (m) {
            const good = await runTool('verify_environment', { mode: 'current', taskId: b0.id, dispatchKey: m[0] }, childAgent)
            report.goodVerify = good.text.slice(-200)
            const stAfterCred = await runTool('team_orchestrate', { action: 'status' })
            report.credentialsValidAfterGoodRun = stAfterCred.text.includes('Credentials: VALID for current snapshot'); report.statusDetail = stAfterCred.text.slice(0, 700)
          }
        }
        await handle.dispose()
        done({ ok: report.noKeyRefused === true && report.badKeyRefused === true && report.credentialsValidAfterGoodRun === true && report.boardCount === 1, goodVerify: report.goodVerify })
      }
    } catch (error) { report.error = String(error.stack || error); done({ ok: false }) }
  }, 450)
}