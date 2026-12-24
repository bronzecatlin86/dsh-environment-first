export const SCOUT_PRESET_ID = 'environment-first-scout'
export const CRITIC_PRESET_ID = 'environment-first-critic'
export const BUILDER_PRESET_ID = 'environment-first-team'
export const READ_ONLY_ALLOW = ['read', 'glob', 'grep', 'read_image', 'environment_audit', 'send_message', 'list_agents']

export function isReadOnlyRole(role) {
  return role === 'scout' || role === 'critic'
}

export function presetForRole(role) {
  if (role === 'scout') return SCOUT_PRESET_ID
  if (role === 'critic') return CRITIC_PRESET_ID
  return BUILDER_PRESET_ID
}

export function createRoleRegistry({ ledgerStore, ctx }) {
  const bySessionId = new Map()

  function ingest(rec) {
    if (!rec || !rec.healthy) return
    for (const [sid, info] of Object.entries(rec.state.members ?? {})) {
      if (info && typeof info.role === 'string') {
        if (info.cancelled) bySessionId.delete(String(sid))
        else bySessionId.set(String(sid), info.role)
      }
    }
  }

  function loadRootMembers(rootSessionId, rootPath) {
    ingest(ledgerStore.ensure(String(rootSessionId), rootPath))
  }

  function roleOf(agent) {
    if (agent === undefined || agent === null || agent.session?.id === undefined) return undefined
    const sid = String(agent.session.id)
    const parentId = agent.session?.header?.parentSession
    const cwd = ctx?.workingDirectory?.get?.(agent.session) ?? agent.session?.header?.cwd
    // Refresh from root ledger on disk when parentSession is known (handles fresh Host cold resume).
    if (parentId !== undefined && cwd !== undefined) {
      ingest(ledgerStore.ensure(String(parentId), cwd))
    } else {
      for (const rec of ledgerStore.records.values()) ingest(rec)
    }
    return bySessionId.get(sid)
  }

  function guardExecution(exec) {
    const role = roleOf(exec.agent)
    if (!isReadOnlyRole(role)) return undefined
    const name = exec.name ?? exec.toolName
    if (name === 'send_message') {
      // Read-only roles may report ONLY to their delegating parent (the Lead); never peer-to-peer.
      const target = String(exec.arguments?.agent ?? '').trim().toLowerCase()
      let parentName
      try { parentName = ctx?.subagents?.namesOf?.(exec.agent)?.parent } catch {}
      const allowedNames = new Set(['lead'])
      if (parentName) allowedNames.add(String(parentName).toLowerCase())
      if (!allowedNames.has(target)) {
        return 'Environment First Team (' + role + '): read-only roles may only send_message to the Lead (agent: "' + (parentName ?? 'lead') + '"). Peer messaging is not allowed for this role.'
      }
      return undefined
    }
    if (READ_ONLY_ALLOW.includes(name)) return undefined
    return 'Environment First Team (' + role + '): this role is strictly read-only. Tool "' + String(name) + '" is forbidden. Use only read, glob, grep, read_image, or environment_audit and report findings in text.'
  }

  return { bySessionId, loadRootMembers, roleOf, guardExecution, isReadOnlyRole }
}