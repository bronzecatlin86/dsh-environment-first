import test from 'node:test'
import assert from 'node:assert/strict'
import { createAutoAdvanceController } from '../lib/auto-advance.js'

test('M2.5b auto-advance: disabled by default, debounces triggers, and pauses on halt conditions with single notification', async () => {
  let advances = 0
  const notes = []
  const ctrl = createAutoAdvanceController({
    debounceMs: 10,
    onAdvance: async () => { advances++; return advances >= 2 ? { haltReason: 'manual-acceptance-required', haltDetails: 'task m needs Lead sign-off' } : null },
    notifyLead: async (id, reason, details) => { notes.push({ id, reason, details }) },
    logger: { warn() {} },
  })
  assert.equal(ctrl.getStatus('r1').enabled, false)
  ctrl.trigger('r1')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(advances, 0)
  ctrl.setEnabled('r1', true, { wallClockMs: 60_000, maxAttempts: 2 })
  ctrl.trigger('r1'); ctrl.trigger('r1'); ctrl.trigger('r1')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(advances, 1)
  ctrl.trigger('r1')
  await new Promise(r => setTimeout(r, 30))
  assert.equal(advances, 2)
  assert.equal(ctrl.getStatus('r1').enabled, false)
  assert.equal(ctrl.getStatus('r1').pausedReason, 'manual-acceptance-required')
  ctrl.trigger('r1')
  await new Promise(r => setTimeout(r, 20))
  assert.equal(notes.length, 1)
  assert.equal(notes[0].reason, 'manual-acceptance-required')
})

test('M2.5b auto-advance dispose clears pending timers and suppresses callbacks', async () => {
  let advances = 0
  const ctrl = createAutoAdvanceController({
    debounceMs: 10,
    onAdvance: async () => { advances++; return null },
    notifyLead: async () => {},
    logger: { warn() {} },
  })
  ctrl.setEnabled('r-dispose', true, { wallClockMs: 60_000, maxAttempts: 2 })
  ctrl.trigger('r-dispose')
  ctrl.dispose()
  await new Promise(r => setTimeout(r, 30))
  assert.equal(advances, 0)
  assert.equal(ctrl.getStatus('r-dispose').enabled, false)
})
