import { createRequire } from 'node:module'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = dirname(HERE)
const MODEL_ID = process.env.EFT_SMOKE_MODEL ?? 'example-model'
const PROVIDER_ID = process.env.EFT_SMOKE_PROVIDER ?? 'example-provider'

function findApiKey() {
  if (process.env.EFT_SMOKE_API_KEY) return process.env.EFT_SMOKE_API_KEY
  const credFile = process.env.EFT_CREDENTIALS_YAML ?? join(homedir(), '.dsh/.credentials.yaml')
  const text = readFileSync(credFile, 'utf8')
  const m = /^\s{2}EFT_API_KEY:\s*(\S+)\s*$/m.exec(text)
  if (!m) throw new Error('EFT_API_KEY not found and EFT_SMOKE_API_KEY env not set')
  return m[1]
}

export function runRealLlmSmoke({ budgetMs = 260_000, keepDir, usePool } = {}) {
  const cliPkg = process.env.DSH_CLI_PACKAGE_JSON ?? join(homedir(), 'Projects/deepseek-harness/apps/cli/package.json')
  const cliBin = process.env.DSH_CLI_ENTRY ?? join(dirname(cliPkg), 'lib/bin.js')
  const baseNm = process.env.DSH_BASE_NODE_MODULES ?? join(dirname(cliPkg), '../../packages/bundle/base/node_modules')
  const require = createRequire(cliPkg)
  const { initProfile } = require('@deepseek-ai/dsh-app-boot')
  const temp = keepDir ?? mkdtempSync(join(tmpdir(), 'eft-llm-smoke-'))
  mkdirSync(temp, { recursive: true })
  const home = join(temp, 'home')
  const ws = join(temp, 'ws')
  const pdir = join(home, 'profiles', 'smoke')
  mkdirSync(pdir, { recursive: true })
  initProfile(pdir, ['@deepseek-ai/dsh-base'])
  const pkg = JSON.parse(readFileSync(join(pdir, 'package.json'), 'utf8'))
  pkg.dsh = { profile: { bundles: ['@deepseek-ai/dsh-base', '@local/dsh-environment-first'] } }
  writeFileSync(join(pdir, 'package.json'), JSON.stringify(pkg, null, 2))
  mkdirSync(join(pdir, 'node_modules', '@local'), { recursive: true })
  symlinkSync(PKG_ROOT, join(pdir, 'node_modules', '@local', 'dsh-environment-first'), 'dir')
  for (const e of readdirSync(baseNm)) {
    if (e.startsWith('.')) continue
    if (e.startsWith('@')) {
      mkdirSync(join(pdir, 'node_modules', e), { recursive: true })
      for (const s of readdirSync(join(baseNm, e))) { const d = join(pdir, 'node_modules', e, s); if (!existsSync(d)) symlinkSync(join(baseNm, e, s), d, 'dir') }
    } else { const d = join(pdir, 'node_modules', e); if (!existsSync(d)) symlinkSync(join(baseNm, e), d, 'dir') }
  }
  const apiKey = findApiKey()
  mkdirSync(join(ws, 'src'), { recursive: true })
  mkdirSync(join(ws, 'test'), { recursive: true })
  mkdirSync(join(ws, '.dsh'), { recursive: true })
  writeFileSync(join(ws, 'package.json'), JSON.stringify({ name: 'slug-bug', private: true, type: 'module', scripts: { test: 'node --test test/*.test.js' } }, null, 2))
  writeFileSync(join(ws, 'src/slug.js'), ['export function slugify(input) {', '  return String(input).toLowerCase().replace(/\\s+/g, "-")', '}', ''].join('\n'))
  writeFileSync(join(ws, 'test/slug.test.js'), [
    "import test from 'node:test'",
    "import assert from 'node:assert/strict'",
    "import { slugify } from '../src/slug.js'",
    "test('slugify trims whitespace', () => { assert.equal(slugify('  Hello World  '), 'hello-world') })",
  ].join('\n') + '\n')
  writeFileSync(join(ws, '.dsh/verify.json'), JSON.stringify({ schema: 2, checks: [{ id: 'unit', command: 'node --test test/slug.test.js', kind: 'test', required: true }] }, null, 2))
  const driverConfig = join(temp, 'driver-config.json')
  writeFileSync(driverConfig, JSON.stringify({ ws, provider: PROVIDER_ID, model: MODEL_ID, budgetMs, outFile: join(temp, 'trace.json'), usePool }))
  const patchFile = join(temp, 'smoke.patch.yml')
  const patch = [
    '- id: llm-pi-ai',
    '  config:',
    '    providers:',
    '      ' + PROVIDER_ID + ':',
    '        displayName: Example',
    '        api: openai-completions',
    '        baseURL: ' + (process.env.EFT_SMOKE_BASE_URL ?? 'https://api.example.com/v1'),
    '        apiKeyEnv: EFT_SMOKE_API_KEY',
    '        models:',
    '          - id: ' + MODEL_ID,
    '            name: ' + MODEL_ID,
    '            contextWindow: 1000000',
    '            maxTokens: 8192',
    '- insert:',
    '    - id: eft-smoke-driver',
    '      name: ' + JSON.stringify(pathToFileURL(join(HERE, 'probes/llm-driver.mjs')).href),
    '      config:',
    '        configFile: ' + JSON.stringify(driverConfig),
    '',
  ].join('\n')
  writeFileSync(patchFile, patch)
  try {
    execFileSync(process.execPath, [cliBin, '--profile', 'smoke', '--patch', patchFile], {
      env: { ...process.env, DSH_HOME: home, EFT_SMOKE_API_KEY: apiKey }, cwd: ws, stdio: 'pipe', timeout: budgetMs + 60_000,
    })
  } catch (e) {
    return { temp, error: String(e.message || e), stderr: e.stderr?.toString?.()?.slice(-2000), trace: existsSync(join(temp, 'trace.json')) ? JSON.parse(readFileSync(join(temp, 'trace.json'), 'utf8')) : undefined }
  }
  const trace = JSON.parse(readFileSync(join(temp, 'trace.json'), 'utf8'))
  return { temp, trace }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const { temp, trace, error, stderr } = runRealLlmSmoke()
  console.log('TEMP_DIR=' + temp)
  if (error) console.error('ERROR:', error, stderr)
  console.log(JSON.stringify({ ok: trace?.ok, unitPass: trace?.unitPass, tasks: trace?.tasks, errors: trace?.errors, timeline: trace?.leadEvents?.filter(e => e.type !== 'result').map(e => ({ type: e.type, name: e.name, args: e.arguments?.slice(0, 200), text: e.text?.slice(0, 200) })) }, null, 2))
}
