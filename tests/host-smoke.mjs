import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = dirname(HERE)

function findDshCli() {
  const candidates = [
    process.env.DSH_CLI_ENTRY,
    join(homedir(), 'Projects/deepseek-harness/apps/cli/lib/bin.js'),
  ].filter(Boolean)
  for (const c of candidates) if (existsSync(c)) return c
  throw new Error('Set DSH_CLI_ENTRY to a built @deepseek-ai/dsh apps/cli/lib/bin.js to run the real Host smoke test')
}

function findBootRequire() {
  const cliPkg = process.env.DSH_CLI_PACKAGE_JSON ?? join(homedir(), 'Projects/deepseek-harness/apps/cli/package.json')
  if (existsSync(cliPkg)) return createRequire(cliPkg)
  return createRequire(import.meta.url)
}

const PROBE_SOURCE = `import { writeFileSync } from 'node:fs'
export const name = 'eft-smoke-probe'
export const inject = ['agents', 'agentTeams', 'subagents', 'tools', 'agentPresets', 'approval']
export function apply(ctx, config) {
  setTimeout(async () => {
    const report = { mode: config.mode }
    const done = extra => { writeFileSync(config.outFile, JSON.stringify({ ...report, ...extra }, null, 2)); process.exit(0) }
    try {
      ctx.approval.request = async () => 'allowed-once'
      const handle = config.mode === 'phase1'
        ? await ctx.agents.create({ sessionId: config.sessionId, meta: { cwd: config.workspace }, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'environment-first-team') } })
        : await ctx.agents.resume({ resumeSessionId: config.sessionId, setup: async agentCtx => { await ctx.agentPresets.mount(agentCtx, 'environment-first-team') } })
      const rootAgent = handle.agent
      await new Promise(r => setTimeout(r, 250))
      report.teamEnabled = ctx.agentTeams.isEnabled(rootAgent)
      const runTool = async (name, args) => {
        const res = await ctx.tools.execute({ calls: [{ name, arguments: args, callId: Math.random().toString(36) }], agent: rootAgent, signal: new AbortController().signal })
        const first = res.results[0]
        const text = first?.result?.content?.map(b => b.text ?? '').join('\\n') ?? first?.content?.map(b => b.text ?? '').join('\\n') ?? JSON.stringify(first)
        return { isError: Boolean(first?.result?.isError ?? first?.isError), text }
      }
      if (config.mode === 'phase1') {
        report.presets = (await ctx.agentPresets.list()).filter(p => String(p.id).startsWith('environment-first')).map(p => ({ id: p.id, broken: p.broken ?? null }))
        await runTool('team_task_create', { subject: 'machine task', description: 'd', write_scopes: ['src'] })
        await runTool('team_task_create', { subject: 'manual task', description: 'm' })
        const tasks = ctx.agentTeams.listTasks(rootAgent)
        report.machineId = tasks[0].id
        report.manualId = tasks[1].id
        await runTool('team_acceptance', { action: 'plan', taskId: report.machineId, mode: 'machine', criteria: [{ id: 'c1', description: 'unit passes', checkIds: ['unit'] }], writeScopes: ['src'] })
        await runTool('team_acceptance', { action: 'plan', taskId: report.manualId, mode: 'manual', criteria: [{ id: 'm1', description: 'docs reviewed' }] })
        let t = ctx.agentTeams.getTask(rootAgent, report.machineId)
        await runTool('team_task_update', { task_id: report.machineId, expected_revision: t.revision, action: 'claim' })
        t = ctx.agentTeams.getTask(rootAgent, report.machineId)
        const denied = await runTool('team_task_update', { task_id: report.machineId, expected_revision: t.revision, action: 'complete' })
        report.noCredDenied = denied.text.includes('cannot be marked completed') && ctx.agentTeams.getTask(rootAgent, report.machineId).status !== 'completed'
        const ver = await runTool('verify_environment', { mode: 'current', checkIds: ['unit'], taskId: report.machineId })
        report.verifyPass = ver.text.includes('Verify: PASS') && ver.text.includes('Recorded real machine verification results')
        t = ctx.agentTeams.getTask(rootAgent, report.machineId)
        await runTool('team_task_update', { task_id: report.machineId, expected_revision: t.revision, action: 'complete' })
        report.passAllowedComplete = ctx.agentTeams.getTask(rootAgent, report.machineId).status === 'completed'
        await handle.dispose()
        done({ ok: report.teamEnabled && report.noCredDenied && report.verifyPass && report.passAllowedComplete })
      } else if (config.mode === 'phase2') {
        report.restoredBoardTasks = ctx.agentTeams.listTasks(rootAgent).map(t => ({ id: t.id, status: t.status }))
        const statusOut = await runTool('team_acceptance', { action: 'status' })
        report.recoveredStatus = statusOut.text
        const machineOkInLedger = statusOut.text.includes('Credentials: VALID for current snapshot')
        const manual = ctx.agentTeams.getTask(rootAgent, config.manualId)
        const mComp = await runTool('team_task_update', { task_id: config.manualId, expected_revision: manual.revision, action: 'complete' })
        report.manualStillBlocked = mComp.text.includes('cannot be marked completed') && ctx.agentTeams.getTask(rootAgent, config.manualId).status !== 'completed'
        await handle.dispose()
        done({ ok: machineOkInLedger && report.manualStillBlocked })
      } else if (config.mode === 'phase3') {
        const statusOut = await runTool('team_acceptance', { action: 'status' })
        report.corruptStatusText = statusOut.text
        await runTool('team_task_create', { subject: 'new after corrupt', description: 'x' })
        const nt = ctx.agentTeams.listTasks(rootAgent).find(t => t.subject === 'new after corrupt')
        await runTool('team_acceptance', { action: 'plan', taskId: nt.id, mode: 'manual', criteria: [{ id: 'c', description: 'd' }] })
        const planAfter = await runTool('team_acceptance', { action: 'status' })
        await handle.dispose()
        done({ ok: statusOut.text.includes('unhealthy') || statusOut.text.includes('Ledger is unhealthy') || planAfter.text.includes('unhealthy') })
      }
    } catch (error) {
      report.error = error.stack ?? String(error)
      done({ ok: false })
    }
  }, 400)
}
`
function runHost(dshCli, home, outFile, workspace, mode, extraPatchLines = []) {
  rmSync(outFile, { force: true })
  const patchPath = join(dirname(outFile), 'patch-' + mode + '-' + Date.now() + '.yml')
  const probeUrl = pathToFileURL(join(dirname(outFile), 'probe.mjs')).href
  const ids = readFileSyncSafe(join(dirname(outFile), 'ids.json'))
  const patch = [
    '- insert:',
    '    - id: eft-smoke-probe',
    '      name: ' + JSON.stringify(probeUrl),
    '      config:',
    '        mode: ' + JSON.stringify(mode),
    '        workspace: ' + JSON.stringify(workspace),
    '        outFile: ' + JSON.stringify(outFile),
    '        machineId: ' + JSON.stringify(ids?.machineId),
    '        manualId: ' + JSON.stringify(ids?.manualId),
    '        sessionId: ' + JSON.stringify(ids?.sessionId),
    '',
  ].join('\n')
  writeFileSync(patchPath, patch)
  execFileSync(process.execPath, [dshCli, '--profile', 'eft-smoke', '--patch', patchPath], {
    env: { ...process.env, DSH_HOME: home },
    cwd: workspace,
    stdio: 'pipe',
    timeout: 45_000,
  })
  return JSON.parse(readFileSync(outFile, 'utf8'))
}

function readFileSyncSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { return undefined }
}

export async function runHostSmoke({ keepTemp = false } = {}) {
  const temp = mkdtempSync(join(tmpdir(), 'eft-host-smoke-'))
  const out = { temp, checks: {} }
  try {
    const require = findBootRequire()
    const { initProfile } = require('@deepseek-ai/dsh-app-boot')
    const home = join(temp, 'home')
    const profileDir = join(home, 'profiles', 'eft-smoke')
    mkdirSync(profileDir, { recursive: true })
    initProfile(profileDir, ['@deepseek-ai/dsh-base'])
    const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
    pkg.dsh = { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dsh-environment-first'] } }
    pkg.dependencies['@local/dsh-environment-first'] = 'link:' + PKG_ROOT
    writeFileSync(join(profileDir, 'package.json'), JSON.stringify(pkg, null, 2))
    mkdirSync(join(profileDir, 'node_modules', '@local'), { recursive: true })
    symlinkSync(PKG_ROOT, join(profileDir, 'node_modules', '@local', 'dsh-environment-first'), 'dir')
    // Link official deps resolvable from dsh-base
    const baseNm = process.env.DSH_BASE_NODE_MODULES ?? join(homedir(), 'Projects/deepseek-harness/packages/bundle/base/node_modules')
    if (existsSync(baseNm)) {
      for (const entry of (await import('node:fs')).readdirSync(baseNm)) {
        if (entry.startsWith('.')) continue
        if (entry.startsWith('@')) {
          mkdirSync(join(profileDir, 'node_modules', entry), { recursive: true })
          for (const sub of (await import('node:fs')).readdirSync(join(baseNm, entry))) {
            const dest = join(profileDir, 'node_modules', entry, sub)
            if (!existsSync(dest)) symlinkSync(join(baseNm, entry, sub), dest, 'dir')
          }
        } else {
          const dest = join(profileDir, 'node_modules', entry)
          if (!existsSync(dest)) symlinkSync(join(baseNm, entry), dest, 'dir')
        }
      }
    }
    writeFileSync(join(temp, 'probe.mjs'), PROBE_SOURCE)
    const ws = join(temp, 'ws')
    mkdirSync(join(ws, '.dsh'), { recursive: true })
    mkdirSync(join(ws, 'src'), { recursive: true })
    writeFileSync(join(ws, 'src/a.js'), 'export const a = 1\n')
    writeFileSync(join(ws, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node -e "process.exit(0)"', kind: 'custom' }] }))
    const dshCli = findDshCli()
    const r1pre = { sessionId: '11111111-1111-4111-8111-111111111111' }
    writeFileSync(join(temp, 'ids.json'), JSON.stringify(r1pre))
    const r1 = { ...runHost(dshCli, home, join(temp, 'r1.json'), ws, 'phase1'), sessionId: r1pre.sessionId }
    out.checks.phase1 = r1
    if (!r1.ok) throw new Error('phase1 failed: ' + JSON.stringify(r1) + ' TEMP=' + temp)
    // Verify corrupt ledger fails closed on fresh Host (phase3)
    writeFileSync(join(temp, 'ids.json'), JSON.stringify(r1))
    const r2 = runHost(dshCli, home, join(temp, 'r2.json'), ws, 'phase2')
    out.checks.phase2 = r2
    if (!r2.ok) throw new Error('phase2 failed: ' + JSON.stringify(r2))
    // Corrupt the JSONL file on disk and verify fail-closed in fresh Host (phase3)
    const ledgerDir = join(ws, '.dsh/team-ledger')
    const fileName = (await import('node:fs')).readdirSync(ledgerDir).find(f => f.endsWith('.jsonl'))
    writeFileSync(join(ledgerDir, fileName), 'CORRUPT FIRST LINE\n')
    // Reuse phase2 script with a special check via env? Simpler: phase2 with machine completion attempt expects refusal when unhealthy.
    const r3 = runHost(dshCli, home, join(temp, 'r3.json'), ws, 'phase3')
    out.checks.phase3CorruptDenied = r3.ok === true
    if (!out.checks.phase3CorruptDenied) throw new Error('corrupt ledger did not fail closed: ' + JSON.stringify(r3))
    return out
  } finally {
    if (!keepTemp) rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runHostSmoke().then(r => { console.log('HOST SMOKE PASSED', JSON.stringify(Object.keys(r.checks))) }).catch(e => { console.error('HOST SMOKE FAILED', e); process.exit(1) })
}
