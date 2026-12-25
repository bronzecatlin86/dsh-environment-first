import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { detect } from '../lib/detect.js'
import { checkFingerprint } from '../lib/manifest.js'
import { checkPrerequisites, runChecks } from '../lib/run.js'
import { createAgent, createHostDouble, createWorkspace } from './host-double.js'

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

test('workspace without root checks discovers shallow subprojects with scoped cwd and unique ids', () => {
  const workspace = createWorkspace({
    'plugins/alpha/package.json': { name: 'alpha', scripts: { test: 'node --test' } },
    'plugins/beta/package.json': { name: 'beta', scripts: { test: 'node --test', build: 'node build.js' } },
    'packages/py/pyproject.toml': '[tool.ruff]\n',
    'node_modules/hidden-pkg/package.json': { name: 'hidden', scripts: { test: 'false' } },
    '.dsh/hidden-dsh/package.json': { name: 'hidden-dsh', scripts: { test: 'false' } },
    'a/b/c/d/too-deep/package.json': { name: 'too-deep', scripts: { test: 'false' } },
  })
  try {
    const report = detect(workspace.root)
    assert.deepEqual(report.stacks.sort(), ['node', 'python'])
    assert.deepEqual(report.subprojects, ['packages/py', 'plugins/alpha', 'plugins/beta'])
    const byId = Object.fromEntries(report.checks.map(check => [check.id, check]))
    assert.equal(byId['plugins/alpha:test'].command, 'npm test')
    assert.equal(byId['plugins/alpha:test'].cwd, 'plugins/alpha')
    assert.equal(byId['plugins/beta:test'].cwd, 'plugins/beta')
    assert.equal(byId['plugins/beta:build'].command, 'npm run build')
    assert.equal(byId['packages/py:python-lint'].command, 'python3 -m ruff check .')
    assert.equal(report.checks.some(check => check.id.includes('hidden')), false)
    assert.equal(report.checks.some(check => check.id.includes('too-deep')), false)
  } finally {
    workspace.remove()
  }
})

test('root project checks stay unchanged and are not duplicated by nested packages', () => {
  const workspace = createWorkspace({
    'package.json': { name: 'root-pkg', scripts: { test: 'node --test' } },
    'packages/child/package.json': { name: 'child', scripts: { test: 'node --test' } },
  })
  try {
    const report = detect(workspace.root)
    assert.deepEqual(report.checks.map(check => [check.id, check.cwd]), [['test', '.']])
    assert.equal(report.subprojects, undefined)
  } finally {
    workspace.remove()
  }
})

test('bare root package.json without checks still discovers subproject checks', () => {
  const workspace = createWorkspace({
    'package.json': { name: 'outer', private: true },
    'environment-first-preset/package.json': { name: 'inner', scripts: { test: 'node --test' } },
  })
  try {
    const report = detect(workspace.root)
    assert.deepEqual(report.stacks, ['node'])
    assert.equal(report.checks.length, 1)
    assert.equal(report.checks[0].id, 'environment-first-preset:test')
    assert.equal(report.checks[0].cwd, 'environment-first-preset')
  } finally {
    workspace.remove()
  }
})

test('subproject prerequisites resolve local and hoisted node_modules; fingerprints track subproject files', async () => {
  const workspace = createWorkspace({
    'packages/app/package.json': { name: 'app', devDependencies: { typescript: '^5.0.0' }, scripts: { test: 'node check.js' } },
    'packages/app/node_modules/typescript/package.json': { name: 'typescript' },
    'packages/app/check.js': 'process.exit(0)\n',
  })
  try {
    const report = detect(workspace.root)
    const check = report.checks[0]
    assert.equal(checkPrerequisites(workspace.root, check).ok, true)

    const missingTs = { ...check, prerequisites: [{ kind: 'node-module', name: 'eslint' }] }
    assert.deepEqual(checkPrerequisites(workspace.root, missingTs).missing, ['node-module:eslint'])
    mkdirSync(join(workspace.root, 'node_modules/eslint'), { recursive: true })
    assert.equal(checkPrerequisites(workspace.root, missingTs).ok, true)

    const beforeHash = checkFingerprint(workspace.root, check)
    writeFileSync(join(workspace.root, 'packages/app/package.json'), JSON.stringify({ name: 'app', devDependencies: { typescript: '^5.0.2' }, scripts: { test: 'node check.js' } }))
    assert.notEqual(checkFingerprint(workspace.root, check), beforeHash)

    // End-to-end: verify_environment runs a discovered subproject check in its own directory.
    const { ctx, calls } = createHostDouble({
      approval: 'allowed-once',
      shellResult: spec => ({
        exitCode: spec.workdir === join(workspace.root, 'packages/app') ? 0 : 1,
        stdout: { text: 'ran in subdir' },
        stderr: { text: '' },
      }),
    })
    const outcome = await runChecks(ctx, workspace.root, [check], { agent: createAgent() })
    assert.equal(outcome.status, 'PASS')
    assert.equal(calls.approval.length, 1)
    assert.equal(calls.shell.length, 1)
    assert.equal(calls.shell[0].workdir, join(workspace.root, 'packages/app'))
  } finally {
    workspace.remove()
  }
})

test('hollow intermediate package.json does not stop discovery of deeper runnable subprojects', () => {
  const workspace = createWorkspace({
    'packages/package.json': { name: 'empty-workspace-shell' },
    'packages/inner/package.json': { name: 'inner', scripts: { test: 'node --test' } },
  })
  try {
    const report = detect(workspace.root)
    assert.deepEqual(report.subprojects, ['packages/inner'])
    assert.equal(report.checks[0].id, 'packages/inner:test')
    assert.equal(report.checks[0].cwd, 'packages/inner')
  } finally {
    workspace.remove()
  }
})

test('subproject file prerequisites resolve against check cwd and are not masked by same-named root files', () => {
  const workspace = createWorkspace({
    'packages/app/package.json': { name: 'app', scripts: { test: 'node --test' } },
    'tsconfig.json': '{}\n',
  })
  try {
    const check = detect(workspace.root).checks[0]
    const missing = checkPrerequisites(workspace.root, { ...check, prerequisites: [{ kind: 'file', path: 'tsconfig.json' }] })
    assert.deepEqual(missing.missing, ['file:tsconfig.json'])
    writeFileSync(join(workspace.root, 'packages/app/tsconfig.json'), '{}\n')
    assert.equal(checkPrerequisites(workspace.root, { ...check, prerequisites: [{ kind: 'file', path: 'tsconfig.json' }] }).ok, true)
  } finally {
    workspace.remove()
  }
})

test('scaffold CI installs dependencies for every discovered node subproject when root has none', async () => {
  const { planScaffold } = await import('../lib/scaffold.js')
  const workspace = createWorkspace({
    'plugins/a/package.json': { name: 'a', scripts: { test: 'node --test' } },
    'plugins/b/package.json': { name: 'b', scripts: { test: 'node --test' } },
  })
  try {
    const plan = planScaffold(workspace.root, { scope: 'local', includeCi: true })
    const ciFile = (plan.create ?? []).find(f => f.kind === 'ci')
    assert.ok(ciFile, 'CI workflow should be generated')
    const body = ciFile.content
    assert.ok(body.includes("working-directory: 'plugins/a'"), body)
    assert.ok(body.includes("working-directory: 'plugins/b'"), body)
  } finally {
    workspace.remove()
  }
})
