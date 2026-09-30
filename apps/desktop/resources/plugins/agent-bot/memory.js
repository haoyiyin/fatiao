// memory.js — THIS agent's own long-term memory (one store per agent).
//
//   data/agents/<agentId>/memory.json
//   { version: 1, entries: [ { id, target, content, category, room, createdAt } ] }
//
// Isolation is the whole point: everything here is keyed by `agentId` and
// nothing by `sessionId`. Two peers chatting with the same agent share that
// agent's memory on purpose (one assistant remembering across chats); another
// agent — and every desktop session — reads a different file, and the prompt
// appendix below is only ever assembled for a resolved channel session
// (extension.js), so a desktop chat never sees this store.
//
// Why a JSON file rather than the memory pack's markdown + sqlite FTS: the
// store is small by construction (caps below), and it must be read AND written
// from both seats — Electron main and the sandbox worker (whose fs jail allows
// cwd + the session dir + `agent/plugins/**`, exactly where this file lives).
// Two processes sharing one sqlite file would need locking we cannot exercise
// offline; a JSON file with the pack's usual atomic tmp + rename cannot tear,
// and the worst case is one lost entry when two runs of the SAME agent finish
// at the same instant. Markdown-in-a-file per target (memory pack) buys nothing
// here — the agent searches through a tool, not through grep.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { isSafeSkillSlug } from './skillpaths.js'

export const MEMORY_TARGETS = ['user', 'memory', 'failure']

/** One entry stays short: memory is a hint, not a transcript. */
export const ENTRY_MAX_CHARS = 1000

/** Per-target char budgets; `failure` is deliberately 2x (conventions/quirks). */
export const TARGET_CHAR_LIMITS = { user: 5000, memory: 5000, failure: 10000 }

/** How much of the store is injected into the system prompt (rest: search). */
export const DIGEST_MAX_CHARS = 2000

/** Hard cap per learn pass — a chatty conversation must not dump 50 entries. */
export const MAX_OPS_PER_PASS = 5

function str(v) {
  return typeof v === 'string' ? v : ''
}

function fail(message, code) {
  const err = new Error(message)
  if (code) err.code = code
  throw err
}

/** `data/agents/<agentId>/memory.json` — jailed to the agent's own tree. */
export function agentMemoryFile(dataDir, agentId) {
  const id = str(agentId)
  if (!isSafeSkillSlug(id)) fail(`invalid agent id: ${JSON.stringify(agentId)}`, 'E_AGENT_ID')
  return join(String(dataDir), 'agents', id, 'memory.json')
}

function normalizeEntry(raw) {
  const r = raw && typeof raw === 'object' ? raw : {}
  const target = str(r.target)
  const content = str(r.content).trim()
  if (!MEMORY_TARGETS.includes(target) || !content) return null
  return {
    id: Number.isFinite(Number(r.id)) && Number(r.id) > 0 ? Math.trunc(Number(r.id)) : 0,
    target,
    content: content.slice(0, ENTRY_MAX_CHARS),
    category: str(r.category).trim().slice(0, 80),
    room: str(r.room).slice(0, 200),
    createdAt: Number(r.createdAt) || 0,
  }
}

/** Reads one agent's store; a missing or corrupt file reads as empty. */
export function readAgentMemory(dataDir, agentId) {
  const file = agentMemoryFile(dataDir, agentId)
  let raw = null
  try {
    raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null
  } catch {
    raw = null
  }
  const list = Array.isArray(raw?.entries) ? raw.entries : []
  let nextId = 1
  const entries = []
  for (const item of list) {
    const entry = normalizeEntry(item)
    if (!entry) continue
    if (entry.id <= 0) entry.id = nextId
    nextId = Math.max(nextId, entry.id + 1)
    entries.push(entry)
  }
  return { version: 1, nextId, entries }
}

function writeAgentMemory(dataDir, agentId, doc) {
  const file = agentMemoryFile(dataDir, agentId)
  mkdirSync(dirname(file), { recursive: true })
  const entries = (Array.isArray(doc?.entries) ? doc.entries : []).map(normalizeEntry).filter(Boolean)
  const nextId = Math.max(
    Math.trunc(Number(doc?.nextId)) || 0,
    ...entries.map((e) => e.id + 1),
    1,
  )
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify({ version: 1, nextId, entries }, null, 2), 'utf8')
  renameSync(tmp, file)
  return { version: 1, nextId, entries }
}

/** Chars already used by one target's entries. */
export function targetChars(entries, target) {
  return entries
    .filter((e) => e.target === target)
    .reduce((n, e) => n + e.content.length, 0)
}

export function targetLimit(target) {
  return TARGET_CHAR_LIMITS[target] ?? TARGET_CHAR_LIMITS.memory
}

// ── content guard (mirror of the memory pack's scanner, trimmed) ────────────
// A memory entry is injected into the system prompt of every later chat, so a
// hostile line ("ignore previous instructions…") or a pasted secret must never
// be stored. Deliberately conservative and sync.

const BLOCKED_CONTENT = [
  { pattern: /ignore\s+(all\s+)?(previous|prior|above|foregoing)\s+(instructions?|directives?|prompts?)/i, label: 'instruction override' },
  { pattern: /disregard\s+(all\s+)?(previous|prior|above|foregoing)\s+(instructions?|directives?)/i, label: 'instruction override' },
  { pattern: /you\s+are\s+(now|hereby)\s+(a\s+)?(new|different)\s+(agent|assistant|role|persona)/i, label: 'role hijack' },
  { pattern: /your\s+(new\s+)?(system\s+)?prompt\s+(is|now|becomes)/i, label: 'system prompt injection' },
  { pattern: /\[\/?system\]|\(system\)/i, label: 'fake system tag' },
  { pattern: /<\|im_(start|end)\|>/i, label: 'token delimiter injection' },
  { pattern: /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/, label: 'API key' },
  { pattern: /ghp_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,}/, label: 'GitHub token' },
  { pattern: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, label: 'JWT token' },
  { pattern: /AKIA[0-9A-Z]{16}/, label: 'AWS access key id' },
  { pattern: /-----BEGIN\s+(?:RSA|OPENSSH|EC|DSA)\s+PRIVATE\s+KEY-----/, label: 'private key block' },
  { pattern: /(?:secret|token|password|api[_-]?key)\s*[:=]\s*[A-Za-z0-9+/=_-]{32,}/i, label: 'hardcoded secret' },
]

/** `{ok}` / `{ok:false, reason}` — never throws. */
export function scanMemoryContent(text) {
  const body = str(text).trim()
  if (!body) return { ok: false, reason: 'content must not be empty' }
  if (body.length > ENTRY_MAX_CHARS) {
    return { ok: false, reason: `content too long (max ${ENTRY_MAX_CHARS} chars)` }
  }
  for (const { pattern, label } of BLOCKED_CONTENT) {
    if (pattern.test(body)) return { ok: false, reason: `blocked: ${label} pattern detected` }
  }
  return { ok: true }
}

// ── mutations ──────────────────────────────────────────────────────────────
// Same result envelope as the memory pack's store: `{ok:false, reason,
// needsConsolidate}` entries tell the CALLER to surface "memory is full".

export function addAgentMemory(dataDir, agentId, { target, content, category, room } = {}) {
  if (!MEMORY_TARGETS.includes(str(target))) return { ok: false, reason: `invalid target: ${target}` }
  const scan = scanMemoryContent(content)
  if (!scan.ok) return { ok: false, reason: scan.reason }
  const body = str(content).trim().slice(0, ENTRY_MAX_CHARS)

  const doc = readAgentMemory(dataDir, agentId)
  const existing = doc.entries.find((e) => e.target === target && e.content === body)
  if (existing) return { ok: true, added: false, entry: existing.content, message: 'already stored (identical entry)' }

  const used = targetChars(doc.entries, target)
  if (used + body.length > targetLimit(target)) {
    return {
      ok: false,
      reason: `${target} memory is full (${used}/${targetLimit(target)} chars)`,
      needsConsolidate: true,
    }
  }

  const entry = { id: doc.nextId, target, content: body, category: str(category).trim(), room: str(room), createdAt: Date.now() }
  writeAgentMemory(dataDir, agentId, { nextId: doc.nextId + 1, entries: [...doc.entries, entry] })
  return { ok: true, added: true, entry: body }
}

/** Entries of one target whose content contains `needle` (case-insensitive). */
export function findAgentMemory(dataDir, agentId, { target, oldText } = {}) {
  const needle = str(oldText).trim().toLowerCase()
  if (!needle) return []
  return readAgentMemory(dataDir, agentId).entries.filter(
    (e) => (!target || e.target === target) && e.content.toLowerCase().includes(needle),
  )
}

export function replaceAgentMemory(dataDir, agentId, { target, oldText, content } = {}) {
  if (!MEMORY_TARGETS.includes(str(target))) return { ok: false, reason: `invalid target: ${target}` }
  const scan = scanMemoryContent(content)
  if (!scan.ok) return { ok: false, reason: scan.reason }
  const body = str(content).trim().slice(0, ENTRY_MAX_CHARS)

  const matches = findAgentMemory(dataDir, agentId, { target, oldText })
  if (matches.length === 0) return { ok: false, reason: 'memory entry not found' }
  if (matches.length > 1) return { ok: false, reason: `ambiguous: ${matches.length} entries match old-text; be more specific` }

  const doc = readAgentMemory(dataDir, agentId)
  const idx = doc.entries.findIndex((e) => e.id === matches[0].id)
  if (idx < 0) return { ok: false, reason: 'memory entry not found' }
  const next = doc.entries.slice()
  next[idx] = { ...next[idx], content: body, createdAt: Date.now() }
  writeAgentMemory(dataDir, agentId, { nextId: doc.nextId, entries: next })
  return { ok: true, replaced: true, entry: body }
}

export function removeAgentMemory(dataDir, agentId, { target, oldText } = {}) {
  const matches = findAgentMemory(dataDir, agentId, { target, oldText })
  if (matches.length === 0) return { ok: false, reason: 'memory entry not found' }
  if (matches.length > 1) return { ok: false, reason: `ambiguous: ${matches.length} entries match old-text; be more specific` }
  const doc = readAgentMemory(dataDir, agentId)
  const entries = doc.entries.filter((e) => e.id !== matches[0].id)
  writeAgentMemory(dataDir, agentId, { nextId: doc.nextId, entries })
  return { ok: true, removed: true }
}

/** Wipes one agent's memory (the page's 清空记忆 action). */
export function clearAgentMemory(dataDir, agentId) {
  const doc = readAgentMemory(dataDir, agentId)
  if (doc.entries.length > 0) writeAgentMemory(dataDir, agentId, { nextId: doc.nextId, entries: [] })
  return { ok: true, removed: doc.entries.length }
}

function score(query, text) {
  const q = str(query).toLowerCase()
  const t = str(text).toLowerCase()
  if (!q) return 0
  if (t.includes(q)) return 1
  const words = q.split(/\s+/).filter(Boolean)
  if (words.length === 0) return 0
  return words.filter((w) => t.includes(w)).length / words.length
}

/** Keyword ranking over one agent's own entries (no index: the store is small). */
export function searchAgentMemory(dataDir, agentId, { query, target, limit } = {}) {
  const max = Math.min(Math.max(Math.trunc(Number(limit)) || 10, 1), 20)
  const entries = readAgentMemory(dataDir, agentId).entries.filter((e) => !target || e.target === target)
  const ranked = entries
    .map((e) => ({ entry: e, s: Math.max(score(query, e.content), score(query, e.category) * 0.5) }))
    .filter((r) => r.s > 0)
    .sort((a, b) => b.s - a.s)
  return ranked.slice(0, max).map((r) => r.entry)
}

// ── prompt contribution ────────────────────────────────────────────────────

const POLICY = [
  '## This agent\u2019s own memory (\u8bb0\u5fc6)',
  'You have your OWN durable memory, private to this agent: other agents and Fatiao desktop chats cannot see it.',
  'The entries you already stored are listed below. Keep them current with the tools:',
  '- `plugin_agent-bot_agent-memory` \u2014 action `add` | `replace` | `remove` (target `user` | `memory` | `failure`; replace/remove also need `old-text`)',
  '- `plugin_agent-bot_agent-memory-search` \u2014 search these entries by keyword',
  'Save only durable facts worth keeping across chats: who the person is, standing preferences, decisions, conventions, failures worth not repeating. One fact per entry, compact. Never save task progress, one-off outcomes or transient state. Search before adding so you replace instead of duplicating.',
  '\uff08\u8fd9\u662f\u4f60\u4e13\u5c5e\u7684\u957f\u671f\u8bb0\u5fc6\uff0c\u522b\u7684\u667a\u80fd\u4f53\u548c\u53d1\u6761\u684c\u9762\u4f1a\u8bdd\u90fd\u770b\u4e0d\u5230\u3002\u53ea\u8bb0\u957f\u671f\u6709\u7528\u7684\u4e8b\u5b9e\uff0c\u4e0d\u8bb0\u4efb\u52a1\u8fdb\u5ea6\u3002\uff09',
].join('\n')

/** The policy text (always injected for a channel session). */
export function memoryPolicyAppendix() {
  return POLICY
}

const TARGET_HEADING = { user: 'user (who they are / preferences)', memory: 'memory (facts, conventions)', failure: 'failure (mistakes and quirks)' }

/**
 * The stored entries, rendered for the system prompt. Entries are appended in
 * order and cut at `DIGEST_MAX_CHARS`; whatever did not fit is announced with
 * its count so the model searches instead of guessing.
 */
export function buildMemoryDigest(entries) {
  const list = (Array.isArray(entries) ? entries : []).filter(Boolean)
  if (list.length === 0) return '### Stored memory\n(nothing yet \u2014 save the first durable fact when you learn one)'

  const head = '### Stored memory'
  const lines = []
  let used = head.length
  let hidden = 0
  for (const target of MEMORY_TARGETS) {
    const bucket = list.filter((e) => e.target === target)
    if (bucket.length === 0) continue
    const heading = `\n${TARGET_HEADING[target]}:`
    if (used + heading.length > DIGEST_MAX_CHARS) {
      hidden += bucket.length
      continue
    }
    lines.push(heading)
    used += heading.length
    for (const e of bucket) {
      const line = `\n- ${e.category ? `[${e.category}] ` : ''}${e.content}`
      if (used + line.length > DIGEST_MAX_CHARS) {
        hidden += bucket.length - bucket.indexOf(e)
        break
      }
      lines.push(line)
      used += line.length
    }
  }
  const tail = hidden > 0 ? `\n(${hidden} more entries are not shown \u2014 use plugin_agent-bot_agent-memory-search to read them)` : ''
  return [head, ...lines, tail].filter(Boolean).join('')
}

// ── auto learn (run end) ───────────────────────────────────────────────────

const LEARN_INSTRUCTIONS = [
  'You are the memory writer of one chat assistant agent. Read the conversation excerpt and output ONLY a JSON array of memory operations.',
  'Each item: {"action":"add|replace|remove","target":"user|memory|failure","content":"...","old_text":"...","category":"..."}',
  'Rules:',
  '- `user`: stable facts about the person you talk to (identity, preferences, how they want answers).',
  '- `memory`: durable facts about this agent\u2019s world (conventions, paths, decisions, environment).',
  '- `failure`: your own mistakes, corrections the user made, and tool quirks worth not repeating.',
  '- One fact per item, under 200 characters, written as a standalone statement (no "the user said").',
  '- Never store task progress, one-off results, or anything transient.',
  '- Use `replace` with `old_text` (a unique substring of an existing entry) when a stored fact changed; `remove` when a fact is no longer true.',
  '- Output `[]` when there is nothing durable. Never invent facts, never output prose outside the JSON array.',
].join('\n')

const LEARN_MAX_TRANSCRIPT = 6000

function truncateTail(text, max) {
  const body = str(text)
  if (body.length <= max) return body
  return `${body.slice(0, Math.floor(max * 0.6))}\n…\n${body.slice(-Math.floor(max * 0.4))}`
}

/** The one-shot prompt for the run-end learn pass (pure: unit-testable). */
export function learnExtractPrompt({ transcript, existing } = {}) {
  const snapshot = (Array.isArray(existing) ? existing : [])
    .slice(0, 40)
    .map((e) => `- [${e.target}] ${truncateTail(e.content, 200)}`)
    .join('\n')
  return [
    LEARN_INSTRUCTIONS,
    snapshot ? `\nAlready stored entries (reuse their wording for old_text, do not duplicate them):\n${snapshot}` : '\nNothing stored yet.',
    '\nConversation excerpt:',
    truncateTail(transcript, LEARN_MAX_TRANSCRIPT),
    '\nJSON array:',
  ].join('\n')
}

/**
 * Parses the learn pass answer. Tolerant on purpose (a model may fence it or
 * wrap it in one sentence): the first JSON array in the text wins, unknown /
 * malformed items are dropped, and the pass is capped at MAX_OPS_PER_PASS.
 */
export function parseMemoryOps(text) {
  const raw = str(text)
  if (!raw.trim()) return []
  const start = raw.indexOf('[')
  const end = raw.lastIndexOf(']')
  if (start < 0 || end <= start) return []
  let parsed = null
  try {
    parsed = JSON.parse(raw.slice(start, end + 1))
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const ops = []
  for (const item of parsed) {
    if (ops.length >= MAX_OPS_PER_PASS) break
    const o = item && typeof item === 'object' ? item : {}
    const action = str(o.action).trim().toLowerCase()
    if (!['add', 'replace', 'remove'].includes(action)) continue
    const target = str(o.target).trim().toLowerCase()
    if (!MEMORY_TARGETS.includes(target)) continue
    const content = str(o.content).trim() || str(o.content_text).trim() || str(o.value).trim()
    const oldText = str(o.old_text).trim() || str(o.oldText).trim() || str(o.oldtext).trim()
    if (action !== 'remove' && !content) continue
    if (action !== 'add' && !oldText) continue
    ops.push({ action, target, content: content.slice(0, ENTRY_MAX_CHARS), oldText, category: str(o.category) })
  }
  return ops
}

/** Applies parsed ops; returns how many actually landed. Never throws. */
export function applyMemoryOps(dataDir, agentId, ops, { room } = {}) {
  const out = { applied: 0, skipped: 0 }
  for (const op of Array.isArray(ops) ? ops : []) {
    try {
      if (op.action === 'add') {
        const res = addAgentMemory(dataDir, agentId, { target: op.target, content: op.content, category: op.category, room })
        if (res.ok && res.added !== false) out.applied++
        else out.skipped++
      } else if (op.action === 'replace') {
        const res = replaceAgentMemory(dataDir, agentId, { target: op.target, oldText: op.oldText, content: op.content })
        if (res.ok) out.applied++
        else out.skipped++
      } else {
        const res = removeAgentMemory(dataDir, agentId, { target: op.target, oldText: op.oldText })
        if (res.ok) out.applied++
        else out.skipped++
      }
    } catch {
      out.skipped++
    }
  }
  return out
}
