export function buildRecurrenceEvents(outcome, taskIds) {
  if (!Array.isArray(taskIds) || taskIds.length === 0 || outcome?.status !== 'FAIL') return []
  const cleanTasks = [...new Set(taskIds.filter(id => typeof id === 'string' && id !== ''))]
  if (cleanTasks.length === 0) return []
  const events = []
  const seenInRun = new Set()
  for (const result of outcome.results ?? []) {
    if (result.status !== 'FAIL' || result.timedOut === true || result.exitCode === null || result.exitCode === undefined) continue
    if (result.baselineDelta && typeof result.baselineDelta.comparable === 'boolean') {
      if (result.baselineDelta.comparable !== true) continue
      for (const item of result.baselineDelta.new ?? []) {
        if (!item?.diagnosticId) continue
        const key = result.id + '|' + item.diagnosticId
        if (seenInRun.has(key)) continue
        seenInRun.add(key)
        events.push({ type: 'recurrence', key, checkId: result.id, diagnosticId: item.diagnosticId, message: String(item.message ?? '').slice(0, 300), taskIds: cleanTasks })
      }
      continue
    }
    for (const d of result.diagnostics ?? []) {
      if (!d?.id || typeof d.id !== 'string') continue
      const key = result.id + '|' + d.id
      if (seenInRun.has(key)) continue
      seenInRun.add(key)
      events.push({ type: 'recurrence', key, checkId: result.id, diagnosticId: d.id, message: String(d.message ?? '').slice(0, 300), taskIds: cleanTasks })
    }
  }
  return events
}

export function findRecurrenceProposals(ledgerState, { threshold = 2 } = {}) {
  const proposals = []
  for (const [key, rec] of Object.entries(ledgerState.recurrences ?? {})) {
    if (!rec || rec.proposedAt) continue
    const tasks = Object.keys(rec.taskHits ?? {})
    if (tasks.length >= threshold) proposals.push({ key, checkId: rec.checkId, diagnosticId: rec.diagnosticId, message: rec.message, taskIds: tasks })
  }
  return proposals
}