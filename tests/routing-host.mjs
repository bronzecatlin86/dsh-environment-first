import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = dirname(HERE)
export function runRoutingHostTest() {
  const cliPkg = process.env.DSH_CLI_PACKAGE_JSON ?? join(homedir(), 'Projects/deepseek-harness/apps/cli/package.json')
  const cliBin = process.env.DSH_CLI_ENTRY ?? join(dirname(cliPkg), 'lib/bin.js')
  const baseNm = process.env.DSH_BASE_NODE_MODULES ?? join(dirname(cliPkg), '../../packages/bundle/base/node_modules')
  const require = createRequire(cliPkg)
  const { initProfile } = require('@deepseek-ai/dsh-app-boot')
  const temp = mkdtempSync(join(tmpdir(), 'eft-route-host-'))
  try {
    const home = join(temp, 'home'), pdir = join(home, 'profiles', 'p'), ws = join(temp, 'ws')
    mkdirSync(pdir, { recursive: true }); mkdirSync(join(ws, 'src'), { recursive: true }); mkdirSync(join(ws, '.dsh'), { recursive: true })
    initProfile(pdir, ['@deepseek-ai/dsh-base'])
    const pkg = JSON.parse(readFileSync(join(pdir, 'package.json'), 'utf8'))
    pkg.dsh = { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dsh-environment-first'] } }
    writeFileSync(join(pdir, 'package.json'), JSON.stringify(pkg, null, 2))
    mkdirSync(join(pdir, 'node_modules', '@local'), { recursive: true })
    symlinkSync(PKG_ROOT, join(pdir, 'node_modules', '@local', 'dsh-environment-first'), 'dir')
    for (const e of readdirSync(baseNm)) {
      if (e.startsWith('.')) continue
      if (e.startsWith('@')) { mkdirSync(join(pdir, 'node_modules', e), { recursive: true }); for (const s of readdirSync(join(baseNm, e))) { const d = join(pdir, 'node_modules', e, s); if (!existsSync(d)) symlinkSync(join(baseNm, e, s), d, 'dir') } }
      else { const d = join(pdir, 'node_modules', e); if (!existsSync(d)) symlinkSync(join(baseNm, e), d, 'dir') }
    }
    writeFileSync(join(ws, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node -e "process.exit(0)"', kind: 'custom' }] }))
    const specFile = join(home, 'spec.json'), outFile = join(home, 'out.json')
    writeFileSync(specFile, JSON.stringify({ cwd: ws, outFile }))
    const patch = ['- insert:', '    - id: routing-probe', '      name: ' + JSON.stringify(pathToFileURL(join(HERE, 'probes/routing-probe.mjs')).href), '      config:', '        specFile: ' + JSON.stringify(specFile), '        llmLibPath: ' + JSON.stringify(join(homedir(), 'Projects/deepseek-harness/packages/llm/llm/lib/index.js')), ''].join('\n')
    const patchFile = join(home, 'patch.yml')
    writeFileSync(patchFile, patch)
    execFileSync(process.execPath, [cliBin, '--profile', 'p', '--patch', patchFile], { env: { ...process.env, DSH_HOME: home }, cwd: ws, stdio: 'pipe', timeout: 60_000 })
    return JSON.parse(readFileSync(outFile, 'utf8'))
  } finally { rmSync(temp, { recursive: true, force: true }) }
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const r = runRoutingHostTest()
  console.log('ROUTING HOST TEST', r.ok ? 'PASSED' : 'FAILED', JSON.stringify(r))
  if (!r.ok) process.exit(1)
}
