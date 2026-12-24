/**
 * Resolve the root Agent of a Team tree without depending on ctx.subagents being injected.
 * Walks session.header.parentSession via ctx.agents.list() / ctx.subagents.rootOf fallback.
 * Never silently falls back to a child session id: returns undefined if unresolved for a non-root session.
 */
export function resolveRootAgent(ctx, agent) {
  if (agent === undefined || agent === null) return undefined
  try {
    const subagents = ctx.get?.('subagents', false) ?? ctx.subagents
    if (subagents && typeof subagents.rootOf === 'function') {
      const root = subagents.rootOf(agent)
      if (root !== undefined && root !== null) return root
    }
  } catch {}
  const header = agent.session?.header
  if (!header || header.origin !== 'subagent') return agent
  // Follow parentSession chain via live agents list or persisted session header lookup.
  let current = agent
  const visited = new Set([agent.session?.id])
  for (let depth = 0; depth < 16; depth++) {
    const parentId = current.session?.header?.parentSession
    if (parentId === undefined) return undefined
    if (visited.has(parentId)) return undefined
    visited.add(parentId)
    let next
    try { next = (ctx.agents?.list?.() ?? []).find(a => a.session?.id === parentId) } catch {}
    if (next === undefined) {
      // Parent may be idle/unloaded; inspect session id format or last known mapping.
      const known = findKnownRootBySessionId(ctx, parentId)
      if (known !== undefined) return known
      return undefined
    }
    if (!next.session?.header || next.session.header.origin !== 'subagent') return next
    current = next
  }
  return undefined
}

const knownRoots = new Map()

export function rememberRootSession(rootAgent) {
  if (rootAgent?.session?.id !== undefined) knownRoots.set(String(rootAgent.session.id), rootAgent)
}

function findKnownRootBySessionId(_ctx, sessionId) {
  return knownRoots.get(String(sessionId))
}

export function resolveRootSessionId(ctx, agent) {
  const root = resolveRootAgent(ctx, agent)
  return root?.session?.id !== undefined ? String(root.session.id) : undefined
}