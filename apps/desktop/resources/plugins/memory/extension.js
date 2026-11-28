// memory/extension.js — the pack owns the native memory tools + policy
// appendix + learn hooks. Faithful port of src/main/agent/memory/** (tools,
// FTS index, session search, correction/review/flush/consolidate loop).
//
// Runs in BOTH seats (in-process Electron main and the sandboxed agent worker):
// the api shape is identical there, so this file imports only node core and its
// own pack modules — never host modules.
//
// The LLM calls the learn loop needs come from the host's `completeOnce` service
// through api.hostCall (the pack LLM port). We must NOT touch the pi
// ExtensionContext's modelRegistry: the pinned pi in apps/desktop/node_modules
// (0.80.10) has no `complete` on ModelRegistry — only a newer, unpinned copy
// does — so a ctx-based bridge silently returns '' in both seats.

import { mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { scanMemoryContent } from './contentScanner.js'
import { stripMetadata, addMemoryEntry, removeMemoryEntry, replaceMemoryEntry, findEntriesBySubstring, listMemoryEntries, setMemoryIndexReconciler, memoryDirForBot, sessionRootForBot, resolveBotId } from './memoryStore.js'
import { upsertMemory, deleteMemory, searchMemories } from './memoryIndex.js'
import { searchSessions } from './sessionIndex.js'
import { setMemoryDatabase } from './memoryDb.js'
import { buildMemoryPolicyAppendix } from './memoryPolicy.js'
import { onUserMessage, onAssistantTurnEnd, runEndLearn, resetMemoryLearn } from './memoryLearn.js'
import { enqueueLlmCall, isBusyAfterRetry } from './llmQueue.js'

export const MEMORY_TOOL_NAMES = ['memory', 'memory_search', 'session_search']

const VALID_TARGETS = ['user', 'memory', 'failure']

function isValidTarget(t) {
  return VALID_TARGETS.includes(t)
}

// ── Result envelopes (identical to host) ───────────────────────────

function textOk(text) {
  return { content: [{ type: 'text', text }], details: {} }
}

function textErr(text) {
  return { content: [{ type: 'text', text: `Error: ${text}` }], details: { error: text } }
}

function buildContentWithMeta(body, category, failureReason) {
  const parts = [body]
  if (category) parts.push(`Category: ${category}`)
  if (failureReason) parts.push(`Failure reason: ${failureReason}`)
  return parts.join('\n')
}

function escapeMd(s) {
  return s.replace(/([*_`\[\]()])/g, '\\$1')
}

// ── Params (plain JSON Schema; the agent runtime validates it) ─────

const MEMORY_PARAMS = {
  type: 'object',
  properties: {
    action: { anyOf: [{ const: 'add' }, { const: 'replace' }, { const: 'remove' }] },
    target: {
      anyOf: [{ const: 'memory' }, { const: 'user' }, { const: 'failure' }],
      description: 'Memory scope. Use failure for failures, corrections, insights, and tool quirks.',
    },
    content: { type: 'string', description: 'Entry content to save.' },
    old_text: { type: 'string', description: 'Substring identifying the entry to replace or remove.' },
    category: { type: 'string', description: 'Category for failure memories.' },
    failure_reason: { type: 'string', description: 'Why a failure occurred.' },
  },
  required: ['action', 'target'],
}

const MEMORY_SEARCH_PARAMS = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 20, default: 10 },
    target: { anyOf: [{ const: 'memory' }, { const: 'user' }, { const: 'failure' }] },
    category: { type: 'string' },
  },
  required: ['query'],
}

const SESSION_SEARCH_PARAMS = {
  type: 'object',
  properties: {
    query: { type: 'string', minLength: 1 },
    limit: { type: 'number', minimum: 1, maximum: 20, default: 10 },
    role: { anyOf: [{ const: 'user' }, { const: 'assistant' }] },
    snippetChars: { type: 'number', minimum: 100, maximum: 4000 },
  },
  required: ['query'],
}

// ── memory tool ────────────────────────────────────────────────────

export async function executeMemory(params, dataDir) {
  const { action, target } = params

  if (!isValidTarget(target)) {
    return textErr(`invalid target: ${target}`)
  }

  if (!dataDir) {
    return textErr('FATIAO_DATA_ROOT is not set')
  }

  if (action === 'add') {
    const { content, category, failure_reason: failureReason } = params
    if (!content || !content.trim()) return textErr('content is required for add')
    const finalContent = buildContentWithMeta(content, category, failureReason)

    const scan = scanMemoryContent(finalContent)
    if (!scan.ok) {
      return textErr(scan.reason)
    }

    try {
      const result = addMemoryEntry(dataDir, target, finalContent, {
        metadata: { created: new Date().toISOString() },
      })

      if (!result.ok) {
        const msg = result.message ?? `Failed to add memory entry: ${result.reason}`
        if (result.needsConsolidate) {
          return textErr(`${msg} Memory is full — consolidation needed.`)
        }
        return textErr(msg)
      }

      if (!result.added) {
        return textOk(result.message)
      }

      upsertMemory(dataDir, {
        target,
        content: result.entry,
        category,
      })

      return textOk(
        `Memory entry added (target: ${target})\nPreview: ${escapeMd(stripMetadata(result.entry).slice(0, 200))}${stripMetadata(result.entry).length > 200 ? '…' : ''}`,
      )
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  if (action === 'replace') {
    const { old_text: oldText, content } = params
    if (!oldText || !oldText.trim()) return textErr('old_text is required for replace')
    if (!content || !content.trim()) return textErr('content is required for replace')

    const scan = scanMemoryContent(content)
    if (!scan.ok) {
      return textErr(scan.reason)
    }

    try {
      const matches = findEntriesBySubstring(dataDir, target, oldText)
      if (matches.length === 0) {
        return textErr('Memory entry not found')
      }
      if (matches.length > 1) {
        return textErr(`ambiguous: ${matches.length} entries match old_text; use more specific text`)
      }

      const match = matches[0]
      const result = replaceMemoryEntry(dataDir, target, match.raw, content)
      if (result.replaced) {
        deleteMemory(dataDir, { target, content: match.raw })
        upsertMemory(dataDir, {
          target,
          content,
        })
        return textOk(`Memory entry replaced (target: ${target})`)
      }
      return textErr('Failed to replace memory entry')
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  if (action === 'remove') {
    const { old_text: oldText } = params
    if (!oldText || !oldText.trim()) return textErr('old_text is required for remove')

    try {
      const matches = findEntriesBySubstring(dataDir, target, oldText)
      if (matches.length === 0) {
        return textErr('Memory entry not found')
      }
      if (matches.length > 1) {
        return textErr(`ambiguous: ${matches.length} entries match old_text; use more specific text`)
      }

      const match = matches[0]
      const result = removeMemoryEntry(dataDir, target, match.raw)
      if (result.removed) {
        deleteMemory(dataDir, { target, content: match.raw })
        return textOk(`Memory entry removed (target: ${target})`)
      }
      return textErr('Failed to remove memory entry')
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  return textErr(`unknown action: ${String(action)}`)
}

// ── memory_search tool ─────────────────────────────────────────────

function simpleScore(query, text) {
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  if (t.includes(q)) return 1.0
  const words = q.split(/\s+/).filter(Boolean)
  if (words.length === 0) return 0
  const hits = words.filter((w) => t.includes(w)).length
  return hits / words.length
}

export async function executeMemorySearch(params, dataDir) {
  if (!dataDir) return textErr('FATIAO_DATA_ROOT is not set')

  const limit = params.limit ?? 10

  const ftsResult = searchMemories(dataDir, {
    query: params.query,
    target: params.target,
    category: params.category,
    limit,
  })

  if (ftsResult.ok) {
    if (ftsResult.results.length > 0) {
      const lines = ftsResult.results.map((r, i) => {
        const preview = r.content.length > 200 ? r.content.slice(0, 200) + '…' : r.content
        return `${i + 1}. [${r.target}] ${escapeMd(preview)}`
      })
      return textOk(`Found ${ftsResult.results.length} memory entries:\n${lines.join('\n')}`)
    }
    // FTS returned empty — fall through to markdown scan
  }

  try {
    const { entries } = listMemoryEntries(dataDir)

    let filtered = entries
    if (params.target) {
      filtered = entries.filter((e) => e.target === params.target)
    }

    const scored = filtered.map((e) => ({
      entry: e,
      score: simpleScore(params.query, e.preview),
    }))
    scored.sort((a, b) => b.score - a.score)

    const top = scored.filter((s) => s.score > 0).slice(0, limit)

    if (top.length === 0) {
      return textOk('No matching memory entries found')
    }

    const lines = top.map((s, i) => {
      const t = s.entry
      return `${i + 1}. [${t.target}] ${escapeMd(t.preview)}`
    })
    return textOk(`Found ${top.length} memory entries (markdown-scan fallback):\n${lines.join('\n')}`)
  } catch (err) {
    return textErr(err instanceof Error ? err.message : String(err))
  }
}

// ── session_search tool ────────────────────────────────────────────

export async function executeSessionSearch(params, dataRoot, dataDir) {
  if (!dataRoot || !dataDir) return textErr('FATIAO_DATA_ROOT is not set')

  const limit = params.limit ?? 10
  const snippetChars = params.snippetChars ?? 1200

  const result = searchSessions(dataRoot, dataDir, {
    query: params.query,
    role: params.role,
    limit,
    snippetChars,
  })

  if (!result.ok) {
    return textOk('session search is currently unavailable; memory and memory_search tools remain available')
  }

  if (result.results.length === 0) {
    return textOk('No matching session messages found')
  }

  const lines = result.results.map((r, i) => {
    const roleLabel = r.role ? `[${r.role}] ` : ''
    return `${i + 1}. ${roleLabel}${escapeMd(r.snippet.slice(0, snippetChars))}${r.snippet.length > snippetChars ? '…' : ''}`
  })
  return textOk(`Found ${result.results.length} session messages:\n${lines.join('\n')}`)
}

// ── Learn-loop LLM bridge (pi ctx → completeSimple string) ─────────

function assistantMessageText(msg) {
  if (!msg?.content || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('')
}

function makeCompleteSimple(api) {
  return async (prompt) => {
    try {
      // Serialised in-pack: the host caps in-flight LLM calls per pack
      // (MAX_LLM_HOST_INFLIGHT_PER_PACK), and the run-end learn burst can exceed
      // that. A busy rejection is retried once inside the queue before it counts
      // as a skipped pass.
      const res = await enqueueLlmCall(() =>
        api.hostCall('completeOnce', { system: '', user: String(prompt ?? '') }),
      )
      if (!res || res.ok !== true || typeof res.text !== 'string') {
        // Loud but soft: learning degrades, the run never breaks.
        api.log?.('[memory] completeOnce unavailable:', res?.message ?? 'no text returned')
        return ''
      }
      return res.text
    } catch (err) {
      if (isBusyAfterRetry(err)) {
        // Distinct line: the host port stayed busy after our retry, so this
        // learn pass is skipped (not a generic failure).
        api.log?.('[memory] learn pass skipped: host LLM port busy after retry')
        return ''
      }
      api.log?.('[memory] completeOnce failed:', err instanceof Error ? err.message : String(err))
      return ''
    }
  }
}

// ── Runtime ────────────────────────────────────────────────────────

export function createMemoryRuntime(api, dataDir, botId = 'default', sessionRoot = api.dataRoot) {
  return {
    api,
    dataDir,
    dataRoot: api.dataRoot,
    botId,
    sessionRoot,
    runs: new Map(), // sessionKey -> { goal, text }
    settling: new Set(), // sessionKey being flushed
  }
}

function sessionKeyOf(api) {
  return api.sessionId || 'default'
}

function depsFor(runtime, ctx) {
  return {
    sessionId: sessionKeyOf(runtime.api),
    dataDir: runtime.dataDir,
    dataRoot: runtime.dataRoot,
    // #250 — the bot that owns this run. `dataDir` already points at its memory
    // partition; `sessionRoot` points at the root its sessions hang under, so
    // session_search cannot read another bot's transcripts either.
    botId: runtime.botId,
    sessionRoot: runtime.sessionRoot,
    completeSimple: makeCompleteSimple(runtime.api),
    signal: ctx?.signal,
    // Cross-pack auto-refine seam: the review point fires `refineOnce` and the
    // evolution pack owns the gate + refine pass. It is routed through the SAME
    // in-pack queue as completeOnce because the host caps both services with one
    // per-pack counter; a disabled/absent evolution pack rejects and the caller
    // swallows it.
    hostCall: (name, args) =>
      name === 'refineOnce' ? enqueueLlmCall(() => runtime.api.hostCall(name, args)) : runtime.api.hostCall(name, args),
  }
}

// ── Tool definitions + event hooks ─────────────────────────────────

export function memoryToolDefs(runtime) {
  const dataDir = runtime.dataDir
  const dataRoot = runtime.dataRoot
  // #250 — session_search must only see the owning bot's transcripts, so it walks
  // the bot's session root, not the install root.
  const sessionRoot = runtime.sessionRoot ?? dataRoot

  return [
    {
      name: 'memory',
      label: 'Memory',
      description:
        'Save durable information to persistent memory that survives across sessions. Memory is searchable in future turns, so keep it compact and focused on facts that will still matter later.\n\n' +
        'WHEN TO SAVE:\n' +
        '- Search first: use memory_search when current work may depend on durable context from previous sessions (user preferences, conventions, prior decisions, known failures, corrections, insights, tool quirks).\n' +
        '- Save only durable facts worth keeping across sessions, not task progress or session outcomes.\n' +
        '- If a new fact contradicts an existing entry, use replace with old_text instead of adding a duplicate.\n\n' +
        'Do NOT save task progress, session outcomes, completed-work logs, or temporary TODO state.\n\n' +
        'MEMORY TARGETS:\n' +
        "- 'user': who the user is -- name, role, preferences, communication style, pet peeves\n" +
        "- 'memory': global notes -- environment facts, tool quirks, and durable lessons\n" +
        "- 'failure': failures, corrections, insights, conventions, preferences, and tool quirks\n" +
        '- Note: project-scoped memory is not yet supported in this thin layer.\n\n' +
        'TOOLS:\n' +
        '- memory: use action add|replace|remove; add requires target + content, replace requires target + old_text + content, remove requires target + old_text.\n' +
        '- category and failure_reason are optional fields for failure memories.\n' +
        '- Use the matching action with the required fields.',
      parameters: MEMORY_PARAMS,
      async execute(_id, params) {
        return executeMemory(params, dataDir)
      },
    },
    {
      name: 'memory_search',
      label: 'Memory Search',
      description:
        "Search extended memory store for relevant entries. Use this when you need context beyond what's in the system prompt — the extended store has unlimited capacity and is searchable.\n\n" +
        'Use cases:\n' +
        '- Find memories about a specific topic: "What do I know about auth setup?"\n' +
        '- Find user preferences: "What are the user\'s testing preferences?"\n' +
        '- Search for past failures: "memory_search(\'auth\', category=\'failure\')"\n\n' +
        'Returns matching memory entries.',
      parameters: MEMORY_SEARCH_PARAMS,
      async execute(_id, params) {
        return executeMemorySearch(params, dataDir)
      },
    },
    {
      name: 'session_search',
      label: 'Session Search',
      description:
        'Search across your past sessions for relevant conversation context. Use this when the user asks about previous discussions, past work, or when you need context from earlier sessions.\n\n' +
        'Examples:\n' +
        '- "What did we discuss about auth last week?"\n' +
        '- "Find the PR where we fixed the test hang"\n' +
        '- "What approach did we take for the database migration?"\n\n' +
        'Returns bounded conversation snippets with session dates. Large messages are truncated with their original character count.',
      parameters: SESSION_SEARCH_PARAMS,
      async execute(_id, params) {
        return executeSessionSearch(params, sessionRoot, dataDir)
      },
    },
  ]
}

/**
 * Registers tools + hooks on one agent session/run. `agent` is the runtime's
 * extension api handed to this hook factory (registerTool / on / …).
 */
export function registerMemoryExtension(agent, runtime) {
  for (const tool of memoryToolDefs(runtime)) {
    agent.registerTool(tool)
  }

  agent.on('before_agent_start', (event) => {
    const key = sessionKeyOf(runtime.api)
    resetMemoryLearn(key)
    runtime.runs.set(key, { goal: String(event?.prompt ?? ''), text: '' })
    onUserMessage(key, String(event?.prompt ?? ''))
    return { systemPrompt: String(event?.systemPrompt ?? '') + buildMemoryPolicyAppendix() }
  })

  agent.on('message_end', (event, ctx) => {
    const msg = event?.message
    if (!msg || msg.role !== 'assistant') return
    const key = sessionKeyOf(runtime.api)
    const st = runtime.runs.get(key) ?? { goal: '', text: '' }
    runtime.runs.set(key, st)
    const text = assistantMessageText(msg)
    if (text) {
      st.text += (st.text ? '\n' : '') + text
    }
    if (!st.text) return
    onAssistantTurnEnd(depsFor(runtime, ctx), st.text)
  })

  agent.on('agent_settled', async (_event, ctx) => {
    const key = sessionKeyOf(runtime.api)
    if (runtime.settling.has(key)) return
    runtime.settling.add(key)
    try {
      const st = runtime.runs.get(key)
      if (st) {
        try {
          await runEndLearn(depsFor(runtime, ctx), `${st.goal}\n${st.text}`)
        } catch {
          // soft-fail — learning must never break the run teardown
        }
      }
      runtime.runs.delete(key)
    } finally {
      runtime.settling.delete(key)
    }
  })
}

// ── Factory ────────────────────────────────────────────────────────

export async function createExtensions(api) {
  const legacyDir = api.dataDir || join(api.dataRoot, 'agent', 'plugins', api.slug, 'data')
  // #250 — every memory tool/hook below reads `runtime.dataDir`, so resolving the
  // owning bot ONCE here is what keeps Bot A's memories out of Bot B's prompt.
  const botId = resolveBotId(api.botId, api.sessionId, api.dataRoot)
  const dataDir = memoryDirForBot(api.dataRoot, botId, legacyDir)
  const sessionRoot = sessionRootForBot(api.dataRoot, botId)
  mkdirSync(dataDir, { recursive: true })

  let Database = null
  try {
    const mod = await api.require('better-sqlite3')
    Database = mod?.default ?? mod
  } catch (err) {
    api.log?.('better-sqlite3 unavailable, FTS index disabled:', err instanceof Error ? err.message : String(err))
  }

  if (typeof Database === 'function') {
    setMemoryDatabase(Database)
    setMemoryIndexReconciler((dir, target, content) => {
      try {
        const r = deleteMemory(dir, { target, content })
        return r.ok ? r.deleted : false
      } catch {
        return false
      }
    })
  }

  const runtime = createMemoryRuntime(api, dataDir, botId, sessionRoot)
  return {
    memory: [(agent) => registerMemoryExtension(agent, runtime)],
  }
}
