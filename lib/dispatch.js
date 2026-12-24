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
function blocksText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(b => {
    if (!b || typeof b !== 'object') return ''
    return typeof b.text === 'string' ? b.text : ''
  }).filter(Boolean).join(' ')
}

export function extractLatestReportText(events, { afterTime } = {}) {
  const list = Array.isArray(events) ? events : []
  for (let i = list.length - 1; i >= 0; i--) {
    const ev = list[i]
    if (afterTime !== undefined && typeof ev?.time === 'number' && ev.time < afterTime) continue
    if (ev.type === 'tool/call' && ev.data?.name === 'send_message') {
      const rawArgs = ev.data?.arguments
      let parsed = rawArgs
      if (typeof rawArgs === 'string') { try { parsed = JSON.parse(rawArgs) } catch {} }
      const msg = parsed && typeof parsed.message === 'string' ? parsed.message : ''
      if (msg.trim() !== '') return { text: msg.trim().slice(0, 2500), source: 'send_message' }
    }
  }
  for (let i = list.length - 1; i >= 0; i--) {
    const ev = list[i]
    if (afterTime !== undefined && typeof ev?.time === 'number' && ev.time < afterTime) continue
    if (ev.type === 'assistant/message') {
      const msg = ev.data?.message
      const text = blocksText(msg?.content ?? ev.data?.content)
      if (text.trim() !== '') return { text: text.trim().slice(0, 2500), source: 'assistant' }
    }
  }
  return undefined
}
