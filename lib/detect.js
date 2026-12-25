import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'

import { MARKER_FILE, readMarker } from './manifest.js'

export { MARKER_FILE, readMarker }

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'coverage',
  'vendor', '.venv', 'venv', '__pycache__', '.idea', '.vscode', '.dsh',
])

const PROJECT_MARKERS = [
  'package.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg',
  'go.mod', 'Cargo.toml',
]
const MAX_SUBPROJECTS = 8
const MAX_PROJECT_DEPTH = 3
const MAX_CANDIDATE_DIRS = 64

function findProjectDirs(root) {
  const candidates = []
  const queue = [[root, 0]]
  while (queue.length > 0 && candidates.length < MAX_CANDIDATE_DIRS) {
    const [dir, depth] = queue.shift()
    if (depth > 0 && PROJECT_MARKERS.some(marker => existsSync(join(dir, marker)))) {
      candidates.push(dir)
      // Do not stop at marker presence alone: shell packages without runnable checks may wrap deeper projects.
    }
    if (depth >= MAX_PROJECT_DEPTH) continue
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    const dirs = entries
      .filter(entry => entry.isDirectory() && !SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.'))
      .map(entry => entry.name)
      .sort()
    for (const name of dirs) queue.push([join(dir, name), depth + 1])
  }
  return candidates
}

function toPosix(relativePath) {
  return relativePath.replaceAll('\\', '/')
}

function walk(root, predicate, maxDepth) {
  const found = []
  const queue = [[root, 0]]
  while (queue.length > 0) {
    const [dir, depth] = queue.pop()
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(entry.name)) queue.push([full, depth + 1])
      } else if (entry.isFile() && predicate(full, entry.name)) {
        found.push(full)
      }
    }
  }
  return found
}

function safeRead(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function isNodeTestFile(path, name) {
  return /(^|[/\\])(test|tests|__tests__)[/\\]/.test(path) || /\.(test|spec)\.(js|mjs|cjs)$/.test(name)
}

function detectCi(root) {
  const workflowsDir = join(root, '.github', 'workflows')
  try {
    return existsSync(workflowsDir) && readdirSync(workflowsDir).some(name => /\.ya?ml$/.test(name))
  } catch {
    return false
  }
}

function detectProject(dir, cwd) {
  const stacks = []
  const checks = []
  const suggestions = []
  const ids = new Set()
  const sub = cwd !== '.'

  const add = (baseId, command, how, {
    kind = 'custom',
    cost = 'unknown',
    scope = 'local',
    prerequisites = [],
  } = {}) => {
    const id = sub ? cwd + ':' + baseId : baseId
    if (ids.has(id)) return
    ids.add(id)
    checks.push({
      id,
      kind,
      command,
      cwd,
      required: true,
      timeoutMs: kind === 'test' || kind === 'build' ? 180_000 : 120_000,
      cost,
      scope,
      prerequisites,
      source: 'detected: ' + (sub ? cwd + '/: ' : '') + how,
    })
  }
  const pushSuggestion = text => suggestions.push(sub ? cwd + ': ' + text : text)

  // Node / TypeScript
  const pkgFile = join(dir, 'package.json')
  if (existsSync(pkgFile)) {
    stacks.push('node')
    const pkg = readJsonFile(pkgFile) ?? {}
    const deps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    }
    const scripts = typeof pkg.scripts === 'object' && pkg.scripts !== null ? pkg.scripts : {}
    const hasDep = (name) => Object.prototype.hasOwnProperty.call(deps, name)
    const hasScript = (name) => typeof scripts[name] === 'string' && scripts[name].trim() !== ''
    const hasLocalTs = existsSync(join(dir, 'node_modules', 'typescript'))
    const hasEslintConfig = [
      'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts',
      '.eslintrc', '.eslintrc.json', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yml', '.eslintrc.yaml',
    ].some(file => existsSync(join(dir, file)))
    const hasBiomeConfig = ['biome.json', 'biome.jsonc'].some(file => existsSync(join(dir, file)))

    let typecheck = false
    if (hasScript('typecheck')) {
      add('typecheck', 'npm run typecheck', 'package.json script', { kind: 'typecheck', cost: 'quick' })
      typecheck = true
    } else if (hasDep('typescript') || hasLocalTs) {
      add('typecheck', 'node ./node_modules/typescript/bin/tsc --noEmit', 'typescript dependency', {
        kind: 'typecheck',
        cost: 'quick',
        prerequisites: [{ kind: 'node-module', name: 'typescript' }],
      })
      typecheck = true
    }
    let lint = false
    if (hasScript('lint')) {
      add('lint', 'npm run lint', 'package.json script', { kind: 'lint', cost: 'quick' })
      lint = true
    } else if (hasDep('eslint') || hasEslintConfig) {
      add('lint', 'node ./node_modules/eslint/bin/eslint.js .', 'eslint config or dependency', {
        kind: 'lint',
        cost: 'quick',
        prerequisites: [{ kind: 'node-module', name: 'eslint' }],
      })
      lint = true
    } else if (hasDep('@biomejs/biome') || hasBiomeConfig) {
      add('lint', 'node ./node_modules/@biomejs/biome/bin/biome check .', 'biome config or dependency', {
        kind: 'lint',
        cost: 'quick',
        prerequisites: [{ kind: 'node-module', name: '@biomejs/biome' }],
      })
      lint = true
    }
    let test = false
    if (hasScript('test')) {
      add('test', 'npm test', 'package.json script', { kind: 'test', cost: 'full' })
      test = true
    } else if (hasDep('vitest')) {
      add('test', 'node ./node_modules/vitest/vitest.mjs run', 'vitest dependency', {
        kind: 'test',
        cost: 'full',
        prerequisites: [{ kind: 'node-module', name: 'vitest' }],
      })
      test = true
    } else if (hasDep('jest')) {
      add('test', 'node ./node_modules/jest/bin/jest.js', 'jest dependency', {
        kind: 'test',
        cost: 'full',
        prerequisites: [{ kind: 'node-module', name: 'jest' }],
      })
      test = true
    } else if (walk(dir, isNodeTestFile, 3).length > 0) {
      add('test', 'node --test', 'test files present', { kind: 'test', cost: 'full' })
      test = true
    }
    if (hasScript('build')) add('build', 'npm run build', 'package.json script', { kind: 'build', cost: 'full' })

    if (!typecheck) pushSuggestion('node: add typescript + tsconfig.json (or a "typecheck" script) so type errors are caught')
    if (!lint) pushSuggestion('node: add eslint or biome so style and boundary rules can be enforced')
    if (!test) pushSuggestion('node: add a test (node:test or vitest) so behavior can be checked')
  }

  // Python
  const pyHints = [
    'pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg',
    'pytest.ini', 'ruff.toml', '.ruff.toml', 'mypy.ini', 'tox.ini',
  ].some(file => existsSync(join(dir, file)))
  const pyFiles = walk(dir, (_path, name) => name.endsWith('.py'), 2)
  if (pyHints || pyFiles.length > 0) {
    stacks.push('python')
    const toml = safeRead(join(dir, 'pyproject.toml'))
    const declaredText = toml + '\n' + safeRead(join(dir, 'requirements.txt')) + '\n' + safeRead(join(dir, 'setup.cfg'))
    const hasRuff = ['ruff.toml', '.ruff.toml'].some(file => existsSync(join(dir, file)))
      || /\[tool\.ruff/.test(toml) || /\bruff\b/i.test(declaredText)
    const hasMypy = existsSync(join(dir, 'mypy.ini')) || /\[tool\.mypy/.test(toml) || /\bmypy\b/i.test(declaredText)
    const hasPytestConfig = ['pytest.ini', 'conftest.py'].some(file => existsSync(join(dir, file)))
      || /\[tool\.pytest/.test(toml) || /\bpytest\b/i.test(declaredText)
    const pyTests = walk(dir, (_path, name) => /^(test_.*|.*_test)\.py$/.test(name), 3)

    if (hasRuff) {
      add('python-lint', 'python3 -m ruff check .', 'ruff config', { kind: 'lint', cost: 'quick' })
    }
    if (hasMypy) {
      add('python-typecheck', 'python3 -m mypy .', 'mypy config', { kind: 'typecheck', cost: 'quick' })
    }
    if (hasPytestConfig) {
      add('python-test', 'python3 -m pytest -q', 'pytest config', { kind: 'test', cost: 'full' })
    } else if (pyTests.length > 0) {
      add('python-test', 'python3 -m unittest discover', 'test_*.py files', { kind: 'test', cost: 'full' })
    }
    if (!hasRuff) pushSuggestion('python: add ruff (ruff.toml or [tool.ruff]) so lint runs without extra setup')
    if (!hasMypy) pushSuggestion('python: add mypy ([tool.mypy] or mypy.ini) to make type errors enforceable')
    if (!hasPytestConfig && pyTests.length === 0) pushSuggestion('python: add a test under tests/ so behavior can be checked')
  }

  // Go
  if (existsSync(join(dir, 'go.mod'))) {
    stacks.push('go')
    add('go-test', 'go test ./...', 'go.mod', { kind: 'test', cost: 'full' })
    add('go-lint', 'go vet ./...', 'go.mod', { kind: 'lint', cost: 'quick' })
  }

  // Rust
  if (existsSync(join(dir, 'Cargo.toml'))) {
    stacks.push('rust')
    add('rust-test', 'cargo test', 'Cargo.toml', { kind: 'test', cost: 'full' })
  }

  return { stacks, checks, suggestions }
}

/**
 * Inspect one workspace. Read-only; never writes. When the workspace root itself
 * yields no runnable checks (e.g. a repository outer folder or a bare workspace
 * root), shallowly drills into subdirectories and scopes their checks with cwd.
 * @param root - absolute workspace directory.
 * @returns detected stacks, discovered checks, gaps, and the manifest state.
 */
export function detect(root) {
  const rootProject = detectProject(root, '.')
  const ci = detectCi(root)
  const markerPresent = existsSync(join(root, MARKER_FILE))

  if (rootProject.checks.length > 0) {
    return {
      stacks: rootProject.stacks,
      checks: rootProject.checks,
      suggestions: rootProject.suggestions,
      ci,
      markerPresent,
    }
  }

  const subDirs = findProjectDirs(root)
  const stacks = [...rootProject.stacks]
  const checks = [...rootProject.checks]
  const suggestions = [...rootProject.suggestions]
  const subprojects = []
  const ids = new Set(checks.map(check => check.id))

  for (const dir of subDirs) {
    if (subprojects.length >= MAX_SUBPROJECTS) break
    const cwd = toPosix(relative(root, dir))
    if (subprojects.some(included => cwd === included || cwd.startsWith(included + '/'))) continue
    const sub = detectProject(dir, cwd)
    if (sub.checks.length === 0) continue
    subprojects.push(cwd)
    for (const check of sub.checks) {
      if (ids.has(check.id)) continue
      ids.add(check.id)
      checks.push(check)
    }
    for (const stack of sub.stacks) {
      if (!stacks.includes(stack)) stacks.push(stack)
    }
    suggestions.push(...sub.suggestions)
  }

  return {
    stacks,
    checks,
    suggestions,
    ci,
    markerPresent,
    ...(subprojects.length > 0 ? { subprojects } : {}),
  }
}
