/**
 * M3a controlled builder <-> builder coordination.
 *
 * `peerCoord` is an opt-in Team pool switch (default false). While it is off a
 * builder member may send_message only to the Lead. While it is on, a builder
 * may message another builder in the same root tree when the first line carries
 * a coordination kind and a task id known to the official board or the ledger,
 * within the 10s and per-turn rate limits. The guard only decides whether the
 * tool call may run: it never writes the ledger, task dependencies, scopes,
 * candidates or acceptance criteria, so a message body cannot grant permission.
 */

export const COORD_KINDS = Object.freeze(['contract', 'order', 'conflict', 'blocker'])
export const COORD_WINDOW_MS = 10_000
export const COORD_MAX_PER_WINDOW = 2
export const COORD_MAX_PER_TURN = 3

const COORD_HEADER = new RegExp('^\\[coord:(' + COORD_KINDS.join('|') + ')\\] task=(\\S+)(?=\\s|$)')

export const COORD_FORMAT_HINT = 'A builder peer message must start with a first line of the form '
  + '"[coord:(contract|order|conflict|blocker)] task=<task id>" (for example '
  + '"[coord:contract] task=task-14 API change"); put the details on later lines.'

const DENY_PREFIX = 'Environment First Team (builder): '

function deny(reason) {
  return DENY_PREFIX + reason
}

/** Parse the required coordination header from the first line of a message. */
export function parseCoordHeader(message) {
  const text = typeof message === 'string' ? message : ''
  const firstLine = text.split(/\r?\n/, 1)[0].trim()
  const match = COORD_HEADER.exec(firstLine)
  return match === null ? undefined : { kind: match[1], taskId: match[2] }
}

/**
 * Per-session sliding window + per-turn counter. `now` and `turnKey` are
 * injected so callers can track turn boundaries from session events and tests
 * can advance a fake clock. Only accepted messages consume quota.
 */
export function createPeerCoordLimiter({
  now = Date.now,
  windowMs = COORD_WINDOW_MS,
  maxPerWindow = COORD_MAX_PER_WINDOW,
  maxPerTurn = COORD_MAX_PER_TURN,
} = {}) {
  const clock = typeof now === 'function' ? now : () => now
  const bySession = new Map()

  function tryConsume(sessionId, turnKey) {
    const id = String(sessionId)
    const at = Number(clock())
    if (!Number.isFinite(at)) return { ok: false, limit: 'clock' }
    let state = bySession.get(id)
    if (state === undefined) {
      state = { times: [], turnKey: undefined, turnCount: 0 }
      bySession.set(id, state)
    }
    const key = turnKey === undefined || turnKey === null ? undefined : String(turnKey)
    if (state.turnKey !== key) {
      // A new turn starts with a fresh per-turn budget; the 10s window is wall-clock,
      // so it survives a turn boundary and cannot be reset by ending a turn.
      state.turnKey = key
      state.turnCount = 0
    }
    state.times = state.times.filter(t => at - t < windowMs)
    if (state.times.length >= maxPerWindow) return { ok: false, limit: 'window' }
    if (state.turnCount >= maxPerTurn) return { ok: false, limit: 'turn' }
    state.times.push(at)
    state.turnCount += 1
    return { ok: true }
  }

  function forget(sessionId) {
    bySession.delete(String(sessionId))
  }

  return { tryConsume, forget, size: () => bySession.size }
}

/**
 * Tracks each member session's current turn from the global session/event
 * stream. A new `turn/start` always produces a fresh opaque key, so the guard
 * can reset the per-turn budget without reading host session internals.
 */
export function createPeerTurnTracker() {
  const bySession = new Map()
  let sequence = 0

  function observe(sessionId, event) {
    const id = String(sessionId)
    if (event?.type === 'turn/start') {
      sequence += 1
      bySession.set(id, 'turn:' + sequence)
    } else if (event?.type === 'turn/end') {
      bySession.delete(id)
    }
  }

  function turnOf(sessionId) {
    return bySession.get(String(sessionId))
  }

  function forget(sessionId) {
    bySession.delete(String(sessionId))
  }

  return { observe, turnOf, forget }
}

/**
 * Build the synchronous tool guard for builder send_message calls.
 * `rootOf`, `rootPathOf`, `turnOf` and `limiter` are injectable for tests; the
 * defaults read the injected Team host services. `check(exec, { roleOf })`
 * returns a denial string or undefined.
 */
export function createPeerCoordGuard({
  ctx,
  ledgerStore,
  rootOf,
  rootPathOf,
  turnOf,
  limiter,
  now,
} = {}) {
  const coordLimiter = limiter ?? createPeerCoordLimiter({ ...(now === undefined ? {} : { now }) })
  const coordTurnOf = typeof turnOf === 'function' ? turnOf : () => undefined
  const resolveRoot = typeof rootOf === 'function'
    ? rootOf
    : agent => {
      try { return ctx?.subagents?.rootOf?.(agent) ?? agent } catch { return agent }
    }

  function selfName(agent) {
    try { return ctx?.subagents?.namesOf?.(agent)?.self } catch { return undefined }
  }

  function rootIdOf(agent) {
    let root
    try { root = resolveRoot(agent) } catch { root = undefined }
    const id = root?.session?.id ?? root?.id
    return id === undefined || id === null ? undefined : String(id)
  }

  function resolveLedger(root, sender) {
    const id = root?.session?.id ?? root?.id ?? sender?.session?.header?.parentSession ?? sender?.session?.id
    if (id === undefined || id === null || String(id) === '') {
      return { rootId: undefined, rec: undefined, error: 'root session is unknown' }
    }
    let rootPath
    try {
      rootPath = typeof rootPathOf === 'function'
        ? rootPathOf(root)
        : (ctx?.workingDirectory?.get?.(root?.session) ?? root?.session?.header?.cwd)
    } catch {}
    try {
      return { rootId: String(id), rec: ledgerStore.ensure(String(id), rootPath) }
    } catch (error) {
      return { rootId: String(id), rec: undefined, error: error instanceof Error ? error.message : String(error) }
    }
  }

  function knownTaskIds(rec, sender, root) {
    const ids = new Set(Object.keys(rec?.state?.tasks ?? {}))
    for (const caller of [sender, root]) {
      if (caller === undefined || caller === null) continue
      try {
        const tasks = ctx?.agentTeams?.listTasks?.(caller)
        if (Array.isArray(tasks)) {
          for (const task of tasks) if (task?.id !== undefined) ids.add(String(task.id))
        }
      } catch {}
    }
    return ids
  }

  function check(exec, deps = {}) {
    const agent = exec?.agent
    if (agent === undefined || agent === null) return undefined
    const roleOf = typeof deps.roleOf === 'function' ? deps.roleOf : () => undefined
    const args = exec.arguments ?? exec.args ?? {}
    const targetRaw = typeof args.agent === 'string' ? args.agent.trim() : ''
    if (targetRaw === '') {
      return deny('send_message requires the agent name of the Lead or of another builder in your root tree.')
    }
    const targetLower = targetRaw.toLowerCase()
    const root = resolveRoot(agent)
    const leadIds = new Set(['lead'])
    for (const value of [root?.id, root?.session?.id, selfName(root)]) {
      if (value !== undefined && value !== null && String(value) !== '') leadIds.add(String(value).toLowerCase())
    }
    if (leadIds.has(targetLower)) return undefined

    const senderSessionId = String(agent.session?.id ?? agent.id ?? '')
    if (senderSessionId !== '' && targetLower === senderSessionId.toLowerCase()) {
      return deny('send_message requires another agent: a builder cannot coordinate with itself. Report to the Lead (agent: "lead").')
    }

    const { rootId, rec, error } = resolveLedger(root, agent)
    if (rootId === undefined) {
      return deny('cannot resolve the root tree, so peer coordination is disabled. Only the Lead may be messaged (agent: "lead").')
    }
    if (rec === undefined || rec.healthy !== true) {
      return deny('the Team ledger for the root tree is unavailable, so peer coordination is disabled. Only the Lead may be messaged (agent: "lead").'
        + (error === undefined ? '' : ' (' + error + ')'))
    }
    if (rec.state?.pool?.config?.peerCoord !== true) {
      return deny('peer coordination is disabled (peerCoord=false): a builder member may only send_message to the Lead (agent: "lead"); relay peer questions through the Lead.')
    }

    let agents = []
    try { agents = ctx?.agents?.list?.() ?? [] } catch { agents = [] }
    let sameBuilder
    let sameNonBuilder
    let foreign = false
    let self = false
    for (const candidate of agents) {
      if (candidate === undefined || candidate === null) continue
      const candidateIds = [selfName(candidate), candidate.session?.id, candidate.id]
      const matches = candidateIds.some(value =>
        value !== undefined && value !== null && String(value).toLowerCase() === targetLower)
      if (!matches) continue
      if (candidate === agent
        || (senderSessionId !== '' && String(candidate.session?.id ?? '') === senderSessionId)
        || (senderSessionId !== '' && String(candidate.id ?? '') === senderSessionId)) {
        self = true
        continue
      }
      if (rootIdOf(candidate) !== rootId) {
        foreign = true
        continue
      }
      let role
      try { role = roleOf(candidate) } catch { role = undefined }
      if (role === 'builder') sameBuilder ??= candidate
      else sameNonBuilder ??= candidate
    }

    if (sameBuilder === undefined) {
      // A same-tree builder that is not live/resident can still be addressed by its
      // durable session id; the root ledger's member roster carries its role.
      const member = rec.state?.members?.[targetRaw]
      if (member !== undefined && typeof member.role === 'string' && member.cancelled !== true) {
        if (member.role === 'builder') sameBuilder = { cold: true, sessionId: targetRaw }
        else sameNonBuilder ??= { cold: true, role: member.role }
      }
    }

    if (sameBuilder === undefined) {
      if (self) {
        return deny('send_message requires another agent: a builder cannot coordinate with itself. Report to the Lead (agent: "lead").')
      }
      if (foreign) {
        return deny('target "' + targetRaw + '" is outside your root tree. Cross-tree peer coordination is not allowed; only another builder in the same root tree (or the Lead) may be messaged.')
      }
      if (sameNonBuilder !== undefined) {
        let role
        if (sameNonBuilder.cold === true) role = sameNonBuilder.role
        else { try { role = roleOf(sameNonBuilder) } catch { role = undefined } }
        const label = role === 'scout' || role === 'critic' ? 'a read-only ' + role : 'not a builder'
        return deny('target "' + targetRaw + '" is ' + label + '. Builder peer coordination allows only another builder in the same root tree; send findings and questions to the Lead (agent: "lead") instead.')
      }
      return deny('target "' + targetRaw + '" is not a builder in your root tree. Builder peer coordination allows only another builder in the same root tree (or the Lead); relay through the Lead (agent: "lead") otherwise.')
    }

    const header = parseCoordHeader(args.message)
    if (header === undefined) return deny(COORD_FORMAT_HINT)

    const taskIds = knownTaskIds(rec, agent, root)
    if (!taskIds.has(header.taskId)) {
      return deny('task "' + header.taskId + '" in the [coord:' + header.kind + '] header is not known on the official task board or in the Team ledger; use a real task id.')
    }

    if (senderSessionId === '') {
      return deny('cannot identify the sending session for peer coordination rate limiting; summarize the issue and send it to the Lead (agent: "lead") instead.')
    }
    const verdict = coordLimiter.tryConsume(senderSessionId, coordTurnOf(senderSessionId))
    if (verdict.ok !== true) {
      if (verdict.limit === 'clock') {
        return deny('peer coordination rate limiting is unavailable; summarize the issue and send it to the Lead (agent: "lead") instead.')
      }
      if (verdict.limit === 'turn') {
        return deny('peer coordination limit reached: at most 3 builder peer messages per turn from this session. Summarize the issue and send it to the Lead (agent: "lead") instead.')
      }
      return deny('peer coordination rate limit reached: at most 2 builder peer messages per 10 seconds from this session. Summarize the issue and send it to the Lead (agent: "lead") instead.')
    }
    return undefined
  }

  function forgetSession(sessionId) {
    coordLimiter.forget(sessionId)
  }

  return { check, forgetSession, limiter: coordLimiter }
}
