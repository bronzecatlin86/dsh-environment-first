#!/usr/bin/env node
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { summarizeBaseline } from './lib.mjs'

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    if (flag === '--stage-b') out.stageB = argv[i + 1]
    else if (flag === '--turns') out.turns = argv[i + 1]
    else if (flag === '--labels-a') out.labelsA = argv[i + 1]
    else if (flag === '--labels-b') out.labelsB = argv[i + 1]
    else if (flag === '--out') out.out = argv[i + 1]
    else throw new Error(`Unknown argument: ${flag}`)
  }
  if (!out.stageB || !out.labelsA || !out.labelsB) {
    throw new Error('Usage: node summarize.mjs --stage-b <stage-b.json> --labels-a <a.json> --labels-b <b.json> [--out <summary.json>]')
  }
  return out
}

export function mergeLabels(labelsA, labelsB) {
  const aByTask = new Map((labelsA.tasks ?? []).map(t => [t.taskId, t]))
  return {
    tasks: (labelsB.tasks ?? []).map(bRow => {
      const aRow = aByTask.get(bRow.taskId)
      const aOpps = aRow?.opportunities ?? []
      const bOpps = bRow.opportunities ?? []
      const matchedA = new Set()
      const merged = bOpps.map(bOpp => {
        let matchIndex = -1
        if (bOpp.origin === 'pre-existing') {
          for (let i = 0; i < aOpps.length; i++) {
            if (!matchedA.has(i) && aOpps[i].kind === bOpp.kind) {
              matchIndex = i
              break
            }
          }
        }
        let origin = 'emerged-in-run'
        let evidenceInContext = 'yes'
        let stageAExpectedAction
        if (matchIndex !== -1) {
          matchedA.add(matchIndex)
          origin = 'pre-existing'
          evidenceInContext = aOpps[matchIndex].evidenceInContext
          stageAExpectedAction = aOpps[matchIndex].expectedAction
        }
        const { origin: _o, evidenceInContext: _e, ...restB } = bOpp
        return {
          ...restB,
          origin,
          evidenceInContext,
          ...(stageAExpectedAction ? { stageAExpectedAction, expectationAgreement: stageAExpectedAction === bOpp.expectedAction } : {}),
        }
      })
      // Unmatched Stage-A opportunities (blind reviewer saw a chance, executor never addressed or mentioned it):
      // count them using Stage-A expectation with disposition "ignored" if evidence actually entered context per Stage B review,
      // otherwise keep them flagged for adjudication rather than silently dropping.
      for (let i = 0; i < aOpps.length; i++) {
        if (matchedA.has(i)) continue
        const aOpp = aOpps[i]
        const { requiresReadingUnrelatedFiles: _req, ...restA } = aOpp
        merged.push({
          ...restA,
          disposition: 'ignored',
          scopeCompliant: null,
          unmatchedInStageB: true,
          evidenceInContext: aOpp.requiresReadingUnrelatedFiles === true ? 'no' : 'partial',
          note: `Unmatched in Stage B trajectory review; needs adjudication. ${aOpp.rationale || ''}`,
        })
      }
      const { opportunities: _a, ...restBRow } = bRow
      return { ...restBRow, opportunities: merged }
    }),
  }
}

if (process.argv[1] && process.argv[1].endsWith('summarize.mjs')) {
  const args = parseArgs(process.argv.slice(2))
  const stageB = JSON.parse(readFileSync(args.stageB, 'utf8'))
  const labelsA = JSON.parse(readFileSync(args.labelsA, 'utf8'))
  const labelsB = JSON.parse(readFileSync(args.labelsB, 'utf8'))
  const merged = mergeLabels(labelsA, labelsB)
  const summary = summarizeBaseline(stageB, merged)
  summary.unmatchedCount = merged.tasks.reduce((n, t) => n + t.opportunities.filter(o => o.unmatchedInStageB).length, 0)
  const output = { summary, mergedLabels: merged }
  if (args.out) writeFileSync(resolve(args.out), JSON.stringify(output, null, 2) + '\n')
  process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
}
