// agents.js — the agent store (data/agents.json).
//
// An "agent" is the identity a chat talks to: its name, persona, its own skill
// directory and the 过程消息 level of its replies. Channels are bound to an agent
// separately (bindings.js) — v2 contract: ONE agent owns at most ONE channel
// (and therefore one bot).
//
// The file is the single source of truth (options.json only holds scalars).
// Every write is atomic (tmp + rename): the pack's extension reads the same
// file from another module instance while the backend writes it.
//
// Ids are `a<n>` and the counter only ever moves forward, so a deleted agent's
// id is never handed to a different agent (rooms/session ids embed the agent id
// via the roomKey).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { onboardLocale } from './onboarding.js'

/** Hard cap: every agent is a persona + a skill tree + its own bots. */
export const MAX_AGENTS = 20
export const PROGRESS_LEVELS = ['off', 'chat', 'verbose']
export const DEFAULT_PROGRESS = 'verbose'
export const NAME_MAX = 40
export const PERSONA_MAX = 20_000

function str(v) {
  return typeof v === 'string' ? v : ''
}

function agentNum(id) {
  const m = /^a(\d+)$/.exec(str(id))
  const n = m ? Number(m[1]) : 0
  return Number.isFinite(n) && n > 0 ? n : 0
}

function highestAgentNum(agents) {
  let max = 0
  for (const a of Array.isArray(agents) ? agents : []) max = Math.max(max, agentNum(a?.id))
  return max
}

function fail(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  throw err
}

/**
 * The default name of a freshly created agent (v7): the channel's own label for
 * the user's language plus " agent" (e.g. 微信 agent / Lark agent / Telegram
 * agent). Deterministic — no LLM naming anywhere; the user renames it in the
 * page or by answering the onboarding question.
 */
export function defaultAgentName(label) {
  const base = str(label).trim() || 'Agent'
  const name = `${base} agent`
  return name.length > NAME_MAX ? name.slice(0, NAME_MAX).trim() : name
}

/**
 * Normalizes one stored/created record; unknown keys are dropped. A legacy
 * `emoji` field (v1 stored an avatar) is ignored — the record still loads and
 * the next write drops the key for good.
 */
export function normalizeAgent(raw, fallbackId = '') {
  const r = raw && typeof raw === 'object' ? raw : {}
  return {
    id: str(r.id) || fallbackId,
    name: str(r.name).trim().slice(0, NAME_MAX),
    persona: str(r.persona).slice(0, PERSONA_MAX),
    reuseFatiaoSkills: r.reuseFatiaoSkills === true,
    replyProgress: PROGRESS_LEVELS.includes(str(r.replyProgress)) ? str(r.replyProgress) : DEFAULT_PROGRESS,
    // The UI language the agent was created in; it picks the channel label the
    // titles use (微信 vs WeChat). Legacy records have no field → 'zh'.
    locale: onboardLocale(r.locale),
    createdAt: Number(r.createdAt) || 0,
  }
}

/** Reads `{version:1,nextNum,agents:[...]}`; missing/corrupt reads as empty. */
export function readAgents(dataDir) {
  const file = join(String(dataDir), 'agents.json')
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  const list = Array.isArray(raw?.agents) ? raw.agents : []
  const seen = new Set()
  const agents = []
  for (const entry of list) {
    const agent = normalizeAgent(entry)
    if (!agent.id || seen.has(agent.id)) continue
    seen.add(agent.id)
    agents.push(agent)
  }
  const persisted = Math.trunc(Number(raw?.nextNum))
  const nextNum = Math.max(Number.isFinite(persisted) ? persisted : 0, highestAgentNum(agents) + 1)
  return { version: 1, agents, nextNum }
}

function writeAgents(dataDir, doc) {
  const file = join(String(dataDir), 'agents.json')
  mkdirSync(dirname(file), { recursive: true })
  const agents = (Array.isArray(doc?.agents) ? doc.agents : []).map((a) => normalizeAgent(a))
  const nextNum = Math.max(
    readAgents(dataDir).nextNum,
    Math.trunc(Number(doc?.nextNum)) || 0,
    highestAgentNum(agents) + 1,
  )
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, nextNum, agents }, null, 2), 'utf8')
  renameSync(tmp, file)
  return { version: 1, agents, nextNum }
}

export function listAgents(dataDir) {
  return readAgents(dataDir).agents
}

export function getAgent(dataDir, agentId) {
  const id = str(agentId)
  if (!id) return null
  return readAgents(dataDir).agents.find((a) => a.id === id) || null
}

export function nextAgentId(agents, nextNum) {
  const used = new Set((Array.isArray(agents) ? agents : []).map((a) => str(a.id)))
  let n = Math.max(Math.trunc(Number(nextNum)) || 0, highestAgentNum(agents) + 1)
  while (used.has(`a${n}`)) n++
  return `a${n}`
}

/** Creates an agent. Name is the only required field. */
export function addAgent(dataDir, input) {
  const doc = readAgents(dataDir)
  if (doc.agents.length >= MAX_AGENTS) {
    fail(`最多只能创建 ${MAX_AGENTS} 个智能体（当前 ${doc.agents.length} 个）`, 'E_AGENTS_FULL')
  }
  const agent = normalizeAgent({ ...input, id: '', createdAt: Date.now() })
  if (!agent.name) fail('请先给这个智能体起个名字', 'E_AGENT_NAME')
  agent.id = nextAgentId(doc.agents, doc.nextNum)
  writeAgents(dataDir, { agents: [...doc.agents, agent], nextNum: agentNum(agent.id) + 1 })
  return agent
}

/** Updates one agent in place; `id` is immutable. */
export function updateAgent(dataDir, agentId, patch) {
  const doc = readAgents(dataDir)
  const idx = doc.agents.findIndex((a) => a.id === str(agentId))
  if (idx < 0) fail(`智能体不存在：${agentId}`, 'E_AGENT_NOT_FOUND')
  const prev = doc.agents[idx]
  const incoming = patch && typeof patch === 'object' ? patch : {}
  const merged = normalizeAgent({ ...prev, ...incoming, id: prev.id, createdAt: prev.createdAt }, prev.id)
  if (!merged.name) fail('名字不能为空', 'E_AGENT_NAME')
  const agents = doc.agents.slice()
  agents[idx] = merged
  writeAgents(dataDir, { agents })
  return merged
}

export function removeAgent(dataDir, agentId) {
  const doc = readAgents(dataDir)
  const idx = doc.agents.findIndex((a) => a.id === str(agentId))
  if (idx < 0) fail(`智能体不存在：${agentId}`, 'E_AGENT_NOT_FOUND')
  const [removed] = doc.agents.splice(idx, 1)
  writeAgents(dataDir, { agents: doc.agents })
  return removed
}
