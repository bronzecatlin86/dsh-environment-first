import { randomUUID } from 'node:crypto'

import {
  collectTeamIssues,
  formatTeamGuardMessage,
  shouldAutoEnableTeam,
  TEAM_PROTOCOL,
} from './lib/team.js'

export const name = 'environment-first-team'
export const inject = ['agentTeams', 'subagents', 'agents', 'systemPrompt']

const GUARD_SECTION = 'team:environment-first'
const GUARD_SECTION_RETIREMENT = 'The Environment First Team protocol is no longer available.'

export function apply(ctx) {
  const roots = new Set()
  const turns = new Map()

  function stateFor(sessionId) {
    let state = turns.get(sessionId)
    if (state === undefined) {
      state = { turn: undefined, touched: new Set(), remindedTurn: undefined }
      turns.set(sessionId, state)
    }
    return state
  }

  function enabled(agent) {
    try {
      return ctx.agentTeams.isEnabled(agent) === true
    } catch {
      return false
    }
  }

  function isRoot(agent) {
    try {
      return ctx.subagents.rootOf(agent) === agent
    } catch {
      return false
    }
  }

  async function enableForNewRoot(agent, source, signal) {
    const session = agent.session
    const origin = session?.header?.origin
    if (origin === 'subagent') return
    roots.add(session.id)
    if (source !== 'startup') return
    if (enabled(agent)) return
    let events = []
    if (session.seq > session.inheritedEventCount) {
      events = await session.readEvents(session.inheritedEventCount)
    }
    if (!shouldAutoEnableTeam({ source, origin, enabled: false, events })) return
    await ctx.agentTeams.setEnabled(agent, true, signal)
  }

  function recordEvent(session, event) {
    if (session === undefined || session === null || !roots.has(session.id)) return
    if (event.type === 'turn/start') {
      const state = stateFor(session.id)
      state.turn = event.data?.turn
      state.touched = new Set()
      state.remindedTurn = undefined
      return
    }
    if (event.type === 'team/task') {
      const id = event.data?.task?.id
      if (id !== undefined) stateFor(session.id).touched.add(id)
      return
    }
    if (event.type === 'turn/end') turns.delete(session.id)
  }

  async function handleStop({ agent, turn, signal }) {
    if (agent === undefined || agent === null) return
    if (signal?.aborted) return
    if (!isRoot(agent)) return
    if (!enabled(agent)) return
    const state = stateFor(agent.session.id)
    if (state.remindedTurn === turn) return
    const touched = state.turn === turn || state.turn === undefined ? state.touched : new Set()
    const tasks = ctx.agentTeams.listTasks(agent)
    const issues = collectTeamIssues({
      tasks,
      touchedIds: touched,
      rootId: agent.id,
      statusOf: id => ctx.agents.get(id)?.status,
    })
    if (issues.length === 0) return
    state.remindedTurn = turn
    agent.steer({
      role: 'user',
      id: randomUUID(),
      content: [{ type: 'text', text: formatTeamGuardMessage(issues) }],
      source: { kind: 'environment-first-team-guard' },
    })
  }

  ctx.on('agent/created', async ({ agent, source, signal }) => {
    if (agent === undefined || agent === null) return
    await enableForNewRoot(agent, source, signal)
  })

  ctx.on('agent/disposed', ({ agent }) => {
    if (agent === undefined || agent === null) return
    roots.delete(agent.session.id)
    turns.delete(agent.session.id)
  })

  ctx.on('session/event', recordEvent, { global: true })

  ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    try {
      await handleStop({ agent, turn, signal })
    } catch (error) {
      ctx.logger?.warn?.('environment-first team guard skipped: ' + (error instanceof Error ? error.message : String(error)))
    }
  })

  ctx.systemPrompt.section({
    name: GUARD_SECTION,
    retirement: GUARD_SECTION_RETIREMENT,
    order: (ctx.systemPrompt.getSectionOrder?.('TEAM_POLICY') ?? 600) + 1,
    text: ({ agent }) => enabled(agent) ? TEAM_PROTOCOL : '',
  })
}
