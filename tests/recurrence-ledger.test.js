import test from 'node:test'
import assert from 'node:assert/strict'
import { buildRecurrenceEvents, findRecurrenceProposals } from '../lib/recurrence.js'
import { createLedgerStore } from '../lib/ledger.js'

test('M3 recurrence: same stable diagnostic across >=2 distinct tasks triggers ONE deduplicated proposal, excluding timeouts and same-task retries', () => {
  const store = createLedgerStore({ persist: false })
  const outcomeFail = {
    status: 'FAIL',
    results: [
      { id: 'unit', status: 'FAIL', exitCode: 1, timedOut: false, diagnostics: [{ id: 'diag-abc', message: 'AssertionError: expected true' }] },
      { id: 'unit', status: 'BLOCKED', exitCode: null, timedOut: true, diagnostics: [{ id: 'diag-timeout', message: 'timed out' }] },
    ],
  }
  store.commitBatch('s', undefined, buildRecurrenceEvents(outcomeFail, ['t1']))
  store.commitBatch('s', undefined, buildRecurrenceEvents(outcomeFail, ['t1']))
  assert.equal(findRecurrenceProposals(store.ensure('s').state).length, 0)
  store.commitBatch('s', undefined, buildRecurrenceEvents(outcomeFail, ['t2']))
  const props = findRecurrenceProposals(store.ensure('s').state)
  assert.equal(props.length, 1)
  assert.equal(props[0].key, 'unit|diag-abc')
  assert.equal(props[0].taskIds.length, 2)
  store.commit('s', undefined, { type: 'recurrence_proposed', key: props[0].key, proposalTaskId: 'task-proposal-99' })
  assert.equal(findRecurrenceProposals(store.ensure('s').state).length, 0)
})
