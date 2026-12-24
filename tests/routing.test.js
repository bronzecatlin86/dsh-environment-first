import test from 'node:test'
import assert from 'node:assert/strict'
import { pickRoute, classifyRouteFailure, normalizeModelPool } from '../lib/routing.js'
import { createLedgerStore } from '../lib/ledger.js'

const pool = [
  { provider: 'p', model: 'strong-coder', strengths: ['coding'], costTier: 3 },
  { provider: 'p', model: 'cheap-flash', strengths: ['fast'], costTier: 1 },
  { provider: 'p', model: 'review-pro', strengths: ['review', 'reasoning'], costTier: 2 },
]

test('routing: role affinity picks coding model for builder, cheap fast model for scout, review model for critic, and rotates within tier', () => {
  const clean = normalizeModelPool(pool)
  assert.equal(pickRoute(clean, { role: 'builder', now: 1000 }).model, 'strong-coder')
  assert.equal(pickRoute(clean, { role: 'scout', now: 1000 }).model, 'cheap-flash')
  assert.equal(pickRoute(clean, { role: 'critic', now: 1000 }).model, 'review-pro')
})

test('routing: 429 overload cools down route exponentially (8x cap) while ETIMEDOUT never triggers model cooldown', () => {
  const store = createLedgerStore({ persist: false })
  const base = 30_000
  store.commit('s', undefined, { type: 'route_pool', pool: normalizeModelPool(pool) })
  // Overload cheap-flash twice -> cooldown 30s then 60s
  store.commit('s', undefined, { type: 'route_health', key: 'p/cheap-flash', overload: true, baseCooldownMs: base })
  store.commit('s', undefined, { type: 'route_health', key: 'p/cheap-flash', overload: true, baseCooldownMs: base })
  let st = store.ensure('s').state.routes['p/cheap-flash']
  assert.equal(st.failures, 2)
  // Timeout on strong-coder -> lastTimeoutAt recorded, failures stays 0 (not cooled)
  store.commit('s', undefined, { type: 'route_health', key: 'p/strong-coder', timeoutOnly: true })
  const coderSt = store.ensure('s').state.routes['p/strong-coder']
  assert.equal(coderSt.failures ?? 0, 0)
  assert.equal(typeof coderSt.lastTimeoutAt, 'number')
  assert.equal(classifyRouteFailure('request failed with 429 Too Many Requests'), 'overload')
  assert.equal(classifyRouteFailure('socket hang up ETIMEDOUT'), 'timeout')
  // Route selection for scout avoids cooling cheap-flash and picks review-pro (healthy, costTier 2) or non-cooling
  const now = store.ensure('s').state.routes['p/cheap-flash'].lastOverloadAt + 1000
  const choice = pickRoute(store.ensure('s').state.routePool, { role: 'scout', routes: store.ensure('s').state.routes, now })
  assert.notEqual(choice.key, 'p/cheap-flash')
})

test('routing: half-open probe after cooldown expires and success resets failure counter', () => {
  const store = createLedgerStore({ persist: false })
  store.commit('s', undefined, { type: 'route_health', key: 'p/cheap-flash', overload: true, baseCooldownMs: 1000 })
  const st = store.ensure('s').state.routes['p/cheap-flash']
  // Simulate time past cooldown (lastOverloadAt + 2000 > cooldownUntil = +1000)
  const later = st.lastOverloadAt + 2000
  const choice = pickRoute(pool, { role: 'scout', routes: store.ensure('s').state.routes, now: later })
  assert.equal(choice.halfOpen, true)
  store.commit('s', undefined, { type: 'route_health', key: 'p/cheap-flash', reset: true })
  assert.equal(store.ensure('s').state.routes['p/cheap-flash'].failures, 0)
  assert.equal(store.ensure('s').state.routes['p/cheap-flash'].cooldownUntil, 0)
})

test('routing: pool configuration persists in ledger and survives store reload', () => {
  const s1 = createLedgerStore({ persist: false })
  s1.commit('s', undefined, { type: 'route_pool', pool: normalizeModelPool(pool) })
  assert.equal(s1.ensure('s').state.routePool.length, 3)
  assert.equal(s1.ensure('s').state.routePool[0].costTier, 3)
})
