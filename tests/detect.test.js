import test from 'node:test'
import assert from 'node:assert/strict'

import { detect } from '../lib/detect.js'
import { createWorkspace } from './host-double.js'

test('declared Node tools produce executable local paths without npx downloads', () => {
  const workspace = createWorkspace({
    'package.json': {
      name: 'declared-tools',
      private: true,
      devDependencies: {
        typescript: '^5.0.0',
        eslint: '^9.0.0',
        vitest: '^2.0.0',
      },
    },
  })
  try {
    const report = detect(workspace.root)
    const byId = Object.fromEntries(report.checks.map(check => [check.id, check]))
    assert.equal(byId.typecheck.command, 'node ./node_modules/typescript/bin/tsc --noEmit')
    assert.equal(byId.lint.command, 'node ./node_modules/eslint/bin/eslint.js .')
    assert.equal(byId.test.command, 'node ./node_modules/vitest/vitest.mjs run')
    assert.ok(report.checks.every(check => !/\bnpx\b/.test(check.command)))
    assert.deepEqual(byId.typecheck.prerequisites, [{ kind: 'node-module', name: 'typescript' }])
    assert.deepEqual(byId.lint.prerequisites, [{ kind: 'node-module', name: 'eslint' }])
    assert.deepEqual(byId.test.prerequisites, [{ kind: 'node-module', name: 'vitest' }])
  } finally {
    workspace.remove()
  }
})

test('the absence of CI is not turned into an unconditional per-project gap', () => {
  const workspace = createWorkspace({
    'package.json': { name: 'ci-free', private: true },
  })
  try {
    const report = detect(workspace.root)
    assert.equal(report.ci, false)
    assert.equal(report.suggestions.some(suggestion => /^ci:/.test(suggestion)), false)
  } finally {
    workspace.remove()
  }
})
