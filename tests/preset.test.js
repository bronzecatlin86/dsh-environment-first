import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { presetForRole, READ_ONLY_ALLOW, ROLE_PERSONAS } from '../lib/roles.js'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const text = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
const lines = text.split('\n')

function personaBlocks() {
  const blocks = []
  let collecting = false
  let current = []
  for (const line of lines) {
    if (line.startsWith('                You are an environment-first engineering coach')) {
      collecting = true
      current = [line.slice(16)]
      continue
    }
    if (!collecting) continue
    if (line.startsWith('                ')) current.push(line.slice(16))
    else if (line.trim() === '') current.push('')
    else {
      blocks.push(current.join('\n').trim())
      collecting = false
    }
  }
  if (collecting) blocks.push(current.join('\n').trim())
  return blocks
}

function presetBlock(id) {
  const start = lines.findIndex(line => line.trim() === '- id: ' + id)
  assert.notEqual(start, -1, 'preset not found: ' + id)
  let end = lines.length
  for (let index = start + 1; index < lines.length; index++) {
    if (lines[index].trim() === '- insert:' || lines[index].trim().startsWith('- id: preset-')) {
      end = index
      break
    }
  }
  return lines.slice(start, end).join('\n')
}

function allowNames(block) {
  const names = []
  let inAllow = false
  for (const line of block.split('\n')) {
    if (/^\s+allow:\s*$/.test(line)) {
      inAllow = true
      continue
    }
    if (!inAllow) continue
    const match = line.match(/^\s+-\s+([a-z_]+)\s*$/)
    if (match !== null) names.push(match[1])
    else if (line.trim() !== '') break
  }
  return names
}

test('Environment First, Lite, and Team share one persona and one set of skills', () => {
  const personas = personaBlocks()
  assert.equal(personas.length, 3)
  assert.equal(new Set(personas).size, 1)
  assert.match(personas[0], /environment_audit/)
  for (const id of ['preset-environment-first', 'preset-environment-first-lite', 'preset-environment-first-team']) {
    const block = presetBlock(id)
    assert.match(block, /id: skill-filesystem/)
    assert.match(block, /id: scaffold/)
    assert.match(block, /id: verify_environment|name: '@local\/dsh-environment-first'/)
  }
})

test('Environment First Lite removes todo and every delegation row', () => {
  const lite = presetBlock('preset-environment-first-lite')
  for (const id of ['tool-todo', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control']) {
    assert.doesNotMatch(lite, new RegExp('- id: ' + id + '\\b'))
  }
  for (const preset of ['preset-environment-first', 'preset-environment-first-team']) {
    const block = presetBlock(preset)
    for (const id of ['tool-todo', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control']) {
      assert.match(block, new RegExp('- id: ' + id + '\\b'))
    }
  }
})

test('Environment First Team adds the Team runtime to the full toolset without a tool whitelist', () => {
  const team = presetBlock('preset-environment-first-team')
  assert.match(team, /        id: environment-first-team\n/)
  assert.match(team, /        name: Environment First Team\n/)
  assert.match(team, /        order: 8\n/)
  assert.match(team, /name: '@local\/dsh-environment-first\/team'/)
  for (const id of ['tool-todo', 'tool-subagent', 'tool-subagent-fork', 'tool-subagent-control', 'scaffold', 'skill-filesystem', 'tool-fs', 'tool-web']) {
    assert.match(team, new RegExp('- id: ' + id + '\\b'))
  }
  assert.doesNotMatch(team, /dsh-tool-registry-native/)
  assert.doesNotMatch(team, /id: tool-agent-team\b/)
})

test('Environment First Lite pins its whole tool surface with a native allow whitelist', () => {
  const lite = presetBlock('preset-environment-first-lite')
  assert.match(lite, /name: '@deepseek-ai\/dsh-tool-registry-native'/)
  const expected = [
    'apply_patch',
    'ask_user_question',
    'bash',
    'edit',
    'environment_audit',
    'environment_scaffold',
    'glob',
    'grep',
    'job_kill',
    'job_list',
    'job_output',
    'pwsh',
    'read',
    'read_image',
    'skill',
    'verify_environment',
    'web_fetch',
    'web_search',
    'write',
  ]
  assert.deepEqual(allowNames(lite), expected)
  for (const name of ['todo_write', 'subagent', 'subagent_fork', 'send_message', 'team_task_create']) {
    assert.equal(expected.includes(name), false)
  }
})

test('scout/critic role presets are not registered as selectable user presets', () => {
  for (const id of ['preset-environment-first-scout', 'preset-environment-first-critic', 'id: environment-first-scout', 'id: environment-first-critic']) {
    assert.equal(text.includes(id), false, 'role preset must not be visible as a user preset: ' + id)
  }
  for (const role of ['builder', 'scout', 'critic']) {
    assert.equal(presetForRole(role), 'environment-first-team')
  }
  assert.deepEqual(READ_ONLY_ALLOW, ['read', 'glob', 'grep', 'read_image', 'environment_audit', 'send_message', 'list_agents'])
  assert.match(ROLE_PERSONAS.scout, /read-only scout/)
  assert.match(ROLE_PERSONAS.critic, /## Observed/)
  assert.match(ROLE_PERSONAS.critic, /## Hypotheses/)
})

test('published package files include every documentation path referenced by README', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  for (const required of ['README.md', 'README.en.md', 'LICENSE', 'CONTRIBUTING.md', 'docs']) {
    assert.equal(pkg.files.includes(required), true, 'package.json files must include ' + required)
  }
})
