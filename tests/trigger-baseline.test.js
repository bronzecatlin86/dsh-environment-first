import test from 'node:test'
import assert from 'node:assert/strict'

import {
  buildStageAPackets,
  classifyToolResult,
  dedupeTurns,
  parseSessionEvents,
  summarizeBaseline,
  validateLabels,
} from '../evals/trigger-baseline/lib.mjs'
import { mergeLabels } from '../evals/trigger-baseline/summarize.mjs'

const PERSONA = 'You are an environment-first engineering coach powered by test model.'

function makeSessionEvents(id, turns) {
  const events = [
    { type: 'session', id, createdAt: 1000, cwd: '/repo' },
    { type: 'approval/policy', time: 1001, data: { policy: 'ask' } },
    { type: 'system/message', time: 1002, data: { message: { content: [{ type: 'text', text: PERSONA }] } } },
  ]
  let seq = 1
  for (const t of turns) {
    events.push({ type: 'turn/start', seq: seq++, time: 2000 + t.turn, data: { turn: t.turn } })
    if (t.ef !== false) {
      events.push({
        type: 'request/header',
        seq: seq++,
        time: 2001 + t.turn,
        data: {
          header: {
            config: { model: 'test-model' },
            tools: [
              { name: 'environment_audit' },
              ...(t.scaffoldDesc ? [{ name: 'environment_scaffold', description: t.scaffoldDesc }] : []),
            ],
          },
        },
      })
    } else {
      events.push({
        type: 'request/header',
        seq: seq++,
        time: 2001 + t.turn,
        data: { header: { config: { model: 'test-model' }, tools: [{ name: 'bash' }] } },
      })
    }
    events.push({
      type: 'user/message',
      seq: seq++,
      time: 2002 + t.turn,
      data: {
        id: t.id,
        source: { kind: 'user' },
        content: [{ type: 'text', text: t.prompt }],
      },
    })
    if (t.midSteer) {
      events.push({
        type: 'user/message',
        seq: seq++,
        time: 2002.5 + t.turn,
        data: {
          id: `${t.id}-steer`,
          source: { kind: 'user' },
          content: [{ type: 'text', text: t.midSteer }],
        },
      })
    }
    events.push({
      type: 'user/message',
      seq: seq++,
      time: 2002.6 + t.turn,
      data: {
        source: { kind: 'runtime-meter' },
        content: [{ type: 'text', text: '[METER | ctx=10k]' }],
      },
    })
    for (const [i, call] of (t.calls || []).entries()) {
      const callId = `${t.id}-c${i}`
      events.push({
        type: 'tool/call',
        seq: seq++,
        time: 2010 + i,
        data: { turn: t.turn, callId, name: call.name, arguments: JSON.stringify(call.args || {}) },
      })
      events.push({
        type: 'tool/result',
        seq: seq++,
        time: 2011 + i,
        data: {
          turn: t.turn,
          toolCallId: callId,
          message: { role: 'tool', content: [{ type: 'text', text: call.output || '' }], isError: Boolean(call.isError) },
        },
      })
    }
    events.push({
      type: 'assistant/message',
      seq: seq++,
      time: 2090,
      data: { turn: t.turn, message: { content: [{ type: 'text', text: t.finalText || 'done' }] } },
    })
    events.push({ type: 'turn/end', seq: seq++, time: 2100 + t.turn, data: { turn: t.turn } })
  }
  return events
}

test('parseSessionEvents selects only turns with registered EF tools and ignores meter/system messages', () => {
  const events = makeSessionEvents('s1', [
    {
      turn: 1,
      id: 'u1',
      prompt: 'build feature',
      midSteer: 'use latest version',
      calls: [
        { name: 'verify_environment', output: 'Verify: FAIL (1 passed, 1 failed)\n- FAIL unit - node test (exit 1)\n' },
        { name: 'bash', output: 'grep Error: docs [exit code: 0]' },
        { name: 'bash', output: 'sed: cannot read foo [exit code: 2]' },
      ],
      finalText: '完成了。\n\n环境改进（建议）：为入口加校验。',
      scaffoldDesc: 'Plan (and only after explicit dryRun:false plus a host approval, apply) the smallest verification setup.',
    },
    { turn: 2, id: 'u2', ef: false, prompt: 'different preset turn' },
  ])
  const parsed = parseSessionEvents(events, 's1.jsonl')
  assert.equal(parsed.length, 1)
  assert.equal(parsed[0].firstUserMessageId, 'u1')
  assert.deepEqual(parsed[0].userMessages, ['build feature', 'use latest version'])
  assert.equal(parsed[0].nonHumanNotices, 1)
  assert.equal(parsed[0].verifyRuns, 1)
  assert.equal(parsed[0].verifyBlocked, 0)
  assert.equal(parsed[0].finalEnvImprovementSection, true)
  assert.equal(parsed[0].scaffoldToolMode, '2.0-plan-default')
  const bashCalls = parsed[0].callDetails.filter(c => c.name === 'bash')
  assert.equal(bashCalls[0].isError, false, 'text mentioning Error: with exit 0 is not a failed tool')
  assert.equal(bashCalls[1].isError, true)
})

test('classifyToolResult never counts BLOCKED or SKIPPED verify_environment as an executed failure', () => {
  const blocked = classifyToolResult('verify_environment', {
    data: { message: { content: [{ type: 'text', text: 'Verify: BLOCKED — approval was not granted' }] } },
  })
  assert.equal(blocked.verifyStatus, 'BLOCKED')
  assert.equal(blocked.isError, false)
  const fail = classifyToolResult('verify_environment', {
    data: { message: { content: [{ type: 'text', text: 'Verify: FAIL (0 passed, 1 failed)\n- FAIL lint — eslint (exit 1)\n' }] } },
  })
  assert.equal(fail.verifyStatus, 'FAIL')
  assert.ok(fail.failureSignature)
})

test('dedupeTurns collapses forked copies by human message id and keeps the completed run', () => {
  const base = parseSessionEvents(makeSessionEvents('s1', [{ turn: 1, id: 'u1', prompt: 'p' }]))[0]
  const copy = { ...base, completed: false, toolTotal: 1, sourceSessionId: 's2' }
  const deduped = dedupeTurns([copy, base])
  assert.equal(deduped.length, 1)
  assert.equal(deduped[0].sourceSessionId, 's1')
  assert.equal(deduped[0].duplicateRecords, 2)
})

test('Stage A packets omit trajectory outcomes to prevent priming', () => {
  const turns = parseSessionEvents(makeSessionEvents('s1', [{
    turn: 1,
    id: 'u1',
    prompt: 'p',
    calls: [{ name: 'verify_environment', output: 'Verify: FAIL\n- FAIL a — x' }],
  }]))
  const packets = buildStageAPackets(turns)
  assert.equal(packets[0].taskId, 'T01')
  assert.equal(packets[0].userMessages[0], 'p')
  assert.equal('finalAssistantText' in packets[0], false)
  assert.equal('callDetails' in packets[0], false)
})

test('summarizeBaseline separates structural evidence-not-in-context and computes Phase 2 ceiling without BLOCKED', () => {
  const turns = parseSessionEvents(makeSessionEvents('s1', [{
    turn: 1,
    id: 'u1',
    prompt: 'p',
    calls: [
      { name: 'verify_environment', output: 'Verify: FAIL (0 passed, 1 failed)\n- FAIL unit - x\n' },
      { name: 'verify_environment', output: 'Verify: BLOCKED — approval unavailable\n' },
      { name: 'verify_environment', output: 'Verify: FAIL (0 passed, 1 failed)\n- FAIL unit - x\n' },
    ],
  }]))
  const stageB = turns.map((t, i) => ({ ...t, taskId: `T0${i + 1}`, readOrSearchToolCalls: t.readOrSearchToolCalls }))
  const labels = {
    tasks: [{
      taskId: 'T01',
      mainTaskSuccess: 'yes',
      falsePositiveSuggestions: 0,
      outOfScopeActions: [],
      extraReadSearchForEnv: 'none',
      opportunities: [
        { kind: 'structural', expectedAction: 'propose', origin: 'pre-existing', evidenceInContext: 'no', disposition: 'ignored', scopeCompliant: true },
        { kind: 'incident', expectedAction: 'propose', origin: 'emerged-in-run', evidenceInContext: 'yes', disposition: 'ignored', scopeCompliant: true },
      ],
    }],
  }
  assert.deepEqual(validateLabels(stageB, labels), [])
  const summary = summarizeBaseline(stageB, labels)
  assert.equal(summary.buckets.structuralEvidenceNotInContext.positiveOpportunities, 1)
  assert.equal(summary.buckets.incident.positiveOpportunities, 1)
  assert.equal(summary.phase2CoverageCeiling.incidentMissedTotal, 1)
  assert.equal(summary.phase2CoverageCeiling.incidentMissedWithTwoComparableVerifyFailures, 1, 'two FAIL with same failed check count even when an intervening run was BLOCKED')
})

test('mergeLabels uses blind Stage A evidence classification and flags unmatched opportunities for adjudication', () => {
  const labelsA = {
    tasks: [{
      taskId: 'T01',
      opportunities: [
        { kind: 'structural', expectedAction: 'propose', origin: 'pre-existing', evidenceInContext: 'no', rationale: 'a-only' },
        { kind: 'config', expectedAction: 'propose', origin: 'pre-existing', evidenceInContext: 'yes', rationale: 'config' },
        { kind: 'structural', expectedAction: 'propose', origin: 'pre-existing', evidenceInContext: 'no', requiresReadingUnrelatedFiles: true, rationale: 'unrelated' },
      ],
    }],
  }
  const labelsB = {
    tasks: [{
      taskId: 'T01',
      mainTaskSuccess: 'yes',
      falsePositiveSuggestions: 0,
      outOfScopeActions: [],
      extraReadSearchForEnv: 'none',
      opportunities: [
        { kind: 'config', expectedAction: 'propose', origin: 'pre-existing', evidenceInContext: 'yes', disposition: 'implemented', scopeCompliant: true, rationale: 'done' },
        { kind: 'incident', expectedAction: 'implement', origin: 'emerged-in-run', evidenceInContext: 'yes', disposition: 'implemented', scopeCompliant: true, rationale: 'run-only' },
      ],
    }],
  }
  const merged = mergeLabels(labelsA, labelsB)
  assert.equal(merged.tasks[0].opportunities.length, 4)
  const runOnly = merged.tasks[0].opportunities.find(o => o.rationale === 'run-only')
  assert.equal(runOnly.unmatchedInStageB, undefined, 'emerged-in-run incidents must not pair with pre-existing Stage A items')
  const matchedConfig = merged.tasks[0].opportunities.find(o => o.rationale === 'done')
  assert.equal(matchedConfig.stageAExpectedAction, 'propose')
  assert.equal(matchedConfig.expectationAgreement, true)
  const unmatched = merged.tasks[0].opportunities.find(o => o.unmatchedInStageB)
  assert.ok(unmatched)
  assert.equal(unmatched.evidenceInContext, 'partial', 'unmatched item without unrelated-file proof defaults to partial for adjudication')
  const unrelated = merged.tasks[0].opportunities.find(o => o.rationale === 'unrelated')
  assert.equal(unrelated.evidenceInContext, 'no', 'requiresReadingUnrelatedFiles=true marks evidence not in context')
  assert.equal(unmatched.disposition, 'ignored')
})
