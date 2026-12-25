import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const EVIDENCE_DIR = '.dsh/evidence'
export const MAX_EVIDENCE_BYTES = 128 * 1024
const HEAD_BYTES = 32 * 1024
const KEEP_FILES = 100

const SECRET_KEY = 'api[_-]?key|client[_-]?secret|secret[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|password|passwd|private[_-]?key'
const ENV_SECRET_KEY = '[A-Z][A-Z0-9_]{0,63}(?:_TOKEN|_SECRET|_PASSWORD|_PASSWD|_API_KEY|_APIKEY|_ACCESS_KEY|_PRIVATE_KEY)'

function redactAssignments(input, keyPattern, flags) {
  // Quoted values may contain spaces (e.g. password = "my secret passphrase").
  const quoted = new RegExp(`\\b(${keyPattern})\\b(\\s*[:=]\\s*)(["'])([^"'\\r\\n]+)(\\3)`, flags)
  let out = input.replace(quoted, (_m, key, sep, q) => key + sep + q + '***REDACTED***' + q)
  // Bare "token" intentionally NOT matched; unquoted values need 6+ non-space chars.
  const unquoted = new RegExp(`\\b(${keyPattern})\\b(\\s*[:=]\\s*)(["']?)([^\\s"';,]{6,})(\\3)`, flags)
  out = out.replace(unquoted, (_m, key, sep, q1) => key + sep + q1 + '***REDACTED***' + q1)
  return out
}

/** Best-effort redaction of well-known credential shapes; not a guarantee against custom-encoded secrets. */
export function redactSecrets(text) {
  let out = String(text ?? '')
  out = redactAssignments(out, SECRET_KEY, 'gi')
  out = redactAssignments(out, ENV_SECRET_KEY, 'g')
  // HTTP Authorization / Bearer headers
  out = out.replace(/\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/gi, '$1***REDACTED***')
  // Known token prefixes: GitHub, OpenAI-like, AWS access key id, JWT
  out = out.replace(/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, '***REDACTED***')
  // URL user:password@host credentials
  out = out.replace(/([a-z][a-z0-9+.-]{0,31}:\/\/[^/\s:@]+:)([^@\s/]{3,})(@)/gi, '$1***REDACTED***$3')
  return out
}

function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function utf8Head(buf, max) {
  let end = Math.min(max, buf.length)
  while (end > 0 && end < buf.length && (buf[end] & 0xC0) === 0x80) end -= 1
  return buf.subarray(0, end)
}

function utf8Tail(buf, minStart) {
  let start = Math.max(0, minStart)
  while (start < buf.length && (buf[start] & 0xC0) === 0x80) start += 1
  return buf.subarray(start)
}

/**
 * Build the exact safe bytes to persist (redacted, locally truncated if needed, with explicit markers).
 * Returns { bytes, ref, hashHex, truncatedLocal }. evidenceRef hashes these exact bytes so file sha256 === ref.
 */
export function buildEvidenceArtifact({ safeText, hostTruncated = false, command, checkId, exitCode, status }) {
  const budget = MAX_EVIDENCE_BYTES
  // Bound the header fields before redaction so huge commands cannot trigger regex backtracking.
  const safeCommand = redactSecrets(String(command ?? '').replace(/[\r\n]+/g, ' ').slice(0, 500))
  const safeCheckId = redactSecrets(String(checkId ?? '').replace(/[\r\n]+/g, ' ').slice(0, 200))
  const source = Buffer.from(String(safeText ?? ''), 'utf8')
  const headerFor = (truncatedLocal, omitted) => Buffer.from([
    '# Environment First verification evidence (redacted best-effort; sha256 in filename hashes THIS file\'s exact bytes)',
    '# checkId: ' + safeCheckId,
    '# command: ' + safeCommand,
    '# status: ' + String(status ?? '') + ' exitCode: ' + String(exitCode ?? ''),
    '# hostTruncated: ' + String(hostTruncated === true) + ' truncatedLocally: ' + String(truncatedLocal) + (truncatedLocal ? ' (omitted ' + omitted + ' middle bytes)' : ''),
    '# redactionIsBestEffort: true — regex redaction cannot catch arbitrary/custom-encoded secrets',
    '',
    '',
  ].join('\n'), 'utf8')

  let truncatedLocal = false
  let bytes
  let header = headerFor(false, 0)
  if (source.length + header.length <= budget) {
    bytes = Buffer.concat([header, source])
  } else {
    truncatedLocal = true
    // Reserve a conservative header length (truncated flag + 15-digit omitted count) before choosing the body split.
    let maxBody = budget - headerFor(true, 999999999999999).length
    const MARKER_RESERVE = 96
    if (maxBody < 1) maxBody = 1
    let headBudget = Math.min(HEAD_BYTES, Math.floor(maxBody * 0.28))
    let tailBudget = maxBody - headBudget - MARKER_RESERVE
    if (tailBudget < 0) { headBudget = Math.max(0, maxBody - MARKER_RESERVE); tailBudget = 0 }
    for (let attempt = 0; attempt < 6; attempt++) {
      const head = utf8Head(source, Math.min(headBudget, source.length))
      const tail = utf8Tail(source, Math.max(head.length, source.length - tailBudget))
      const omitted = source.length - head.length - tail.length
      const marker = Buffer.from('\n\n[TRUNCATED LOCALLY: ' + omitted + ' middle bytes omitted]\n\n', 'utf8')
      const h = headerFor(true, omitted)
      const total = h.length + head.length + marker.length + tail.length
      if (total <= budget) {
        header = h
        bytes = Buffer.concat([h, head, marker, tail])
        break
      }
      const over = total - budget
      if (tailBudget >= over) tailBudget -= over
      else { headBudget = Math.max(0, headBudget - (over - tailBudget)); tailBudget = 0 }
    }
    if (bytes === undefined) {
      header = headerFor(true, source.length)
      bytes = Buffer.concat([header, source.subarray(0, Math.max(0, budget - header.length))])
    }
  }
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
    const dir = dirname(abs)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    try { chmodSync(dir, 0o700) } catch {}
    if (existsSync(abs) && fileMatches(abs, bytes)) return rel
    // Write to a temp file in the same directory, then rename atomically so a crash never leaves a partial file at the hash path.
    const tmp = abs + '.' + process.pid + '.' + randomUUID().slice(0, 8) + '.tmp'
    try {
      writeFileSync(tmp, bytes, { mode: 0o600 })
      renameSync(tmp, abs)
    } catch (error) {
      try { unlinkSync(tmp) } catch {}
      throw error
    }
    pruneEvidenceDir(dir, KEEP_FILES)
    return rel
  } catch (error) {
    logger?.warn?.('environment-first evidence log write skipped: ' + String(error?.message ?? error))
    return undefined
  }
}

function fileMatches(abs, bytes) {
  try {
    if (statSync(abs).size !== bytes.length) return false
    return readFileSync(abs).equals(bytes)
  } catch {
    return false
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
