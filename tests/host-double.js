import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
export const FIXTURES = join(HERE, 'fixtures')

export function copyFixture(name) {
  const root = mkdtempSync(join(tmpdir(), 'environment-first-'))
  cpSync(join(FIXTURES, name), root, { recursive: true })
  return {
    root,
    remove() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

export function createWorkspace(files = {}) {
  const root = mkdtempSync(join(tmpdir(), 'environment-first-'))
  for (const [relativePath, content] of Object.entries(files)) {
    const file = join(root, relativePath)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2) + '\n')
  }
  return {
    root,
    remove() {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

export function createAgent(id = 'agent-1') {
  const steered = []
  return {
    id,
    session: { id: 'session-' + id },
    steered,
    steer(message) {
      steered.push(message)
    },
  }
}

export function createHostDouble({
  approval = 'allowed-once',
  approvalAvailable = true,
  approvalPolicy,
  approvalOverride,
  shellResult,
} = {}) {
  const calls = { approval: [], shell: [] }
  let approvalCount = 0
  const approvalService = {
    config: { policy: approvalPolicy ?? 'ask' },
    overrideOf() {
      return approvalOverride
    },
    async request(request) {
      calls.approval.push(request)
      approvalCount += 1
      if (typeof approval === 'function') return approval(request, approvalCount)
      return approval
    },
  }
  const ctx = {
    get(name) {
      if (name === 'approval') return approvalAvailable ? approvalService : undefined
      if (name === 'sandboxPolicy') return undefined
      return undefined
    },
    shell: {
      resolve(spec) {
        return spec
      },
      async execute(spec) {
        calls.shell.push(spec)
        return {
          async result() {
            if (typeof shellResult === 'function') return shellResult(spec, calls)
            return shellResult ?? {
              exitCode: 0,
              stdout: { text: '' },
              stderr: { text: '' },
            }
          },
        }
      },
    },
    logger: { warn() {} },
  }
  return { ctx, calls, approvalService }
}

export function createPluginContext(options = {}) {
  const root = options.root ?? copyFixture('empty-node').root
  const host = createHostDouble(options)
  const tools = new Map()
  const handlers = new Map()
  const agents = []
  const ctx = {
    ...host.ctx,
    tools: {
      register(definition) {
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    on(name, handler) {
      handlers.set(name, handler)
      return () => handlers.delete(name)
    },
    workingDirectory: {
      ensure: async () => root,
      host: () => options.executionHost,
    },
  }
  return {
    root,
    ctx,
    tools,
    handlers,
    agents,
    calls: host.calls,
  }
}

export function fakeExec(agent, { signal } = {}) {
  return {
    agent,
    callId: 'call-1',
    signal: signal ?? new AbortController().signal,
  }
}

export function stdout(text) {
  return { exitCode: 0, stdout: { text }, stderr: { text: '' } }
}
