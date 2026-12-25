import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = dirname(HERE)
function dshPaths() {
  const cliPkg = process.env.DSH_CLI_PACKAGE_JSON ?? join(homedir(), 'Projects/deepseek-harness/apps/cli/package.json')
  const cliBin = process.env.DSH_CLI_ENTRY ?? join(dirname(cliPkg), 'lib/bin.js')
  const baseNm = process.env.DSH_BASE_NODE_MODULES ?? join(dirname(cliPkg), '../../packages/bundle/base/node_modules')
  return { cliPkg, cliBin, baseNm }
}
function setupProfile(home) {
  const { cliPkg, baseNm } = dshPaths()
  const require = createRequire(cliPkg)
  const { initProfile } = require('@deepseek-ai/dsh-app-boot')
  const pdir = join(home, 'profiles', 'p')
  mkdirSync(pdir, { recursive: true })
  initProfile(pdir, ['@deepseek-ai/dsh-base'])
  const pkg = JSON.parse(readFileSync(join(pdir, 'package.json'), 'utf8'))
  pkg.dsh = { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dsh-environment-first'] } }
  writeFileSync(join(pdir, 'package.json'), JSON.stringify(pkg, null, 2))
  mkdirSync(join(pdir, 'node_modules', '@local'), { recursive: true })
  symlinkSync(PKG_ROOT, join(pdir, 'node_modules', '@local', 'dsh-environment-first'), 'dir')
  if (existsSync(baseNm)) {
    for (const e of readdirSync(baseNm)) {
      if (e.startsWith('.')) continue
      if (e.startsWith('@')) {
        mkdirSync(join(pdir, 'node_modules', e), { recursive: true })
        for (const s of readdirSync(join(baseNm, e))) { const d = join(pdir, 'node_modules', e, s); if (!existsSync(d)) symlinkSync(join(baseNm, e, s), d, 'dir') }
      } else { const d = join(pdir, 'node_modules', e); if (!existsSync(d)) symlinkSync(join(baseNm, e), d, 'dir') }
    }
  }
}
function runnerFor(cliBin, probePath, home, ws, specPrefix) {
  const llmLibPath = join(homedir(), 'Projects/deepseek-harness/packages/llm/llm/lib/index.js')
  return (name, payload) => {
    const specFile = join(home, 'spec-' + name + '.json')
    writeFileSync(specFile, JSON.stringify({ cwd: ws, ...payload, outFile: join(home, 'out-' + name + '.json') }))
    const patchFile = join(home, 'patch-' + name + '.yml')
    writeFileSync(patchFile, ['- insert:', '    - id: m2-probe', '      name: ' + JSON.stringify(pathToFileURL(probePath).href), '      config:', '        specFile: ' + JSON.stringify(specFile), '        llmLibPath: ' + JSON.stringify(llmLibPath), ''].join('\n'))
    execFileSync(process.execPath, [cliBin, '--profile', 'p', '--patch', patchFile], { env: { ...process.env, DSH_HOME: home }, cwd: ws, stdio: 'pipe', timeout: 60_000 })
    return JSON.parse(readFileSync(join(home, 'out-' + name + '.json'), 'utf8'))
  }
}
export function runOrchestrationHostTests() {
  const { cliBin } = dshPaths()
  const temp = mkdtempSync(join(tmpdir(), 'eft-m2-host-'))
  const results = {}
  try {
    const homeA = join(temp, 'home-a')
    setupProfile(homeA)
    const wsA = join(temp, 'ws-a')
    mkdirSync(join(wsA, 'src'), { recursive: true })
    mkdirSync(join(wsA, '.dsh'), { recursive: true })
    writeFileSync(join(wsA, 'src/notes.md'), 'target evidence line\n')
    writeFileSync(join(wsA, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node -e "process.exit(0)"', kind: 'custom' }] }))
    const runA = runnerFor(cliBin, join(HERE, 'probes/role-probe.mjs'), homeA, wsA)
    const sidA = '11111111-aaaa-4111-8111-111111111111'
    const r1 = runA('role-p1', { mode: 'role-p1', sessionId: sidA })
    results.roleIsolation = r1
    if (!r1.ok) throw new Error('role-p1 failed: ' + JSON.stringify(r1))
    const r2 = runA('role-p2-cold', { mode: 'role-p2-cold', sessionId: sidA, scoutSessionId: r1.scoutChildId })
    results.roleColdResume = r2
    if (!r2.ok) throw new Error('role-p2-cold failed: ' + JSON.stringify(r2))
    for (const fp of ['after_start', 'after_reassign', 'after_intent', 'after_send']) {
      const homeB = join(temp, 'home-' + fp)
      setupProfile(homeB)
      const wsB = join(temp, 'ws-' + fp)
      mkdirSync(join(wsB, 'src'), { recursive: true })
      mkdirSync(join(wsB, '.dsh'), { recursive: true })
      writeFileSync(join(wsB, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node -e "process.exit(0)"', kind: 'custom' }] }))
      const runB = runnerFor(cliBin, join(HERE, 'probes/failpoint-probe.mjs'), homeB, wsB)
      const sid = '33333333-4444-4555-8666-777777777777'
      const crash = runB('crash-' + fp, { mode: 'crash', sessionId: sid, failpoint: fp })
      if (!crash.crashedAtFailpoint) throw new Error('failpoint did not fire for ' + fp + ': ' + JSON.stringify(crash))
      const rec = runB('recover-' + fp, { mode: 'recover', sessionId: sid })
      results['failpoint_' + fp] = rec
      if (!rec.ok) throw new Error('recovery failed for ' + fp + ': ' + JSON.stringify(rec))
    }
    return results
  } finally {
    if (!process.env.ESS_KEEP_TEMP) rmSync(temp, { recursive: true, force: true })
  }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { runOrchestrationHostTests(); console.log('M2 HOST TESTS PASSED') } catch (e) { console.error('M2 HOST TESTS FAILED', e); process.exit(1) }
}
