const DEFAULT_TIMEOUT_MS = 180_000
const MAX_TIMEOUT_MS = 600_000
const OUTPUT_TAIL_CHARS = 1_800

/** Keep the tail of a stream so the newest failure lines survive. */
export function tailText(text, max = OUTPUT_TAIL_CHARS) {
  if (text.length <= max) return text
  return `…${text.slice(text.length - max)}`
}

/** Validate a raw manifest check list into canonical entries. */
export function normalizeChecks(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    if (typeof item.command !== 'string' || item.command.trim() === '') continue
    const id = typeof item.id === 'string' && item.id.trim() !== ''
      ? item.id.trim()
      : item.command.trim().slice(0, 40)
    out.push({
      id,
      command: item.command.trim(),
      required: item.required !== false,
      timeoutMs: Number.isFinite(item.timeoutMs) ? item.timeoutMs : undefined,
    })
  }
  return out
}

function policyFor(ctx, agent) {
  const service = ctx.get?.('sandboxPolicy')
  if (service === undefined || service === null || typeof service.resolve !== 'function') return undefined
  try {
    return service.resolve(agent === undefined ? {} : { session: agent.session })
  } catch {
    return undefined
  }
}

/**
 * Run each check in order through the configured shell executor.
 * @returns pass/fail per check, with bounded output tails and durations.
 */
export async function runChecks(ctx, root, checks, options = {}) {
  const { signal, agent, timeoutMs } = options
  const sandboxPolicy = policyFor(ctx, agent)
  const results = []
  for (const check of checks) {
    if (signal?.aborted) break
    const budget = Math.min(Math.max(check.timeoutMs ?? timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS)
    const started = Date.now()
    let exitCode = null
    let timedOut = false
    let output = ''
    let error
    try {
      const spec = ctx.shell.resolve({
        command: check.command,
        workdir: root,
        timeoutMs: budget,
        ...(signal === undefined ? {} : { signal }),
        ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      })
      const execution = await ctx.shell.execute(spec)
      const result = await execution.result()
      exitCode = result.exitCode
      timedOut = result.timedOut === true
      const combined = [result.stdout?.text ?? '', result.stderr?.text ?? '']
        .filter(part => part.trim() !== '')
        .join('\n')
      output = tailText(combined)
    } catch (caught) {
      error = caught instanceof Error ? caught.message : String(caught)
    }
    const ok = error === undefined && !timedOut && exitCode === 0
    results.push({
      id: check.id,
      command: check.command,
      ok,
      exitCode,
      timedOut,
      error,
      durationMs: Date.now() - started,
      output,
    })
  }
  const required = new Set(checks.filter(check => check.required !== false).map(check => check.id))
  const ok = results.length > 0 && results.every(result => result.ok || !required.has(result.id))
  return { ok, results }
}
