const OVERLOAD_RE = /\b429\b|rate.?limit|too many requests|\b50[234]\b|overloaded|bad gateway|service unavailable/i
const TIMEOUT_RE = /etimedout|\btimed out\b|\btimeout\b/i

export function classifyRouteFailure(text) {
  const s = String(text ?? '')
  if (OVERLOAD_RE.test(s)) return 'overload'
  if (TIMEOUT_RE.test(s)) return 'timeout'
  return 'other'
}

export function normalizeModelPool(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  const seen = new Set()
  for (const item of raw) {
    if (!item || typeof item !== 'object' || typeof item.provider !== 'string' || typeof item.model !== 'string') continue
    const provider = item.provider.trim()
    const model = item.model.trim()
    if (!provider || !model) continue
    const key = provider + '/' + model
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      provider, model,
      strengths: Array.isArray(item.strengths) ? item.strengths.filter(s => typeof s === 'string').map(s => s.toLowerCase()) : [],
      costTier: Number.isFinite(item.costTier) && item.costTier >= 1 ? Math.min(3, Math.trunc(item.costTier)) : 2,
    })
  }
  return out
}

function roleStrengths(role) {
  if (role === 'builder') return ['coding']
  if (role === 'critic') return ['review', 'reasoning']
  if (role === 'scout') return ['fast', 'review']
  return []
}

/**
 * Pick a model route from pool considering role affinity, costTier preference, cooldowns, and half-open probes.
 * Pure and deterministic: takes now and explicit round-robin cursor from state (rotates among tied healthy options).
 */
export function pickRoute(pool, { role = 'builder', routes = {}, cursor = 0, now = Date.now(), baseCooldownMs = 30_000 }) {
  if (!Array.isArray(pool) || pool.length === 0) return undefined
  const prefs = roleStrengths(role)
  const enriched = pool.map((m, index) => {
    const key = m.provider + '/' + m.model
    const st = routes[key] ?? {}
    const cooldownUntil = typeof st.cooldownUntil === 'number' ? st.cooldownUntil : 0
    const cooling = cooldownUntil > now
    // Half-open: cooldown expired AND had prior failures -> eligible for probe (dedup halfOpenActive handled by caller optionally)
    const halfOpen = !cooling && (st.failures ?? 0) > 0
    const strengthScore = prefs.length === 0 ? 0 : (m.strengths.some(s => prefs.includes(s)) ? 0 : 1)
    const tier = m.costTier ?? 2
    // For scout/critic prefer cheaper tier; builder prefer capability first then tier
    const tierScore = role === 'builder' ? (tier === 1 ? 1 : 0) : tier
    return { m, key, cooling, halfOpen, cooldownUntil, strengthScore, tierScore, rot: (index - (cursor % pool.length) + pool.length) % pool.length, failures: st.failures ?? 0 }
  })
  const healthy = enriched.filter(x => !x.cooling)
  const halfOpenActiveCount = Object.values(routes).filter(r => r?.halfOpenActive === true).length
  let candidates
  if (healthy.length > 0) {
    // At most 1 concurrent half-open probe at a time to avoid stampedes: if halfOpenActive already exists, prefer non-halfOpen healthy models unless none exist
    candidates = halfOpenActiveCount > 0 ? (healthy.filter(x => !x.halfOpen).length > 0 ? healthy.filter(x => !x.halfOpen) : healthy) : healthy
  } else {
    // All cooling: fallback to the one expiring soonest
    candidates = [...enriched].sort((a, b) => a.cooldownUntil - b.cooldownUntil || a.rot - b.rot).slice(0, 1)
    return { provider: candidates[0].m.provider, model: candidates[0].m.model, key: candidates[0].key, fallbackAllCooling: true, halfOpen: false, cursor: cursor + 1 }
  }
  candidates = [...candidates].sort((a, b) => a.strengthScore - b.strengthScore || a.tierScore - b.tierScore || a.rot - b.rot)
  const best = candidates[0]
  return { provider: best.m.provider, model: best.m.model, key: best.key, halfOpen: best.halfOpen, fallbackAllCooling: false, cursor: cursor + 1 }
}

/**
 * Build a route_health ledger event from a model outcome signal.
 */
export function buildRouteOutcomeEvent(key, outcome, { now = Date.now(), baseCooldownMs = 30_000 } = {}) {
  if (!key) return undefined
  if (outcome === 'success') {
    return { type: 'route_health', key, reset: true }
  }
  if (outcome === 'overload') {
    return { type: 'route_health', key, overload: true, baseCooldownMs, now }
  }
  if (outcome === 'timeout') {
    return { type: 'route_health', key, timeoutOnly: true, now }
  }
  return undefined
}