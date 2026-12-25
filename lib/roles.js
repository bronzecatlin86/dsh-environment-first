import { createPeerCoordGuard } from './peer-coord.js'

export const BUILDER_PRESET_ID = 'environment-first-team'
export const READ_ONLY_ALLOW = ['read', 'glob', 'grep', 'read_image', 'environment_audit', 'send_message', 'list_agents']
export const ROLE_PERSONAS = {
  scout: 'You are a read-only scout teammate in an Environment First Team. Investigate the workspace thoroughly using read, glob, grep, read_image, and environment_audit. Do not modify files and do not run shell commands. Send your concise, evidence-backed report to the Lead with send_message({ agent: "lead", message: "..." }) citing exact file paths and line numbers, concrete findings, and open questions; the Lead completes the official task.',
  critic: 'You are a read-only critic teammate in an Environment First Team. Review the artifacts and changes described in your brief for correctness, regressions, missing edge cases, and security risks using read, glob, grep, and read_image; do not modify files and do not run shell commands. Do not give abstract style nitpicks. Send your report to the Lead via send_message({ agent: "lead", message: "..." }) in exactly two sections: ## Observed (defects directly visible in code; each with exact file:line, the concrete input or call path that triggers it, why it fails, and a specific test or command the Lead can run to reproduce) and ## Hypotheses (unproven suspicions or risks; each stating what probe or test would confirm or refute it; write \'None\' if empty). State explicitly when Observed is empty. You cannot run commands, so never claim you reproduced something at runtime; the Lead reproduces findings before acting on them, and Hypotheses never block task completion. Do not call team_task_update(action:"complete"); the Lead verifies and completes the official manual task.',
}

export function isReadOnlyRole(role) {
  return role === 'scout' || role === 'critic'
}

export function presetForRole(role) {
  return BUILDER_PRESET_ID
}

export function createRoleRegistry({ ledgerStore, ctx, peerCoord }) {
  const bySessionId = new Map()
  // The builder boundary is enforced by default: a caller that forgets to wire
  // peer coordination still gets peerCoord=false behavior (Lead-only messaging).
  const peerGuard = peerCoord ?? createPeerCoordGuard({ ctx, ledgerStore })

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
    const name = exec.name ?? exec.toolName
    if (isReadOnlyRole(role)) {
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
    if (role !== 'builder' || name !== 'send_message') return undefined
    try {
      return peerGuard.check(exec, { roleOf })
    } catch (error) {
      // Peer coordination narrows builder messaging; an internal failure must not widen it.
      return 'Environment First Team (builder): peer coordination guard failed closed: ' + (error instanceof Error ? error.message : String(error))
    }
  }

  return { bySessionId, loadRootMembers, roleOf, guardExecution, isReadOnlyRole }
}
