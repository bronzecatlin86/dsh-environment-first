import { randomUUID } from 'node:crypto'
import { isReadOnlyRole, presetForRole } from './roles.js'

export const LEASE_GRACE_MS = 60_000

export function makeDispatchKey(taskId, epoch, attempt) {
  return 'EFT-DK:' + taskId + ':' + epoch + ':' + attempt + ':' + randomUUID().slice(0, 8)
}

export function formatDispatchHeader(dk) {
  return '[EFT-DISPATCH ' + dk + ']'
}

function textOfContent(content) {
  if (!Array.isArray(content)) return ''
  return content.map(b => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
}

/**
 * Search a member's committed session events for the exact dispatch header line (structured, not fuzzy substring).
 * Events to inspect: 'agent/inbox/spliced' (queued inbox items) and 'user/message' (consumed user messages).
 */
export function memberSessionContainsDispatchKey(sessionEvents, dispatchKey) {
  const needle = formatDispatchHeader(dispatchKey)
  for (const ev of sessionEvents ?? []) {
    if (ev.type === 'user/message') {
      if (textOfContent(ev.data?.content).includes(needle)) return true
    } else if (ev.type === 'agent/inbox/spliced') {
      const splice = ev.data
      const items = splice?.items ?? splice?.messages ?? (Array.isArray(splice) ? splice : [])
      if (JSON.stringify(items).includes(needle)) return true
    }
  }
  return false
}

export async function readMemberEventsSafe(agentsService, childId) {
  const agent = agentsService?.get?.(childId)
  if (agent?.session?.readEvents) {
    const events = await agent.session.readEvents(0)
    return { readable: true, events, source: 'live' }
  }
  return { readable: false, events: [], source: 'unavailable' }
}