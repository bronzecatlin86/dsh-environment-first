import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'

import { readManifest } from '../lib/manifest.js'
import { applyScaffold, planScaffold } from '../lib/scaffold.js'
import { copyFixture, createWorkspace } from './host-double.js'

const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0

test('the default scaffold call returns a plan and writes nothing', () => {
  const workspace = copyFixture('empty-node')
  try {
    const plan = planScaffold(workspace.root)
    assert.equal(plan.dryRun, true)
    assert.equal(plan.ok, true)
    assert.equal(plan.guard.enabled, false)
    assert.ok(plan.create.some(operation => operation.path === '.dsh/verify.mjs'))
    assert.ok(plan.create.some(operation => operation.path === '.dsh/verify.json'))
    assert.ok(plan.requiresApproval.some(operation => operation.path === '.dsh/verify.json'))
    assert.equal(existsSync(join(workspace.root, '.dsh/verify.json')), false)
    assert.equal(existsSync(join(workspace.root, '.dsh/verify.mjs')), false)
    assert.equal(existsSync(join(workspace.root, '.github/workflows/dsh-verify.yml')), false)
  } finally {
    workspace.remove()
  }
})

test('applying a plan creates schema 2 files and a second apply has zero differences', () => {
  const workspace = copyFixture('empty-node')
  try {
    const plan = planScaffold(workspace.root)
    const applied = applyScaffold(workspace.root, plan)
    assert.equal(applied.ok, true)
    assert.deepEqual(applied.created.sort(), ['.dsh/verify.json', '.dsh/verify.mjs'])
    const read = readManifest(workspace.root)
    assert.equal(read.executable, true)
    assert.equal(read.legacy, false)
    assert.equal(read.manifest.schema, 2)
    assert.equal(read.manifest.guard.mode, 'off')
    assert.equal(read.manifest.checks[0].id, 'node-syntax')

    const secondPlan = planScaffold(workspace.root)
    assert.equal(secondPlan.create.length, 0)
    assert.ok(secondPlan.skip.some(operation => operation.path === '.dsh/verify.json'))
    const secondApply = applyScaffold(workspace.root, secondPlan)
    assert.equal(secondApply.ok, true)
    assert.deepEqual(secondApply.created, [])
  } finally {
    workspace.remove()
  }
})

test('a preview becomes invalid when a managed file changes after it', () => {
  const workspace = createWorkspace({
    '.dsh/verify.json': {
      schema: 2,
      checks: [{ id: 'unit', command: 'node --test', kind: 'test' }],
      guard: { enabled: false, mode: 'off', checks: [] },
    },
  })
  try {
    const plan = planScaffold(workspace.root, { includeCi: true })
    assert.ok(plan.create.some(operation => operation.path === '.github/workflows/dsh-verify.yml'))
    const manifest = join(workspace.root, '.dsh/verify.json')
    writeFileSync(manifest, JSON.stringify({
      schema: 2,
      checks: [{ id: 'unit', command: 'node --test', kind: 'test', timeoutMs: 1000 }],
      guard: { enabled: false, mode: 'off', checks: [] },
    }, null, 2))
    assert.notEqual(planScaffold(workspace.root, { includeCi: true }).planId, plan.planId)
    const result = applyScaffold(workspace.root, plan)
    assert.equal(result.ok, false)
    assert.match(result.reason, /workspace changed since this preview/)
    assert.equal(existsSync(join(workspace.root, '.github/workflows/dsh-verify.yml')), false)
  } finally {
    workspace.remove()
  }
})

test('a file that appears after preview is never overwritten', () => {
  const workspace = createWorkspace({
    '.dsh/verify.json': {
      schema: 2,
      checks: [{ id: 'unit', command: 'node --test', kind: 'test' }],
    },
  })
  try {
    const plan = planScaffold(workspace.root, { includeCi: true })
    const ci = join(workspace.root, '.github/workflows/dsh-verify.yml')
    const custom = 'name: custom\n'
    mkdirSync(join(workspace.root, '.github/workflows'), { recursive: true })
    writeFileSync(ci, custom)
    const result = applyScaffold(workspace.root, plan)
    assert.equal(result.ok, false)
    assert.equal(readFileSync(ci, 'utf8'), custom)
  } finally {
    workspace.remove()
  }
})

test('existing tool configuration is retained when project tooling is requested', () => {
  const workspace = createWorkspace({
    'package.json': {
      name: 'tooling-fixture',
      private: true,
      devDependencies: { typescript: '^5.0.0', eslint: '^9.0.0' },
      scripts: { typecheck: 'tsc --noEmit' },
    },
    'tsconfig.json': '{"custom":true}\n',
  })
  try {
    const plan = planScaffold(workspace.root, { scope: 'project', tooling: 'declared' })
    const tsconfig = plan.operations.find(operation => operation.path === 'tsconfig.json')
    assert.equal(tsconfig.action, 'skip')
    assert.ok(plan.create.some(operation => operation.path === 'eslint.config.mjs'))
    applyScaffold(workspace.root, plan)
    assert.equal(readFileSync(join(workspace.root, 'tsconfig.json'), 'utf8'), '{"custom":true}\n')
  } finally {
    workspace.remove()
  }
})

test('mixed Node/Python projects get unique fallback check ids', () => {
  const workspace = copyFixture('mixed')
  try {
    const plan = planScaffold(workspace.root)
    const ids = plan.checks.map(check => check.id)
    assert.deepEqual(ids.sort(), ['node-syntax', 'python-syntax'])
    assert.equal(new Set(ids).size, ids.length)
    assert.ok(plan.create.some(operation => operation.path === '.dsh/verify.py'))
  } finally {
    workspace.remove()
  }
})

test('an existing fallback script is recognized but not blindly trusted', () => {
  const workspace = createWorkspace({
    'package.json': {
      name: 'environment-first-existing-fallback-fixture',
      private: true,
      type: 'module',
    },
    '.dsh/verify.mjs': '// A pre-existing fallback script. The scaffold must notice it without trusting it.\nconsole.log("existing fallback")\n',
  })
  try {
    const before = readFileSync(join(workspace.root, '.dsh/verify.mjs'), 'utf8')
    const plan = planScaffold(workspace.root)
    assert.ok(plan.create.some(operation => operation.path === '.dsh/verify.json'))
    assert.equal(plan.create.some(operation => operation.path === '.dsh/verify.mjs'), false)
    assert.ok(plan.skip.some(operation => operation.path === '.dsh/verify.mjs'))
    assert.equal(plan.checks[0].id, 'node-syntax')
    assert.match(plan.checks[0].source, /existing-script: review before trusting/)
    assert.ok(plan.requiresReview.some(item => /review .dsh\/verify\.mjs/.test(item)))
    const applied = applyScaffold(workspace.root, plan)
    assert.equal(applied.ok, true)
    assert.equal(readFileSync(join(workspace.root, '.dsh/verify.mjs'), 'utf8'), before)
    assert.equal(readManifest(workspace.root).executable, true)
    assert.equal(readManifest(workspace.root).manifest.guard.enabled, false)
  } finally {
    workspace.remove()
  }
})

test('an empty fast-check list stays empty instead of becoming every check', () => {
  const workspace = createWorkspace({
    'package.json': {
      name: 'slow-only-fixture',
      private: true,
      scripts: { build: 'node -e "process.exit(0)"' },
    },
  })
  try {
    const plan = planScaffold(workspace.root, { enableGuard: true })
    assert.equal(plan.guard.mode, 'advisory')
    assert.equal(plan.guard.enabled, true)
    assert.deepEqual(plan.guard.checks, [])
    assert.equal(plan.checks[0].id, 'build')
    assert.ok(plan.notes.some(note => /no quick checks/.test(note)))
  } finally {
    workspace.remove()
  }
})

test('CI is omitted by default and only planned on explicit request', () => {
  const workspace = copyFixture('empty-node')
  try {
    const defaultPlan = planScaffold(workspace.root)
    assert.equal(defaultPlan.create.some(operation => operation.path.includes('.github/')), false)
    assert.equal(defaultPlan.requiresApproval.some(operation => operation.kind === 'ci'), false)
    const ciPlan = planScaffold(workspace.root, { includeCi: true })
    const ci = ciPlan.create.find(operation => operation.path === '.github/workflows/dsh-verify.yml')
    assert.ok(ci)
    assert.equal(ci.requiresApproval, true)
  } finally {
    workspace.remove()
  }
})

test('invalid option combinations conflict instead of quietly writing', () => {
  const workspace = copyFixture('empty-node')
  try {
    const plan = planScaffold(workspace.root, { scope: 'local', tooling: 'declared' })
    assert.equal(plan.ok, false)
    assert.match(plan.reason, /requires scope:"project"/)
    assert.equal(applyScaffold(workspace.root, plan).ok, false)
    assert.equal(existsSync(join(workspace.root, '.dsh/verify.json')), false)
  } finally {
    workspace.remove()
  }
})

test('the generated Node fallback emits test coverage instead of reporting success blindly', () => {
  const workspace = copyFixture('empty-node')
  try {
    const plan = planScaffold(workspace.root)
    applyScaffold(workspace.root, plan)
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('NODE_TEST')))
    const first = spawnSync(process.execPath, ['.dsh/verify.mjs'], {
      cwd: workspace.root,
      encoding: 'utf8',
      env,
    })
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /ENV_FIRST_RESULT=.*"tests":0/)

    writeFileSync(join(workspace.root, 'sample.test.mjs'), [
      "import test from 'node:test'",
      "import assert from 'node:assert/strict'",
      "test('sample', () => assert.equal(1 + 1, 2))",
      '',
    ].join('\n'))
    const second = spawnSync(process.execPath, ['.dsh/verify.mjs'], {
      cwd: workspace.root,
      encoding: 'utf8',
      env,
    })
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /ENV_FIRST_RESULT=.*"tests":1/)
  } finally {
    workspace.remove()
  }
})

test('the generated Python fallback reports syntax and unittest coverage', { skip: !HAS_PYTHON }, () => {
  const workspace = copyFixture('mixed')
  try {
    const plan = planScaffold(workspace.root)
    applyScaffold(workspace.root, plan)
    const first = spawnSync('python3', ['.dsh/verify.py'], {
      cwd: workspace.root,
      encoding: 'utf8',
    })
    assert.equal(first.status, 0, first.stderr)
    assert.match(first.stdout, /ENV_FIRST_RESULT=.*"tests": 0|ENV_FIRST_RESULT=.*"tests":0/)

    writeFileSync(join(workspace.root, 'test_sample.py'), [
      'import unittest',
      'from main import answer',
      '',
      'class SampleTest(unittest.TestCase):',
      '    def test_answer(self):',
      '        self.assertEqual(answer(), 42)',
      '',
    ].join('\n'))
    const second = spawnSync('python3', ['.dsh/verify.py'], {
      cwd: workspace.root,
      encoding: 'utf8',
    })
    assert.equal(second.status, 0, second.stderr)
    assert.match(second.stdout, /"tests": 1|"tests":1/)
  } finally {
    workspace.remove()
  }
})
