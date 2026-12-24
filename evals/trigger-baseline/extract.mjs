#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'
import { buildStageAPackets, buildStageBTrajectories, dedupeTurns, parseSessionEvents } from './lib.mjs'

function listSessionFiles(sessionsRoot) {
  const files = []
  for (const workspaceDir of readdirSync(sessionsRoot)) {
    const wsPath = join(sessionsRoot, workspaceDir)
    let sessionDirs = []
    try { sessionDirs = readdirSync(wsPath) } catch { continue }
    for (const sessionDir of sessionDirs) {
      const file = join(wsPath, sessionDir, 'session.v4.jsonl.zstd')
      if (existsSync(file)) files.push(file)
    }
  }
  return files.sort()
}

export function collectBaseline(sessionsRoot, { excludeSessionIds = [] } = {}) {
  const exclude = new Set(excludeSessionIds)
  const rawTurns = []
  for (const file of listSessionFiles(sessionsRoot)) {
    let events
    try {
      events = zstdDecompressSync(readFileSync(file)).toString('utf8')
        .split('\n').filter(Boolean).map(line => JSON.parse(line))
    } catch {
      continue
    }
    const sessionId = events.find(e => e.type === 'session')?.id
    if (sessionId && exclude.has(sessionId)) continue
    rawTurns.push(...parseSessionEvents(events, file))
  }
  const turns = dedupeTurns(rawTurns)
  return turns
}

function parseArgs(argv) {
  const options = { out: '', exclude: [] }
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (flag === '--sessions-root') options.sessionsRoot = value
    else if (flag === '--out') options.out = value
    else if (flag === '--exclude-session') options.exclude.push(value)
    else if (flag === '--cwd-map') options.cwdMap = { ...(options.cwdMap || {}), ...JSON.parse(value) }
    else throw new Error(`Unknown argument: ${flag}`)
  }
  return options
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2))
  const sessionsRoot = args.sessionsRoot || join(process.env.HOME || '', '.dsh/sessions')
  if (!args.out) throw new Error('Usage: node extract.mjs --out <dir> [--sessions-root <dir>] [--exclude-session <id>]')

  const turns = collectBaseline(sessionsRoot, { excludeSessionIds: args.exclude })
  const mappedTurns = turns.map(t => ({ ...t, cwd: args.cwdMap?.[t.cwd] ?? t.cwd }))
  const stageA = buildStageAPackets(mappedTurns)
  const stageB = buildStageBTrajectories(mappedTurns, stageA)

  mkdirSync(resolve(args.out), { recursive: true })
  writeFileSync(join(resolve(args.out), 'turns.json'), JSON.stringify(turns, null, 2) + '\n')
  writeFileSync(join(resolve(args.out), 'stage-a-packets.json'), JSON.stringify(stageA, null, 2) + '\n')
  writeFileSync(join(resolve(args.out), 'stage-b-trajectories.json'), JSON.stringify(stageB, null, 2) + '\n')
  console.log(`Extracted ${turns.length} deduplicated environment-first turns into ${resolve(args.out)}`)
}
