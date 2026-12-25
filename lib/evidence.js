import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const EVIDENCE_DIR = '.dsh/evidence'
export const MAX_EVIDENCE_BYTES = 128 * 1024
const HEAD_BYTES = 32 * 1024
const KEEP_FILES = 100

/** Best-effort redaction of well-known credential shapes; not a guarantee against custom-encoded secrets. */
export function redactSecrets(text) {
  let out = String(text ?? '')
  // Compound credential assignments (key = value / key: value). Bare "token" intentionally NOT matched.
  out = out.replace(
    /\b(api[_-]?key|client[_-]?secret|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|password|passwd|private[_-]?key)\b(\s*[:=]\s*)(["']?)([^\s"';,]{6,})(\3)/gi,
    (_m, key, sep, q1, _val, q2) => key + sep + q1 + '***REDACTED***' + q2,
  )
  // HTTP Authorization / Bearer headers
  out = out.replace(/\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/g, '$1***REDACTED***')
  // Known token prefixes: GitHub, OpenAI-like, AWS access key id, JWT
  out = out.replace(/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, '***REDACTED***')
  // URL user:password@host credentials
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^@\s/]{3,})(@)/gi, '$1***REDACTED***$3')
  return out
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/**
 * Build the exact safe bytes to persist (redacted, locally truncated if needed, with explicit markers).
 * Returns { bytes, ref, hashHex, truncatedLocal }. evidenceRef hashes these exact bytes so file sha256 === ref.
 */
export function buildEvidenceArtifact({ safeText, hostTruncated = false, command, checkId, exitCode, status }) {
  const budget = MAX_EVIDENCE_BYTES
  let body = Buffer.from(String(safeText ?? ''), 'utf8')
  let truncatedLocal = false
  let middleOmitted = 0
  if (body.length > budget) {
    truncatedLocal = true
    // Reserve room for header + marker (<= 4 KiB) so finalBytes stay <= budget.
    const headBudget = HEAD_BYTES
    const tailBudget = budget - headBudget - 4096
    const head = body.subarray(0, headBudget)
    const tail = body.subarray(body.length - tailBudget)
    middleOmitted = body.length - head.length - tail.length
    body = Buffer.concat([head, Buffer.from('\n\n[TRUNCATED LOCALLY: ' + middleOmitted + ' middle bytes omitted]\n\n'), tail])
  }
  const headerLines = [
    '# Environment First verification evidence (redacted best-effort; sha256 in filename hashes THIS file\'s exact bytes)',
    '# checkId: ' + String(checkId ?? ''),
    '# command: ' + String(command ?? '').replace(/[\r\n]+/g, ' ').slice(0, 500),
    '# status: ' + String(status ?? '') + ' exitCode: ' + String(exitCode ?? ''),
    '# hostTruncated: ' + String(hostTruncated === true) + ' truncatedLocally: ' + String(truncatedLocal) + (truncatedLocal ? ' (omitted ' + middleOmitted + ' middle bytes)' : ''),
    '# redactionIsBestEffort: true — regex redaction cannot catch arbitrary/custom-encoded secrets',
    '',
    '',
  ].join('\n')
  const headerBytes = Buffer.from(headerLines, 'utf8')
  // Adjust body if combined bytes exceed budget so we never exceed the cap (except tiny rounding slack already reserved).
  let finalBody = body
  const maxBody = budget - headerBytes.length
  if (maxBody > 0 && finalBody.length > maxBody) {
    const marker = Buffer.from('\n\n[TRUNCATED LOCALLY: middle omitted to fit byte budget]\n\n')
    const keep = maxBody - marker.length
    const h = Math.floor(keep * 0.28)
    finalBody = Buffer.concat([body.subarray(0, h), marker, body.subarray(body.length - (keep - h))])
    truncatedLocal = true
  }
  const bytes = Buffer.concat([headerBytes, finalBody])
  const hashHex = sha256Hex(bytes)
  return { bytes, hashHex, ref: 'sha256:' + hashHex, truncatedLocal }
}

export function evidenceLogRelativePath(ref) {
  const hex = String(ref ?? '').replace(/^sha256:/, '')
  if (!/^[0-9a-f]{64}$/.test(hex)) return undefined
  return EVIDENCE_DIR + '/' + hex + '.log'
}

/** Persist the artifact content-addressed and prune old files; failures never block verification credentials. */
export function writeEvidenceLog(root, bytes, ref, logger) {
  try {
    const rel = evidenceLogRelativePath(ref)
    if (rel === undefined || !Buffer.isBuffer(bytes)) return undefined
    const abs = join(root, rel)
    if (existsSync(abs)) return rel
    const dir = dirname(abs)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch {}
    writeFileSync(abs, bytes, { mode: 0o600 })
    pruneEvidenceDir(dir, KEEP_FILES)
    return rel
  } catch (error) {
    logger?.warn?.('environment-first evidence log write skipped: ' + String(error?.message ?? error))
    return undefined
  }
}

function pruneEvidenceDir(dir, keep) {
  try {
    const files = readdirSync(dir)
      .filter(name => name.endsWith('.log'))
      .map(name => {
        const p = join(dir, name)
        try { return { p, mtime: statSync(p).mtimeMs } } catch { return { p, mtime: 0 } }
      })
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of files.slice(keep)) {
      try { unlinkSync(stale.p) } catch {}
    }
  } catch {}
}
