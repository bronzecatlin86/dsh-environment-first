export const DEFAULT_AUTO_BUDGET_MS = 30 * 60_000
export const DEFAULT_AUTO_MAX_ATTEMPTS = 2

/**
 * Stateful per-root controller for optional background auto-advance.
 * Default DISABLED. Never re-enters concurrently; debounces triggers; halts on
 * manual acceptance points, budget exhaustion, maxAttempts, or delivery anomalies.
 */
export function createAutoAdvanceController({ onAdvance, notifyLead, logger, debounceMs = 400 }) {
  const configs = new Map() // rootSessionId -> { enabled, startedAt, budgetMs, maxAttempts, pausedReason }
  const timers = new Map()
  const running = new Map() // rootSessionId -> Promise
  const notifiedKeys = new Map() // rootSessionId -> Set of halt keys already notified
  let disposed = false

  function setEnabled(rootSessionId, enabled, { wallClockMs = DEFAULT_AUTO_BUDGET_MS, maxAttempts = DEFAULT_AUTO_MAX_ATTEMPTS } = {}) {
    if (disposed) return { enabled: false }
    const prev = configs.get(rootSessionId) ?? {}
    const cfg = {
      enabled: enabled === true,
      startedAt: enabled === true && prev.enabled !== true ? Date.now() : (prev.startedAt ?? Date.now()),
      budgetMs: Number.isFinite(wallClockMs) && wallClockMs > 0 ? Math.min(wallClockMs, 2 * 60 * 60_000) : DEFAULT_AUTO_BUDGET_MS,
      maxAttempts: Number.isInteger(maxAttempts) && maxAttempts >= 1 ? Math.min(maxAttempts, 5) : DEFAULT_AUTO_MAX_ATTEMPTS,
      pausedReason: enabled === true ? undefined : (prev.pausedReason ?? 'disabled-by-lead'),
    }
    configs.set(rootSessionId, cfg)
    if (!cfg.enabled) {
      const t = timers.get(rootSessionId)
      if (t) clearTimeout(t)
      timers.delete(rootSessionId)
    }
    notifiedKeys.set(rootSessionId, new Set())
    return { ...cfg }
  }

  function getStatus(rootSessionId) {
    const cfg = configs.get(rootSessionId)
    return cfg ? { ...cfg, pendingTimer: timers.has(rootSessionId), running: running.has(rootSessionId) } : { enabled: false }
  }

  function halt(rootSessionId, reason, details) {
    if (disposed) return
    const cfg = configs.get(rootSessionId)
    if (cfg) { cfg.enabled = false; cfg.pausedReason = reason }
    const t = timers.get(rootSessionId)
    if (t) clearTimeout(t)
    timers.delete(rootSessionId)
    const key = reason + ':' + String(details ?? '')
    if (!notifiedKeys.has(rootSessionId)) notifiedKeys.set(rootSessionId, new Set())
    if (!notifiedKeys.get(rootSessionId).has(key)) {
      notifiedKeys.get(rootSessionId).add(key)
      notifyLead(rootSessionId, reason, details).catch(err => logger?.warn?.('auto-advance notify failed: ' + String(err)))
    }
  }

  function trigger(rootSessionId) {
    if (disposed) return false
    const cfg = configs.get(rootSessionId)
    if (!cfg || !cfg.enabled) return false
    if (timers.has(rootSessionId)) return true
    const timer = setTimeout(() => {
      timers.delete(rootSessionId)
      void pump(rootSessionId)
    }, debounceMs)
    timers.set(rootSessionId, timer)
    return true
  }

  async function pump(rootSessionId) {
    if (disposed) return
    const cfg = configs.get(rootSessionId)
    if (!cfg || !cfg.enabled) return
    if (running.has(rootSessionId)) {
      // Already running: schedule one trailing pass if still enabled
      trigger(rootSessionId)
      return
    }
    if (Date.now() - cfg.startedAt > cfg.budgetMs) {
      halt(rootSessionId, 'budget-exhausted', 'auto-advance wallClockMs budget (' + cfg.budgetMs + 'ms) reached; Lead decision required')
      return
    }
    const task = (async () => {
      try {
        const result = await onAdvance(rootSessionId, cfg)
        if (disposed || !cfg.enabled) return
        if (result?.haltReason) {
          halt(rootSessionId, result.haltReason, result.haltDetails)
        }
      } catch (error) {
        logger?.warn?.('auto-advance pump error: ' + (error instanceof Error ? error.message : String(error)))
        halt(rootSessionId, 'advance-error', error instanceof Error ? error.message : String(error))
      }
    })()
    running.set(rootSessionId, task)
    try { await task } finally { running.delete(rootSessionId) }
  }

  function dispose() {
    disposed = true
    for (const timer of timers.values()) clearTimeout(timer)
    timers.clear()
    configs.clear()
    notifiedKeys.clear()
  }

  return { setEnabled, getStatus, trigger, halt, dispose }
}