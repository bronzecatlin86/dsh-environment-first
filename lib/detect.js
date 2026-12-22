import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

import { MARKER_FILE, readMarker } from './manifest.js'

export { MARKER_FILE, readMarker }

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'build', 'out', '.next', '.nuxt', 'coverage',
  'vendor', '.venv', 'venv', '__pycache__', '.idea', '.vscode', '.dsh',
])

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

/**
 * Inspect one workspace. Read-only; never writes.
 * @param root - absolute workspace directory.
 * @returns detected stacks, discovered checks, gaps, and the manifest state.
 */
export function detect(root) {
  const stacks = []
  const checks = []
  const suggestions = []
  const ids = new Set()

  const add = (id, command, how, {
    kind = 'custom',
    cost = 'unknown',
    scope = 'local',
    prerequisites = [],
  } = {}) => {
    if (ids.has(id)) return
    ids.add(id)
    checks.push({
      id,
      kind,
      command,
      cwd: '.',
      required: true,
      timeoutMs: kind === 'test' || kind === 'build' ? 180_000 : 120_000,
      cost,
      scope,
      prerequisites,
      source: 'detected: ' + how,
    })
  }

  // Node / TypeScript
  const pkgFile = join(root, 'package.json')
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
    const hasTsconfig = existsSync(join(root, 'tsconfig.json'))
    const hasLocalTs = existsSync(join(root, 'node_modules', 'typescript'))
    const hasEslintConfig = [
      'eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts',
      '.eslintrc', '.eslintrc.json', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yml', '.eslintrc.yaml',
    ].some(file => existsSync(join(root, file)))
    const hasBiomeConfig = ['biome.json', 'biome.jsonc'].some(file => existsSync(join(root, file)))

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
    } else if (walk(root, isNodeTestFile, 3).length > 0) {
      add('test', 'node --test', 'test files present', { kind: 'test', cost: 'full' })
      test = true
    }
    if (hasScript('build')) add('build', 'npm run build', 'package.json script', { kind: 'build', cost: 'full' })

    if (!typecheck) suggestions.push('node: add typescript + tsconfig.json (or a "typecheck" script) so type errors are caught')
    if (!lint) suggestions.push('node: add eslint or biome so style and boundary rules can be enforced')
    if (!test) suggestions.push('node: add a test (node:test or vitest) so behavior can be checked')
  }

  // Python
  const pyHints = [
    'pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg',
    'pytest.ini', 'ruff.toml', '.ruff.toml', 'mypy.ini', 'tox.ini',
  ].some(file => existsSync(join(root, file)))
  const pyFiles = walk(root, (_path, name) => name.endsWith('.py'), 2)
  if (pyHints || pyFiles.length > 0) {
    stacks.push('python')
    const toml = safeRead(join(root, 'pyproject.toml'))
    const declaredText = toml + '\n' + safeRead(join(root, 'requirements.txt')) + '\n' + safeRead(join(root, 'setup.cfg'))
    const hasRuff = ['ruff.toml', '.ruff.toml'].some(file => existsSync(join(root, file)))
      || /\[tool\.ruff/.test(toml) || /\bruff\b/i.test(declaredText)
    const hasMypy = existsSync(join(root, 'mypy.ini')) || /\[tool\.mypy/.test(toml) || /\bmypy\b/i.test(declaredText)
    const hasPytestConfig = ['pytest.ini', 'conftest.py'].some(file => existsSync(join(root, file)))
      || /\[tool\.pytest/.test(toml) || /\bpytest\b/i.test(declaredText)
    const pyTests = walk(root, (_path, name) => /^(test_.*|.*_test)\.py$/.test(name), 3)

    let pyLint = false
    if (hasRuff) {
      add('python-lint', 'python3 -m ruff check .', 'ruff config', { kind: 'lint', cost: 'quick' })
      pyLint = true
    }
    let pyTypecheck = false
    if (hasMypy) {
      add('python-typecheck', 'python3 -m mypy .', 'mypy config', { kind: 'typecheck', cost: 'quick' })
      pyTypecheck = true
    }
    if (hasPytestConfig) {
      add('python-test', 'python3 -m pytest -q', 'pytest config', { kind: 'test', cost: 'full' })
    } else if (pyTests.length > 0) {
      add('python-test', 'python3 -m unittest discover', 'test_*.py files', { kind: 'test', cost: 'full' })
    }
    if (!pyLint) suggestions.push('python: add ruff (ruff.toml or [tool.ruff]) so lint runs without extra setup')
    if (!pyTypecheck) suggestions.push('python: add mypy ([tool.mypy] or mypy.ini) to make type errors enforceable')
    if (!hasPytestConfig && pyTests.length === 0) suggestions.push('python: add a test under tests/ so behavior can be checked')
  }

  // Go
  if (existsSync(join(root, 'go.mod'))) {
    stacks.push('go')
    add('go-test', 'go test ./...', 'go.mod', { kind: 'test', cost: 'full' })
    add('go-lint', 'go vet ./...', 'go.mod', { kind: 'lint', cost: 'quick' })
  }

  // Rust
  if (existsSync(join(root, 'Cargo.toml'))) {
    stacks.push('rust')
    add('rust-test', 'cargo test', 'Cargo.toml', { kind: 'test', cost: 'full' })
  }

  // CI
  const workflowsDir = join(root, '.github', 'workflows')
  let ci = false
  try {
    ci = existsSync(workflowsDir) && readdirSync(workflowsDir).some(name => /\.ya?ml$/.test(name))
  } catch {
    ci = false
  }
  // CI is an explicit, independently approved choice. Its absence is reported
  // by environment_audit but is not pushed as a generic per-project gap.

  return {
    stacks,
    checks,
    suggestions,
    ci,
    markerPresent: existsSync(join(root, MARKER_FILE)),
  }
}
