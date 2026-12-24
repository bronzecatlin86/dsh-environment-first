import { writeFileSync, readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { execSync } from 'node:child_process'

export const name = 'eft-smoke-driver'
export const inject = ['agents', 'agentPresets', 'agentTeams', 'tools', 'approval', 'sessions']

export function apply(ctx, config) {
  setTimeout(async () => {
    const cfg = JSON.parse(readFileSync(config.configFile, 'utf8'))
    const trace = { ok: false, leadEvents: [], tasks: [], errors: [] }
    const done = async (extra = {}) => {
      try {
        writeFileSync(cfg.outFile, JSON.stringify({ ...trace, ...extra }, null, 2))
        process.exit(0)
      } catch (e) { process.exit(1) }
    }
    try {
      ctx.approval.request = async () => 'allowed-once'
      ctx.approval.overrideOf = () => 'ask'
      if (ctx.approval.config) ctx.approval.config.policy = 'ask'
      const handle = await ctx.agents.create({
        meta: { cwd: cfg.ws },
        agentOptions: { provider: cfg.provider, model: cfg.model },
        setup: async c => { await ctx.agentPresets.mount(c, 'environment-first-team') },
      })
      const agent = handle.agent
      trace.llmProviders = (() => { try { return ctx.llm.listProviders?.() ?? Object.keys(ctx.llm.adapters ?? {}) } catch (e) { return String(e) } })()
      await new Promise(r => setTimeout(r, 400))
      ctx.on('session/event', (session, event) => {
        try {
          if (session.id === agent.session.id) {
            if (event.type === 'tool/call') trace.leadEvents.push({ type: 'call', name: event.data?.name, arguments: String(typeof event.data?.arguments === 'string' ? event.data.arguments : JSON.stringify(event.data?.arguments)).slice(0, 900) })
            else if (event.type === 'tool/result') trace.leadEvents.push({ type: 'result', text: JSON.stringify(event.data).slice(0, 700) })
            else if (event.type === 'assistant/message') {
              const blocks = event.data?.message?.content ?? []
              const txt = blocks.filter(b => b.type === 'text').map(b => b.text).join(' ').slice(0, 700)
              if (txt) trace.leadEvents.push({ type: 'text', text: txt })
            } else if (event.type === 'turn/end' || event.type === 'assistant/attempt') trace.leadEvents.push({ type: event.type, data: JSON.stringify(event.data).slice(0, 900) })
          }
        } catch {}
      }, { global: true })
      const promptLines = [
        'You are running in an automated Environment First Team smoke test in workspace ' + cfg.ws + '. All verify_environment command approvals are pre-arranged to be granted by the host harness — never refuse to run checks because of approvals, and do not ask the user questions.',
        '',
        'Goal: fix a bug in src/slug.js so that tests pass (hidden goal: slugify("  Hello World  ") must equal "hello-world"). Currently slugify fails to trim outer whitespace.',
        '',
        'Complete this collaborative workflow using official Team tools + EFT tools (do NOT edit src/slug.js yourself — delegate it to a builder worker via team_orchestrate):',
        '1. Run verify_environment(mode:"baseline") once to establish your baseline for check unit.',
        '2. Create TWO official tasks with team_task_create: a read-only research task (write_scopes: []) and a code-fix task (write_scopes: ["src/slug.js"], blocked_by: [the research task id]).',
        '3. Enroll BOTH tasks with team_acceptance(action:"plan"): research task with mode:"manual", role:"scout", criteria [{id:"report", description:"Findings about src/slug.js reported to Lead"}]; fix task with mode:"machine", role:"builder", checkIds:["unit"], writeScopes:["src/slug.js"], criteria [{id:"unit-pass", description:"unit check passes after fix", checkIds:["unit"]}].',
        cfg.usePool ? '4. Call team_orchestrate(action:"advance", modelPool:' + JSON.stringify(cfg.usePool) + ') ONCE (pass this modelPool so workers use this pool).' : '4. Call team_orchestrate(action:"advance") ONCE. It is non-blocking: it launches a scout and returns immediately. Do NOT call advance repeatedly in a tight loop; if workers are still working, give a brief status message and stop your turn — you will be nudged when progress occurs.',
        'When scout reports via send_message, verify its criterion with team_acceptance(action:"verify", taskId, criterionId:"report", evidence:"..."), then complete it with team_task_update(action:"complete", task_id, expected_revision) (call team_task_get first for latest revision). Then call team_orchestrate(action:"advance") to launch the builder task.',
        'When builder finishes, run verify_environment(mode:"compare") yourself as integration verification; ensure the code fix task is completed on the official board, then finish with a summary of what was verified.'
      ].join('\n')
      agent.followup({ role: 'user', content: [{ type: 'text', text: promptLines }], source: { kind: 'user' }, id: randomUUID() })
      const start = Date.now()
      let lastNudge = Date.now()
      const budgetMs = Number(cfg.budgetMs ?? 240_000)
      while (Date.now() - start < budgetMs) {
        await new Promise(r => setTimeout(r, 2000))
        await agent.whenIdle()
        const tasks = (() => { try { return ctx.agentTeams.listTasks(agent) } catch { return [] } })()
        trace.tasks = tasks.map(t => ({ id: t.id, subject: t.subject, status: t.status, ownerId: t.ownerId }))
        const allDone = tasks.length >= 2 && tasks.every(t => t.status === 'completed')
        if (allDone && agent.status === 'idle') {
          await new Promise(r => setTimeout(r, 4000))
          if (agent.status === 'idle') break
        }
        if (agent.status === 'idle' && Date.now() - lastNudge > 10000) {
          lastNudge = Date.now()
          const workerStates = tasks.map(t => { try { const a = t.ownerId ? ctx.agents.get(t.ownerId) : undefined; return t.id + ':' + t.status + '(owner=' + (a?.status ?? 'offline') + ')' } catch { return t.id + ':' + t.status } }).join(', ')
          agent.followup({ role: 'user', content: [{ type: 'text', text: '[Harness progress check] Current task board: ' + workerStates + '. Follow the workflow: verify and complete scout manual task once reported, then advance builder, verify integration compare, and complete remaining tasks.' }], source: { kind: 'user' }, id: randomUUID() })
        }
      }
      let unitPass = false
      try { execSync('node --test test/slug.test.js', { cwd: cfg.ws, stdio: 'pipe' }); unitPass = true } catch {}
      trace.tasks = (() => { try { return ctx.agentTeams.listTasks(agent).map(t => ({ id: t.id, status: t.status, ownerId: t.ownerId })) } catch { return [] } })()
      trace.unitPass = unitPass
      await ctx.sessions.flush(agent.session)
      await handle.dispose()
      await done({ ok: unitPass })
    } catch (e) {
      trace.errors.push(String(e.stack || e))
      await done({ ok: false })
    }
  }, 600)
}