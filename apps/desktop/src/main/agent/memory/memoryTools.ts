/**
 * Native (thin-layer) memory tools: memory, memory_search, session_search.
 * Mirrors pi-hermes-memory tool names — registers via defineTool + ExtensionAPI.
 */
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { Type, type Static } from 'typebox'
import { addMemoryEntry, removeMemoryEntry, replaceMemoryEntry, findEntriesBySubstring, listMemoryEntries, type MemoryTarget, stripMetadata, type AddMemoryResult } from '../../memoryStore'
import { scanMemoryContent } from './contentScanner'
import { upsertMemory, deleteMemory, searchMemories } from './memoryIndex'
import { searchSessions } from './sessionIndex'

type DefineTool = typeof import("@earendil-works/pi-coding-agent")["defineTool"];

// Phase 1 peel: pi is ESM-only (require() throws ERR_REQUIRE_ESM). Preload at
// module init so registerMemoryTools stays sync — extension factories must
// remain sync for pi's extensionFactories contract.
let defineToolImpl: DefineTool | null = null;
void import("@earendil-works/pi-coding-agent").then((m) => {
  defineToolImpl = m.defineTool;
});

function getDefineTool(): DefineTool {
  if (!defineToolImpl) {
    throw new Error(
      "pi-coding-agent not loaded yet — memoryExtension ran before module init",
    );
  }
  return defineToolImpl;
}

// ── Tool names ─────────────────────────────────────────────────────
export const MEMORY_TOOL_NAMES = ['memory', 'memory_search', 'session_search'] as const

const MEMORY_NAME_SET = new Set<string>(MEMORY_TOOL_NAMES)

export function isMemoryToolName(name: string): boolean {
  return MEMORY_NAME_SET.has(name)
}

// ── Helpers ────────────────────────────────────────────────────────

function resolveDataRoot(): string {
  const dr = process.env['FATIAO_DATA_ROOT']
  if (!dr) throw new Error('FATIAO_DATA_ROOT is not set')
  return dr
}

function resolveDataRootOrNull(): string | null {
  return process.env['FATIAO_DATA_ROOT'] ?? null
}

const VALID_TARGETS: MemoryTarget[] = ['user', 'memory', 'failure']

function isValidTarget(t: string): t is MemoryTarget {
  return VALID_TARGETS.includes(t as MemoryTarget)
}

// ── memory tool schema ─────────────────────────────────────────────

const MemoryParamsSchema = Type.Object({
  action: Type.Union([
    Type.Literal('add'),
    Type.Literal('replace'),
    Type.Literal('remove'),
  ]),
  target: Type.Union([
    Type.Literal('memory'),
    Type.Literal('user'),
    Type.Literal('failure'),
  ], { description: 'Memory scope. Use failure for failures, corrections, insights, and tool quirks.' }),
  content: Type.Optional(
    Type.String({ description: 'Entry content to save.' }),
  ),
  old_text: Type.Optional(
    Type.String({ description: 'Substring identifying the entry to replace or remove.' }),
  ),
  category: Type.Optional(
    Type.String({ description: 'Category for failure memories.' }),
  ),
  failure_reason: Type.Optional(
    Type.String({ description: 'Why a failure occurred.' }),
  ),
})

export type MemoryParams = Static<typeof MemoryParamsSchema>

// ── memory_search tool schema ──────────────────────────────────────

const MemorySearchParamsSchema = Type.Object({
  query: Type.String({ minLength: 1 }),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20, default: 10 })),
  target: Type.Optional(Type.Union([
    Type.Literal('memory'),
    Type.Literal('user'),
    Type.Literal('failure'),
  ])),
  category: Type.Optional(Type.String()),
})

export type MemorySearchParams = Static<typeof MemorySearchParamsSchema>

// ── session_search tool schema ─────────────────────────────────────

const SessionSearchParamsSchema = Type.Object({
  query: Type.String({ minLength: 1 }),
  limit: Type.Optional(Type.Number({ minimum: 1, maximum: 20, default: 10 })),
  role: Type.Optional(Type.Union([
    Type.Literal('user'),
    Type.Literal('assistant'),
  ])),
  snippetChars: Type.Optional(Type.Number({ minimum: 100, maximum: 4000 })),
})

export type SessionSearchParams = Static<typeof SessionSearchParamsSchema>

// ── Execute helpers ────────────────────────────────────────────────

function textOk(text: string) {
  return { content: [{ type: 'text' as const, text }], details: {} }
}

function textErr(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], details: { error: text } }
}

function buildContentWithMeta(
  body: string,
  category?: string,
  failureReason?: string,
): string {
  const parts: string[] = [body]
  if (category) parts.push(`Category: ${category}`)
  if (failureReason) parts.push(`Failure reason: ${failureReason}`)
  return parts.join('\n')
}

function escapeMd(s: string): string {
  return s.replace(/([*_`\[\]()])/g, '\\$1')
}

export async function executeMemory(params: MemoryParams, dataRoot?: string): Promise<ReturnType<typeof textOk>> {
  const { action, target } = params

  if (!isValidTarget(target)) {
    return textErr(`invalid target: ${target}`)
  }

  try {
    dataRoot = dataRoot ?? resolveDataRoot()
  } catch (e) {
    return textErr('FATIAO_DATA_ROOT is not set')
  }

  if (action === 'add') {
    const { content, category, failure_reason: failureReason } = params
    if (!content || !content.trim()) return textErr('content is required for add')
    const finalContent = buildContentWithMeta(content, category, failureReason)

    // Scan
    const scan = scanMemoryContent(finalContent)
    if (!scan.ok) {
      return textErr(scan.reason)
    }

    try {
      const result = addMemoryEntry(dataRoot, target, finalContent, {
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
        // Duplicate — honest message
        return textOk(result.message)
      }

      // Best-effort FTS index
      upsertMemory(dataRoot, {
        target,
        content: result.entry,
        category,
      })

      return textOk(`Memory entry added (target: ${target})\nPreview: ${escapeMd(stripMetadata(result.entry).slice(0, 200))}${stripMetadata(result.entry).length > 200 ? '…' : ''}`)
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  if (action === 'replace') {
    const { old_text: oldText, content } = params
    if (!oldText || !oldText.trim()) return textErr('old_text is required for replace')
    if (!content || !content.trim()) return textErr('content is required for replace')

    // Scan new content
    const scan = scanMemoryContent(content)
    if (!scan.ok) {
      return textErr(scan.reason)
    }

    try {
      // Find by substring match on old_text
      const matches = findEntriesBySubstring(dataRoot, target, oldText)
      if (matches.length === 0) {
        return textErr('Memory entry not found')
      }
      if (matches.length > 1) {
        return textErr(`ambiguous: ${matches.length} entries match old_text; use more specific text`)
      }

      const match = matches[0]
      const result = replaceMemoryEntry(dataRoot, target, match.raw, content)
      if (result.replaced) {
        // Best-effort FTS index: remove old, upsert new
        deleteMemory(dataRoot, { target, content: match.raw })
        upsertMemory(dataRoot, {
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
      const matches = findEntriesBySubstring(dataRoot, target, oldText)
      if (matches.length === 0) {
        return textErr('Memory entry not found')
      }
      if (matches.length > 1) {
        return textErr(`ambiguous: ${matches.length} entries match old_text; use more specific text`)
      }

      const match = matches[0]
      const result = removeMemoryEntry(dataRoot, target, match.raw)
      if (result.removed) {
        // Best-effort FTS index delete
        deleteMemory(dataRoot, { target, content: match.raw })
        return textOk(`Memory entry removed (target: ${target})`)
      }
      return textErr('Failed to remove memory entry')
    } catch (err) {
      return textErr(err instanceof Error ? err.message : String(err))
    }
  }

  return textErr(`unknown action: ${String(action)}`)
}

// ── Markdown-scan fallback for memory_search ───────────────────────

function simpleScore(query: string, text: string): number {
  const q = query.toLowerCase()
  const t = text.toLowerCase()
  if (t.includes(q)) return 1.0
  // partial word matching
  const words = q.split(/\s+/).filter(Boolean)
  if (words.length === 0) return 0
  const hits = words.filter((w) => t.includes(w)).length
  return hits / words.length
}

export async function executeMemorySearch(params: MemorySearchParams, dataRoot?: string): Promise<ReturnType<typeof textOk>> {
  const dr = dataRoot ?? resolveDataRootOrNull()
  if (!dr) return textErr('FATIAO_DATA_ROOT is not set')

  const limit = params.limit ?? 10

  // Try FTS first
  const ftsResult = searchMemories(dr, {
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

  // Markdown-scan fallback
  try {
    const { entries } = listMemoryEntries(dr)

    // Apply target filter
    let filtered = entries
    if (params.target) {
      filtered = entries.filter((e) => e.target === params.target)
    }

    // Score and sort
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

export async function executeSessionSearch(params: SessionSearchParams, dataRoot?: string): Promise<ReturnType<typeof textOk>> {
  const dr = dataRoot ?? resolveDataRootOrNull()
  if (!dr) return textErr('FATIAO_DATA_ROOT is not set')

  const limit = params.limit ?? 10
  const snippetChars = params.snippetChars ?? 1200

  const result = searchSessions(dr, {
    query: params.query,
    role: params.role,
    limit,
    snippetChars,
  })

  if (!result.ok) {
    // Soft-fail: DB or FTS unavailable — return a plain message, not an Error.
    // Mirrors memory_search markdown-fallback style / SQLITE_ABI_SOFT_MESSAGE tone.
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

// ── Register ───────────────────────────────────────────────────────

export function registerMemoryTools(pi: ExtensionAPI): void {
  const defineTool = getDefineTool()
  // memory
  pi.registerTool(
    defineTool({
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
        '- \'user\': who the user is -- name, role, preferences, communication style, pet peeves\n' +
        '- \'memory\': global notes -- environment facts, tool quirks, and durable lessons\n' +
        '- \'failure\': failures, corrections, insights, conventions, preferences, and tool quirks\n' +
        '- Note: project-scoped memory is not yet supported in this thin layer.\n\n' +
        'TOOLS:\n' +
        '- memory: use action add|replace|remove; add requires target + content, replace requires target + old_text + content, remove requires target + old_text.\n' +
        '- category and failure_reason are optional fields for failure memories.\n' +
        '- Use the matching action with the required fields.',
      parameters: MemoryParamsSchema,
      async execute(_id, params) {
        return executeMemory(params as MemoryParams)
      },
    }),
  )

  // memory_search
  pi.registerTool(
    defineTool({
      name: 'memory_search',
      label: 'Memory Search',
      description:
        'Search extended memory store for relevant entries. Use this when you need context beyond what\'s in the system prompt — the extended store has unlimited capacity and is searchable.\n\n' +
        'Use cases:\n' +
        '- Find memories about a specific topic: "What do I know about auth setup?"\n' +
        '- Find user preferences: "What are the user\'s testing preferences?"\n' +
        '- Search for past failures: "memory_search(\'auth\', category=\'failure\')"\n\n' +
        'Returns matching memory entries.',
      parameters: MemorySearchParamsSchema,
      async execute(_id, params) {
        return executeMemorySearch(params as MemorySearchParams)
      },
    }),
  )

  // session_search
  pi.registerTool(
    defineTool({
      name: 'session_search',
      label: 'Session Search',
      description:
        'Search across past Pi coding sessions for relevant conversation context. Use this when the user asks about previous discussions, past work, or when you need context from earlier sessions.\n\n' +
        'Examples:\n' +
        '- "What did we discuss about auth last week?"\n' +
        '- "Find the PR where we fixed the test hang"\n' +
        '- "What approach did we take for the database migration?"\n\n' +
        'Returns bounded conversation snippets with session dates. Large messages are truncated with their original character count.',
      parameters: SessionSearchParamsSchema,
      async execute(_id, params) {
        return executeSessionSearch(params as SessionSearchParams)
      },
    }),
  )
}

/** Extension factory — matches pi-hermes-memory's extension shape for drop-in swap. */
export function memoryExtension(pi: ExtensionAPI): void {
  registerMemoryTools(pi)
}
