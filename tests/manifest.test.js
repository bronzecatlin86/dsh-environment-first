import test from 'node:test'
import assert from 'node:assert/strict'

import { normalizeCheck, readManifest } from '../lib/manifest.js'
import { createWorkspace } from './host-double.js'

test('v1 manifests are readable but their guard is downgraded to advisory', () => {
  const workspace = createWorkspace({
    'package.json': { name: 'v1-fixture', private: true },
    '.dsh/verify.json': {
      schema: 1,
      stacks: ['node'],
      checks: [{ id: 'baseline', command: 'node .dsh/verify.mjs', required: true }],
      guard: { enabled: true, checks: ['baseline'], maxContinuations: 2 },
    },
  })
  try {
    const read = readManifest(workspace.root)
    assert.equal(read.present, true)
    assert.equal(read.executable, true)
    assert.equal(read.legacy, true)
    assert.equal(read.manifest.guard.mode, 'advisory')
    assert.equal(read.manifest.guard.enabled, true)
    assert.equal(read.manifest.checks[0].kind, 'custom')
  } finally {
    workspace.remove()
  }
})

test('unknown schemas are never executable', () => {
  const workspace = createWorkspace({
    '.dsh/verify.json': { schema: 99, checks: [{ id: 'test', command: 'npm test' }] },
  })
  try {
    const read = readManifest(workspace.root)
    assert.equal(read.present, true)
    assert.equal(read.executable, false)
    assert.equal(read.supported, false)
    assert.match(read.error, /unsupported verification schema/)
  } finally {
    workspace.remove()
  }
})

test('duplicate check ids make a manifest unusable for execution', () => {
  const workspace = createWorkspace({
    '.dsh/verify.json': {
      schema: 2,
      checks: [
        { id: 'baseline', command: 'node one.js' },
        { id: 'baseline', command: 'node two.js' },
      ],
    },
  })
  try {
    const read = readManifest(workspace.root)
    assert.equal(read.executable, false)
    assert.match(read.error, /duplicate check id: baseline/)
    assert.equal(read.manifest.checks.length, 1)
  } finally {
    workspace.remove()
  }
})

test('normalizeCheck refuses paths that escape the workspace', () => {
  assert.equal(normalizeCheck({ id: 'bad', command: 'echo bad', cwd: '../outside' }), undefined)
  assert.equal(normalizeCheck({ id: 'absolute', command: 'echo bad', cwd: '/tmp' }), undefined)
  assert.equal(normalizeCheck({
    id: 'bad-prerequisite',
    command: 'echo bad',
    prerequisites: [{ kind: 'file', path: '../outside' }],
  }), undefined)
  assert.equal(normalizeCheck({
    id: 'unknown-prerequisite',
    command: 'echo bad',
    prerequisites: [{ kind: 'network', name: 'anything' }],
  }), undefined)
})

test('schema 2 checks receive safe defaults and bounded timeouts', () => {
  const workspace = createWorkspace({
    '.dsh/verify.json': {
      schema: 2,
      checks: [
        {
          id: 'unit',
          command: 'node --test',
          kind: 'test',
          timeoutMs: 999_999_999,
          prerequisites: [{ kind: 'node-module', name: 'typescript' }],
        },
      ],
      guard: { enabled: true, mode: 'advisory', checks: ['unit'], budgetMs: 5000 },
    },
  })
  try {
    const read = readManifest(workspace.root)
    assert.equal(read.executable, true)
    const check = read.manifest.checks[0]
    assert.equal(check.cost, 'full')
    assert.equal(check.timeoutMs, 600_000)
    assert.deepEqual(check.prerequisites, [{ kind: 'node-module', name: 'typescript' }])
    assert.equal(read.manifest.guard.mode, 'advisory')
  } finally {
    workspace.remove()
  }
})
