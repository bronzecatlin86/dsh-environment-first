import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'

export const MARKER_FILE = '.dsh/verify.json'
export const CURRENT_SCHEMA = 2

const CHECK_KINDS = new Set(['syntax', 'typecheck', 'lint', 'test', 'build', 'custom'])
const CHECK_COSTS = new Set(['quick', 'full', 'unknown'])
const CHECK_SCOPES = new Set(['local', 'project', 'ci'])
const GUARD_MODES = new Set(['off', 'advisory', 'enforce'])

const SEMANTIC_FILES = [
  'package.json',
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'tsconfig.json',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  '.eslintrc',
  '.eslintrc.json',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.yml',
  '.eslintrc.yaml',
  'vitest.config.ts',
  'vitest.config.mts',
  'vitest.config.js',
  'vitest.config.mjs',
  'pytest.ini',
  'pyproject.toml',
  'requirements.txt',
  'setup.cfg',
  'ruff.toml',
  '.ruff.toml',
  'mypy.ini',
  '.dsh/verify.mjs',
  '.dsh/verify.py',
]

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/** Deterministic JSON with object keys sorted. */
export function stableStringify(value) {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stableStringify(value[key])).join(',') + '}'
  }
  return JSON.stringify(value)
}

function safeRelativePath(value) {
  if (typeof value !== 'string' || value.trim() === '') return '.'
  const normalized = value.trim().replaceAll('\\', '/')
  if (isAbsolute(normalized) || normalized.split('/').includes('..')) return undefined
  return normalized
}

function normalizePrerequisites(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') return undefined
    if (item.kind === 'node-module') {
      const name = typeof item.name === 'string' ? item.name.trim() : ''
      if (name === '' || name.startsWith('/') || name.split('/').includes('..')) return undefined
      out.push({ kind: 'node-module', name })
    } else if (item.kind === 'file') {
      const path = safeRelativePath(item.path)
      if (path === undefined || path === '.') return undefined
      out.push({ kind: 'file', path })
    } else {
      return undefined
    }
  }
  return out
}

/**
 * Normalize one check to the schema-2 execution shape.
 * Returns `undefined` for an unusable check.
 */
export function normalizeCheck(raw) {
  if (raw === null || typeof raw !== 'object') return undefined
  if (typeof raw.command !== 'string' || raw.command.trim() === '') return undefined
  const command = raw.command.trim()
  const id = typeof raw.id === 'string' && raw.id.trim() !== ''
    ? raw.id.trim()
    : command.slice(0, 40)
  const kind = CHECK_KINDS.has(raw.kind) ? raw.kind : 'custom'
  const cost = CHECK_COSTS.has(raw.cost)
    ? raw.cost
    : (kind === 'test' || kind === 'build' ? 'full' : 'unknown')
  const scope = CHECK_SCOPES.has(raw.scope) ? raw.scope : 'local'
  const cwd = safeRelativePath(raw.cwd)
  if (cwd === undefined) return undefined
  const prerequisites = normalizePrerequisites(raw.prerequisites)
  if (prerequisites === undefined) return undefined
  const timeout = Number.isFinite(raw.timeoutMs) ? Math.trunc(raw.timeoutMs) : 180_000
  return {
    id,
    kind,
    command,
    cwd,
    required: raw.required !== false,
    timeoutMs: Math.min(Math.max(timeout, 1_000), 600_000),
    cost,
    scope,
    prerequisites,
    source: typeof raw.source === 'string' && raw.source.trim() !== '' ? raw.source.trim() : 'manifest',
  }
}

export function normalizeChecks(raw) {
  if (!Array.isArray(raw)) return []
  const checks = []
  const seen = new Set()
  for (const item of raw) {
    const check = normalizeCheck(item)
    if (check === undefined || seen.has(check.id)) continue
    seen.add(check.id)
    checks.push(check)
  }
  return checks
}

export function normalizeGuard(raw, checks = []) {
  const known = new Set(checks.map(check => check.id))
  const requested = Array.isArray(raw?.checks) ? raw.checks.filter(id => typeof id === 'string' && known.has(id)) : []
  const guardChecks = [...new Set(requested)]
  const mode = GUARD_MODES.has(raw?.mode)
    ? raw.mode
    : (raw?.enabled === false ? 'off' : 'advisory')
  const max = Number.isInteger(raw?.maxContinuations) ? raw.maxContinuations : 1
  const budget = Number.isFinite(raw?.budgetMs) ? Math.trunc(raw.budgetMs) : 60_000
  return {
    enabled: raw?.enabled !== false && mode !== 'off',
    mode,
    checks: guardChecks,
    maxContinuations: Math.min(Math.max(max, 0), 5),
    budgetMs: Math.min(Math.max(budget, 0), 300_000),
  }
}

function unusable(reason, extra = {}) {
  return {
    present: true,
    supported: false,
    executable: false,
    legacy: false,
    raw: undefined,
    manifest: undefined,
    issues: [reason],
    error: reason,
    ...extra,
  }
}

/**
 * Read and normalize the project manifest. v1 is readable without rewriting it;
 * unknown schemas are refused. The returned `executable` flag is authoritative
 * for automatic and tool-driven check execution.
 */
export function readManifest(root) {
  const file = join(root, MARKER_FILE)
  if (!existsSync(file)) {
    return {
      present: false,
      supported: true,
      executable: false,
      legacy: false,
      raw: undefined,
      manifest: undefined,
      issues: [],
      error: undefined,
    }
  }

  let raw
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'))
  } catch (error) {
    return unusable('existing ' + MARKER_FILE + ' is unreadable: ' + (error instanceof Error ? error.message : String(error)))
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return unusable('existing ' + MARKER_FILE + ' is not a JSON object')
  }

  const schema = raw.schema === undefined ? 1 : raw.schema
  if (schema !== 1 && schema !== CURRENT_SCHEMA) {
    return unusable('unsupported verification schema: ' + String(schema) + ' (supported: 1, ' + CURRENT_SCHEMA + ')', { raw })
  }

  const issues = []
  let normalized = []
  const seen = new Set()
  for (const item of Array.isArray(raw.checks) ? raw.checks : []) {
    const check = normalizeCheck(item)
    if (check === undefined) {
      issues.push('invalid check entry: ' + (typeof item?.id === 'string' ? item.id : '<unnamed>'))
      continue
    }
    if (seen.has(check.id)) {
      issues.push('duplicate check id: ' + check.id)
      continue
    }
    seen.add(check.id)
    normalized.push(check)
  }
  if (normalized.length === 0) issues.push('manifest has no valid checks')

  const guard = normalizeGuard(raw.guard, normalized)
  if (schema === 1) {
    // A v1 manifest may predate the authority model. Keep it readable but never
    // let its guard settings authorize automatic execution.
    guard.mode = guard.enabled ? 'advisory' : 'off'
  }

  return {
    present: true,
    supported: true,
    executable: issues.length === 0,
    legacy: schema === 1,
    schema,
    raw,
    issues,
    error: issues.length > 0 ? issues.join('; ') : undefined,
    manifest: {
      schema: CURRENT_SCHEMA,
      generatedBy: typeof raw.generatedBy === 'string' ? raw.generatedBy : 'environment-first',
      stacks: Array.isArray(raw.stacks) ? raw.stacks.filter(stack => typeof stack === 'string') : [],
      checks: normalized,
      guard,
    },
  }
}

/** Convenience for callers that only need the normalized manifest. */
export function readMarker(root) {
  return readManifest(root).manifest
}

export function manifestFingerprint(manifest) {
  return sha256(stableStringify({
    checks: manifest?.checks ?? [],
    guard: manifest?.guard ?? {},
  }))
}

function hashExistingFile(root, relativePath) {
  const full = resolve(root, relativePath)
  const rel = relative(root, full)
  if (rel.startsWith('..') || isAbsolute(rel)) return undefined
  if (!existsSync(full)) return undefined
  try {
    return { path: relativePath.replaceAll('\\', '/'), sha256: sha256(readFileSync(full)) }
  } catch {
    return undefined
  }
}

function commandReferencedFiles(root, command, cwd = '.') {
  const files = []
  const pattern = /(?:^|[\s"'`])([^\s"'`]+\.(?:mjs|cjs|js|py|sh|bat|cmd|json|toml|ya?ml|ini|cfg))(?=$|[\s"'`])/g
  for (const match of command.matchAll(pattern)) {
    const candidate = safeRelativePath(match[1])
    if (candidate === undefined || candidate === '.') continue
    if (cwd !== '.') {
      const inCwd = join(cwd, candidate)
      if (hashExistingFile(root, inCwd) !== undefined) files.push(inCwd)
    } else if (hashExistingFile(root, candidate) !== undefined) {
      files.push(candidate)
    }
  }
  return files
}

/**
 * Fingerprint the parts of the environment that give a check its meaning:
 * its normalized definition plus the config/script files it relies on.
 */
export function checkFingerprint(root, check) {
  const files = new Set()
  const cwd = check.cwd && check.cwd !== '.' ? check.cwd : undefined
  for (const candidate of SEMANTIC_FILES) {
    if (hashExistingFile(root, candidate) !== undefined) files.add(candidate)
    if (cwd !== undefined) {
      const scoped = cwd + '/' + candidate
      if (hashExistingFile(root, scoped) !== undefined) files.add(scoped)
    }
  }
  for (const candidate of commandReferencedFiles(root, check.command, cwd)) files.add(candidate)
  const hashes = [...files].sort().map(file => hashExistingFile(root, file)).filter(Boolean)
  return sha256(stableStringify({ check, files: hashes }))
}

export function environmentFingerprint(root) {
  let rootPath = resolve(root)
  try {
    rootPath = realpathSync(rootPath)
  } catch {
    // The root may not exist in unit tests; keep the resolved path.
  }
  return {
    root: rootPath,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
  }
}
