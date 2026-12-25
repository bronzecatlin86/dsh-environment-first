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
        for (const s of readdirSync(join(baseNm, e))) {
          const d = join(pdir, 'node_modules', e, s)
          if (!existsSync(d)) symlinkSync(join(baseNm, e, s), d, 'dir')
        }
      } else {
        const d = join(pdir, 'node_modules', e)
        if (!existsSync(d)) symlinkSync(join(baseNm, e), d, 'dir')
      }
    }
  }
}

export function runRealApprovalHostTests() {
  const { cliBin } = dshPaths()
  if (!existsSync(cliBin)) throw new Error('DSH CLI entry not found: ' + cliBin)
  const temp = mkdtempSync(join(tmpdir(), 'eft-real-approval-'))
  try {
    const home = join(temp, 'home')
    setupProfile(home)
    const ws = join(temp, 'ws')
    mkdirSync(join(ws, 'src', 'a'), { recursive: true })
    mkdirSync(join(ws, 'src', 'b'), { recursive: true })
    mkdirSync(join(ws, '.dsh'), { recursive: true })
    writeFileSync(join(ws, 'src', 'a', 'mod.js'), 'export const a = 1\n')
    writeFileSync(join(ws, 'src', 'b', 'mod.js'), 'export const b = 1\n')
    // Markers live OUTSIDE writeScopes so check side-effects prove execution without mutating the hashed scope.
    const mkCmd = marker => 'node -e "require(\'fs\').writeFileSync(\'' + marker + '\',\'verified\')"'
    writeFileSync(join(ws, '.dsh', 'verify.json'), JSON.stringify({
      schema: 2,
      checks: [
        { id: 'unitA', command: mkCmd('proof-a.txt'), kind: 'custom' },
        { id: 'unitB', command: mkCmd('proof-b.txt'), kind: 'custom' },
      ],
    }))

    const specFile = join(home, 'spec.json')
    const outFile = join(home, 'out.json')
    writeFileSync(specFile, JSON.stringify({ cwd: ws, outFile }))
    const patchFile = join(home, 'patch.yml')
    writeFileSync(patchFile, [
      '- insert:',
      '    - id: lead-verify-real-approval-probe',
      '      name: ' + JSON.stringify(pathToFileURL(join(HERE, 'probes/lead-verify-probe.mjs')).href),
      '      config:',
      '        specFile: ' + JSON.stringify(specFile),
      '        llmLibPath: ' + JSON.stringify(join(homedir(), 'Projects/deepseek-harness/packages/llm/llm/lib/index.js')),
      '',
    ].join('\n'))

    // Explicitly clear DSH_PERMISSION_MODE so dsh-base defaults to approval policy 'ask' for root sessions,
    // while delegated child sessions still pin their own 'never' override through the real approval service.
    const env = { ...process.env, DSH_HOME: home }
    delete env.DSH_PERMISSION_MODE
    try {
      execFileSync(process.execPath, [cliBin, '--profile', 'p', '--patch', patchFile], { env, cwd: ws, stdio: 'pipe', timeout: 90_000 })
    } catch (err) {
      const detail = existsSync(outFile) ? readFileSync(outFile, 'utf8') : String(err.stdout ?? '') + '\n' + String(err.stderr ?? '')
      throw new Error('real-approval host process failed: ' + detail)
    }
    const out = JSON.parse(readFileSync(outFile, 'utf8'))
    if (!out.ok) throw new Error('real-approval assertions failed: ' + JSON.stringify(out, null, 2))
    return out
  } finally {
    if (!process.env.ESS_KEEP_TEMP) rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const r = runRealApprovalHostTests()
    console.log('REAL APPROVAL HOST TEST PASSED', JSON.stringify({ rootAsks: r.rootApprovalAsked.length, childNever: r.childApprovalPolicyOverride, dispatchStatuses: r.dispatchStatuses }))
  } catch (e) {
    console.error('REAL APPROVAL HOST TEST FAILED', e)
    process.exit(1)
  }
}
