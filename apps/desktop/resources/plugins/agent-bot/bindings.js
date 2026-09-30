// bindings.js — which agent answers which channel bot (data/bindings.json).
//
// Contract (frozen, v2): ONE agent owns at most ONE channel, and one
// (channel, botId) belongs to exactly ONE agent. There are no routing rules, no
// priorities and no catch-all: binding an agent again REPLACES its previous
// channel, and binding a bot again MOVES the bot to the new agent.
//
//   [{ agentId: 'a1', channel: 'telegram', botId: 'a1' }]
//
// The list is small (one row per agent), so it is stored as one atomic JSON file
// and read fresh by the routing path — the pi-extension runs in another process
// and must never trust a module cache.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SAFE_ID = /^[a-z0-9]+(-[a-z0-9]+)*$/

function str(v) {
  return typeof v === 'string' ? v : ''
}

function bindingsFile(dataDir) {
  return join(String(dataDir), 'bindings.json')
}

function isValidBinding(b) {
  return (
    b &&
    typeof b === 'object' &&
    SAFE_ID.test(str(b.agentId)) &&
    SAFE_ID.test(str(b.channel)) &&
    str(b.botId) !== ''
  )
}

/**
 * Collapses a hand-edited/corrupt list onto the v2 invariant. First row wins
 * for both unique keys: the first row of an agent keeps its channel, and the
 * first row of a bot keeps its agent.
 */
function collapse(list) {
  const out = []
  const seenBot = new Set()
  const seenAgent = new Set()
  for (const entry of Array.isArray(list) ? list : []) {
    const b = { agentId: str(entry?.agentId), channel: str(entry?.channel), botId: str(entry?.botId) }
    if (!isValidBinding(b)) continue
    const botKey = `${b.channel}::${b.botId}`
    if (seenBot.has(botKey)) continue // one bot, one agent
    if (seenAgent.has(b.agentId)) continue // one agent, one channel
    seenBot.add(botKey)
    seenAgent.add(b.agentId)
    out.push(b)
  }
  return out
}

export function readBindings(dataDir) {
  const file = bindingsFile(dataDir)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  return collapse(raw?.bindings)
}

export function writeBindings(dataDir, bindings) {
  const file = bindingsFile(dataDir)
  mkdirSync(dirname(file), { recursive: true })
  const out = collapse(bindings)
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, bindings: out }, null, 2), 'utf8')
  renameSync(tmp, file)
  return out
}

export function listBindings(dataDir) {
  return readBindings(dataDir)
}

/** The agent that owns one channel bot, or null (fail-closed routing). */
export function bindingForBot(dataDir, channel, botId) {
  const c = str(channel)
  const id = str(botId)
  if (!c || !id) return null
  return readBindings(dataDir).find((b) => b.channel === c && b.botId === id) || null
}

/** The single channel of one agent, or null. */
export function bindingForAgent(dataDir, agentId) {
  const id = str(agentId)
  if (!id) return null
  return readBindings(dataDir).find((b) => b.agentId === id) || null
}

/** The agent's channel rows as a list (0 or 1 row under the v2 invariant). */
export function bindingsForAgent(dataDir, agentId) {
  const bind = bindingForAgent(dataDir, agentId)
  return bind ? [bind] : []
}

/**
 * Binds one bot to an agent. Any previous row of that agent is dropped (one
 * channel per agent) and any other agent's claim on that bot is moved here.
 * Returns the resulting binding list.
 */
export function bind(dataDir, { agentId, channel, botId }) {
  const b = { agentId: str(agentId), channel: str(channel), botId: str(botId) }
  if (!isValidBinding(b)) throw new Error('绑定参数不合法（需要 agentId / channel / botId）')
  const rest = readBindings(dataDir).filter(
    (x) => x.agentId !== b.agentId && !(x.channel === b.channel && x.botId === b.botId),
  )
  return writeBindings(dataDir, [...rest, b])
}

/** Removes one binding; a no-op when the bot was not bound. */
export function unbind(dataDir, { agentId, channel, botId }) {
  const c = str(channel)
  const id = str(botId)
  const wanted = str(agentId)
  return writeBindings(
    dataDir,
    readBindings(dataDir).filter((b) => !(b.channel === c && b.botId === id && (!wanted || b.agentId === wanted))),
  )
}

/** Removes every binding of one agent (agent deletion / channel switch). */
export function unbindAgent(dataDir, agentId) {
  const id = str(agentId)
  return writeBindings(dataDir, readBindings(dataDir).filter((b) => b.agentId !== id))
}
