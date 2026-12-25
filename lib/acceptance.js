import { createHash } from 'node:crypto'
import { closeSync, existsSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { checkFingerprint, MARKER_FILE, normalizeChecks, stableStringify } from './manifest.js'
import { detect } from './detect.js'
import { effectiveScopes } from './ledger.js'
import { readManifest } from './manifest.js'

const SNAPSHOT_IGNORE = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', '__pycache__', '.venv'])
const MAX_SNAPSHOT_FILES = 20000
const WRITE_TOOLS = new Set(['write', 'edit', 'apply_patch'])
const LEDGER_DIR_PREFIX = '.dsh/team-ledger'


function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function hashFileUncached(abs) {
  const fd = openSync(abs, 'r')
  try {
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(1024 * 1024)
    let bytes
    while ((bytes = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytes))
    }
    return hash.digest('hex')
  } finally {
    closeSync(fd)
  }
}

function hashFile(path) {
  try {
    const stat = statSync(path)
    if (!stat.isFile()) return undefined
    return hashFileUncached(path)
  } catch {
    return undefined
  }
}

function walkFiles(dir, prefix, out) {
  if (out.size > MAX_SNAPSHOT_FILES) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  entries.sort((a, b) => a.name.localeCompare(b.name))
  for (const entry of entries) {
    if (out.size > MAX_SNAPSHOT_FILES) return
    const name = entry.name
    const rel = prefix === '' ? name : prefix + '/' + name
    if (rel === LEDGER_DIR_PREFIX || rel === '.dsh/evidence') continue
    if (entry.isDirectory()) {
      if (SNAPSHOT_IGNORE.has(name)) continue
      walkFiles(resolve(dir, name), rel, out)
    } else if (entry.isFile()) {
      const digest = hashFile(resolve(dir, name))
      if (digest !== undefined) out.set(rel, digest)
    }
  }
}

/** Content snapshot of workspace files (full streaming hashes; never silently skips large files). */
export function workspaceFingerprint(root, scopes = []) {
  const cleanScopes = (scopes ?? []).filter(s => typeof s === 'string' && s.trim() !== '' && s !== '.' && s !== './')
  const files = new Map()
  if (cleanScopes.length === 0) {
    walkFiles(resolve(root), '', files)
  } else {
    for (const scope of cleanScopes) {
      const abs = resolve(root, scope)
      if (!existsSync(abs)) {
        files.set(scope + ':missing', 'missing')
        continue
      }
      try {
        if (statSync(abs).isDirectory()) walkFiles(abs, scope.replace(/\/+$/, ''), files)
        else {
          const digest = hashFile(abs)
          if (digest !== undefined) files.set(scope, digest)
        }
      } catch {
        files.set(scope + ':unreadable', 'unreadable')
      }
    }
  }
  const capped = files.size > MAX_SNAPSHOT_FILES
  const sorted = [...files.entries()].sort(([a], [b]) => a.localeCompare(b))
  return { hash: capped ? undefined : sha256(stableStringify(sorted)), fileCount: files.size, capped }
}

/** Resolve current definitionFingerprints for all known checks (manifest first, fallback detect). */
export function currentDefinitionFingerprints(root) {
  const map = new Map()
  const read = readManifest(root)
  let checks = read.present && read.executable ? read.manifest.checks : normalizeChecks(detect(root).checks)
  for (const check of checks ?? []) map.set(check.id, checkFingerprint(root, check))
  return map
}

/**
 * Pure: turn a runChecks outcome into ledger 'cred' events. For checks in the same
 * (checkId, definitionFingerprint, workspaceHash) slot that FAIL/BLOCKED/SKIPPED/unknown, emit a
 * 'none' credential so a newer failure revokes an older PASS in the same slot.
 */
export function buildCredentialEvents(outcome, { workspaceHash, capturedSeq, pinnedDefinitions, taskRefs, dispatchKey, forbidSharedPool }) {
  if (typeof workspaceHash !== 'string' || workspaceHash === '') return []
  const events = []
  for (const result of outcome?.results ?? []) {
    let outcomeKind = 'none'
    if (result.status === 'PASS') outcomeKind = 'pass'
    else if (result.baselineDelta?.comparable === true && (result.baselineDelta.unknown?.length ?? 0) === 0 && (result.baselineDelta.new?.length ?? 0) === 0) outcomeKind = 'compare-no-new'
    events.push({
      type: 'cred',
      credential: {
        checkId: result.id,
        definitionFingerprint: result.definitionFingerprint,
        startedDefinitionFingerprint: pinnedDefinitions?.get?.(result.id),
        workspaceHash,
        outcomeKind,
        ...(Array.isArray(taskRefs) && taskRefs.length > 0 ? { taskRefs } : {}),
        ...(dispatchKey !== undefined ? { dispatchKey } : {}),
        ...(forbidSharedPool === true ? { forbidSharedPool: true } : {}),
        status: result.status,
        evidenceRef: result.evidenceRef,
        capturedSeq,
      },
    })
  }
  return events
}

function isPositiveCredential(item) {
  return item !== undefined && (item.outcomeKind === 'pass' || item.outcomeKind === 'compare-no-new')
}

export function signManualCriterion(state, taskId, criterionId, { evidence, signedById, signedByName, root, scopes }) {
  const entry = state.tasks[taskId]
  if (entry === undefined) return { ok: false, reason: 'task ' + taskId + ' is not enrolled in EFT verification' }
  const criterion = entry.criteria.find(c => c.id === criterionId)
  if (criterion === undefined) return { ok: false, reason: 'unknown criterion "' + criterionId + '" on task ' + taskId }
  if (entry.mode !== 'manual') return { ok: false, reason: 'task ' + taskId + ' uses machine acceptance; run verify_environment with taskId' }
  const text = String(evidence ?? '').trim()
  if (text.length < 8) return { ok: false, reason: 'manual evidence must describe the observed evidence concretely (at least 8 characters)' }
  const ws = workspaceFingerprint(root, Array.isArray(scopes) ? scopes : entry.writeScopes)
  if (ws.capped || !ws.hash) return { ok: false, reason: 'workspace snapshot exceeded safety limits (capped); refusing to sign manual credential' }
  return {
    ok: true,
    event: { type: 'manual', taskId, credential: { criterionId, evidence: text.slice(0, 3000), signedById, signedByName: signedByName ?? signedById, workspaceHash: ws.hash } },
  }
}

export function evaluateTaskAcceptance(state, taskId, { root, currentWorkspaceHash, definitionFingerprints, workspaceCapped } = {}) {
  const entry = state?.tasks?.[taskId]
  if (entry === undefined) return { managed: false, ok: true, missing: [], reasons: [] }
  let wsHash = currentWorkspaceHash
  let capped = workspaceCapped === true
  if (wsHash === undefined && root !== undefined) {
    const ws = workspaceFingerprint(root, entry.writeScopes)
    wsHash = ws.hash
    capped = ws.capped
  }
  if (capped || wsHash === undefined) {
    return { managed: true, ok: false, mode: entry.mode, workEpoch: entry.workEpoch, missing: entry.criteria.map(c => c.id), reasons: ['workspace snapshot is incomplete/capped; cannot verify credentials'], workspaceHash: wsHash }
  }
  const defMap = definitionFingerprints ?? (root !== undefined ? currentDefinitionFingerprints(root) : undefined)
  const missing = []
  const details = []
  for (const criterion of entry.criteria) {
    if (entry.mode === 'manual') {
      const cred = entry.manualCredentials?.[criterion.id]
      if (cred === undefined || cred.epoch !== entry.workEpoch) {
        missing.push(criterion.id)
        details.push(criterion.id + ': no Lead manual credential for the current work epoch')
      } else if (cred.workspaceHash !== wsHash) {
        missing.push(criterion.id)
        details.push(criterion.id + ': workspace changed after Lead manual sign-off')
      } else {
        details.push(criterion.id + ': manual evidence signed by ' + (cred.signedByName ?? cred.signedById))
      }
      continue
    }
    const unsatisfiedChecks = []
    for (const checkId of criterion.checkIds) {
      const currentDef = defMap?.get(checkId)
      const explicit = entry.credentials?.[checkId]
      const candidates = []
      if (explicit !== undefined && explicit.workEpoch === entry.workEpoch && explicit.workspaceHash === wsHash) {
        candidates.push(explicit)
      }
      for (const item of Object.values(state.checkPool ?? {})) {
        if (item.checkId === checkId && item.workspaceHash === wsHash && (item.capturedSeq ?? 0) >= entry.epochStartedSeq) candidates.push(item)
      }
      // Match exact current definition fingerprint; never fall back to a different definition.
      let hit
      if (currentDef !== undefined) {
        for (const item of candidates) {
          if (item.definitionFingerprint !== currentDef) continue
          // Keep the LATEST result for this check in the pool at this snapshot: if newest is a failure, no pass.
          if (hit === undefined || (item.seq ?? 0) > (hit.seq ?? 0)) hit = item
        }
      }
      // If multiple def versions exist in pool, also make sure newest for currentDef isn't preceded by later fail for currentDef.
      if (!isPositiveCredential(hit)) unsatisfiedChecks.push(checkId)
    }
    if (unsatisfiedChecks.length > 0) {
      missing.push(criterion.id)
      details.push(criterion.id + ': missing current-snapshot/current-definition passing credentials for checks [' + unsatisfiedChecks.join(', ') + ']')
    } else {
      details.push(criterion.id + ': all ' + criterion.checkIds.length + ' check(s) verified at current snapshot and definition')
    }
  }
  return { managed: true, ok: missing.length === 0, mode: entry.mode, workEpoch: entry.workEpoch, missing, reasons: details, workspaceHash: wsHash }
}

function extractWritePaths(name, args) {
  if (args === null || typeof args !== 'object') return []
  const patchText = args.input ?? args.patch
  if (name === 'apply_patch' && typeof patchText === 'string') {
    const paths = []
    for (const line of patchText.split('\n')) {
      const m = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line.trim())
      if (m) paths.push(m[1].trim())
      const mv = /^\*\*\* Move to: (.+)$/.exec(line.trim())
      if (mv) paths.push(mv[1].trim())
    }
    return paths
  }
  const out = []
  for (const key of ['file_path', 'path', 'source', 'from', 'destination', 'to', 'target']) {
    if (typeof args[key] === 'string' && args[key].trim() !== '') out.push(args[key].trim())
  }
  if (Array.isArray(args.files)) for (const f of args.files) {
    if (typeof f === 'string') out.push(f)
    else if (f && typeof f.file_path === 'string') out.push(f.file_path)
  }
  return out
}

function normalizeRelPath(root, candidate) {
  const abs = isAbsolute(candidate) ? resolve(candidate) : resolve(root, candidate)
  const rel = relative(resolve(root), abs)
  if (rel === '' || rel === '.') return '.'
  if (rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) return undefined
  return rel.split(sep).join('/')
}

function matchesScope(relPath, scope) {
  const clean = scope.replace(/\\/g, '/').replace(/\/+$/, '')
  if (clean === '' || clean === '.') return true
  return relPath === clean || relPath.startsWith(clean + '/')
}

export function checkWriteGuard({ state, tasks = [], agentId, rootId, root, agentSessionId, toolName, args }) {
  const maintainerId = state?.maintainerId ?? rootId
  if (toolName === 'environment_scaffold' && args?.dryRun === false && agentId !== maintainerId) {
    return 'Environment First Team: applying environment_scaffold writes shared verification configuration owned by the environment maintainer.'
  }
  if (!WRITE_TOOLS.has(toolName)) return undefined
  const paths = extractWritePaths(toolName, args)
  if (paths.length === 0) return undefined
  const rels = paths.map(p => normalizeRelPath(root, p))
  if (rels.some(rel => rel === undefined)) return 'Environment First Team: path escapes the shared workspace root and was not written.'
  if (rels.some(rel => rel === LEDGER_DIR_PREFIX || rel.startsWith(LEDGER_DIR_PREFIX + '/'))) {
    return 'Environment First Team: .dsh/team-ledger holds acceptance evidence and cannot be edited with file tools. Run verify_environment instead.'
  }
  const isMaintainer = agentId === maintainerId
  for (const rel of rels) {
    if (rel !== MARKER_FILE) continue
    if (!isMaintainer) {
      return 'Environment First Team: ' + rel + ' is owned by the designated environment maintainer only (team_acceptance action:"set_maintainer" to reassign).'
    }
    // Non-root maintainers must hold an in-progress ENROLLED maintenance task scoped to the manifest.
    if (agentId !== rootId) {
      const hasEnrolledMaintenanceTask = tasks.some(task => {
        if (task.ownerId !== agentId || task.status !== 'in_progress') return false
        if (!state?.tasks?.[task.id]) return false
        return (task.writeScopes ?? []).some(s => {
          const clean = String(s).replace(/^\.\//, '').replace(/\/+$/, '')
          return clean === MARKER_FILE
        })
      })
      if (!hasEnrolledMaintenanceTask) {
        return 'Environment First Team: environment maintainer direct edit to ' + MARKER_FILE + ' requires an in-progress enrolled maintenance task on the board with write_scopes covering exactly ' + MARKER_FILE + ' (create and enroll one first).'
      }
    }
  }
  if (agentId === rootId) return undefined
  const ownedScopes = new Set()
  for (const task of tasks) {
    if (task.ownerId === agentId && task.status === 'in_progress') for (const s of effectiveScopes(task, state?.tasks?.[task.id])) ownedScopes.add(s)
  }
  if (ownedScopes.size === 0) {
    // Fallback only when the board has no entry for the task (listing unavailable). A board entry is
    // authoritative for scopes, including an explicit [] that grants no scope; a non-array board
    // writeScopes field already falls back to the ledger through effectiveScopes above.
    for (const [taskId, entry] of Object.entries(state?.tasks ?? {})) {
      if (tasks.some(t => t.id === taskId)) continue
      if (entry.seenOwnerId === agentId && entry.seenStatus === 'in_progress') for (const s of entry.writeScopes ?? []) ownedScopes.add(s)
    }
  }
  // Execution lease enforcement for orchestrator-dispatched tasks: writer's sessionId must hold a live lease.
  // This runs even when the writer currently owns no board scope: a revoked lease or an unresolved
  // reconciliation still forbids writing the scope it was issued for.
  if (agentSessionId) {
    for (const [taskId, entry] of Object.entries(state?.tasks ?? {})) {
      const lease = state?.dispatches?.[taskId]
      if (lease === undefined || lease.sessionId === undefined) continue
      const board = tasks.find(t => t.id === taskId)
      const officialScopes = effectiveScopes(board, entry).filter(scope => typeof scope === 'string' && scope !== '')
      const leaseScopes = (Array.isArray(lease.writeScopes) ? lease.writeScopes : []).filter(scope => typeof scope === 'string' && scope !== '')
      const touches = scopes => scopes.length > 0 && rels.some(rel => scopes.some(scope => matchesScope(rel, scope)))
      if (lease.status === 'reconciliation_required') {
        // Frozen until reconciled: block any writer touching the current official scope or the issued scope.
        if (touches([...new Set([...officialScopes, ...leaseScopes])])) {
          return 'Environment First Team: task ' + taskId + ' writeScopes are in reconciliation_required (the previous worker stop is unconfirmed). Do not write overlapping files until the Lead reconciles the dispatch.'
        }
        continue
      }
      if (lease.status === 'cancelled') {
        // Only the old holder is revoked, for any scope it was issued or still owns.
        if (lease.sessionId === agentSessionId && touches([...new Set([...officialScopes, ...leaseScopes])])) {
          return 'Environment First Team: your execution lease for task ' + taskId + ' was cancelled or superseded (likely by retry). Stop writing and await a new assignment from the Lead.'
        }
        continue
      }
      if (['intent', 'acked', 'running'].includes(lease.status) && lease.sessionId !== agentSessionId && lease.leaseExpiresAt > Date.now()) {
        // Active conflict detection follows the official current scope, never a stale issued scope.
        if (touches(officialScopes)) {
          return 'Environment First Team: task ' + taskId + ' writeScopes are currently leased to another active worker session. Coordinate with the Lead before writing overlapping files.'
        }
      }
    }
  }
  if (ownedScopes.size === 0) return undefined
  for (const rel of rels) {
    if (![...ownedScopes].some(scope => matchesScope(rel, scope))) {
      return 'Environment First Team: ' + rel + ' is outside your assigned task write scopes (' + [...ownedScopes].join(', ') + '). Coordinate with the Lead first.'
    }
  }
  return undefined
}

export function checkCompleteGuard({ rec, root, args, getWorkspace, taskScopes }) {
  if (args === null || typeof args !== 'object' || args.action !== 'complete') return undefined
  const taskId = args.task_id
  if (typeof taskId !== 'string') return undefined
  // Fail closed when ledger is corrupt/unreadable or previously had managed state.
  if (!rec || rec.healthy !== true) {
    return 'Environment First Team: the verification ledger for this session is unreadable or failed to persist (fail-closed). Inspect or repair .dsh/team-ledger, or have the Lead back up and reset it before completing tasks.'
  }
  let entry = rec.state.tasks[taskId]
  if (entry === undefined) return undefined
  const wsInfo = typeof getWorkspace === 'function' ? getWorkspace(Array.isArray(taskScopes) ? taskScopes : entry.writeScopes) : { hash: undefined, capped: true }
  const verdict = evaluateTaskAcceptance(rec.state, taskId, { root, currentWorkspaceHash: wsInfo.hash, workspaceCapped: wsInfo.capped })
  if (verdict.ok) return undefined
  const hint = verdict.mode === 'manual'
    ? 'Manual acceptance requires the Team Lead to run team_acceptance(action:"verify") before completion.'
    : 'Run verify_environment with taskId:"' + taskId + '" on a stable workspace.'
  const specific = verdict.reasons.filter(r => verdict.missing.some(id => r.startsWith(id + ':'))).join('; ')
  return 'Environment First Team: task ' + taskId + ' cannot be marked completed yet. ' + specific + '. ' + hint
}

export function formatTaskVerification(entry, verdict) {
  if (entry === undefined) return 'Not enrolled in EFT verification (native Team task rules apply).'
  const lines = [
    'Acceptance: ' + entry.mode + ', workEpoch ' + entry.workEpoch,
    verdict === undefined ? '' : (verdict.ok ? 'Credentials: VALID for current snapshot (' + String(verdict.workspaceHash).slice(0, 12) + ')' : 'Credentials: MISSING OR STALE'),
  ].filter(Boolean)
  for (const criterion of entry.criteria) {
    lines.push('- ' + criterion.id + ': ' + criterion.description + (criterion.checkIds.length > 0 ? ' [checks: ' + criterion.checkIds.join(', ') + ']' : ''))
  }
  for (const reason of verdict?.reasons ?? []) lines.push('  · ' + reason)
  if ((entry.attempts ?? []).length > 0) {
    lines.push('Prior attempts:')
    for (const a of entry.attempts) lines.push('  - epoch ' + a.epoch + ': ' + a.note)
  }
  return lines.join('\n')
}
