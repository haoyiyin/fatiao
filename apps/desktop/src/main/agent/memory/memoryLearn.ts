/**
 * Memory auto-learn loop: correction detect, background review, flush, consolidate.
 *
 * Hooks (called by piSession):
 *   onUserMessage(text)           → detectCorrection, collect pending
 *   onAssistantTurnEnd(deps, snippet) → increment turn, drain corrections, maybe review
 *   onRunEnd(deps, snippets)      → flushMemories + maybeConsolidate + ensureSessionIndex
 *
 * Internal (fire-and-forget via injected completeSimple):
 *   maybeBackgroundReview  — every N turns, LLM review → memory_add ops
 *   flushMemories          — end-of-run prompt → memory_add ops
 *   maybeConsolidate       — if entries > CAP, LLM merge → rewrite
 *
 * NO pi-hermes-memory import.  NO pi-tui.  NO pi-session wire (done next slice).
 *
 * See plan: 20260812-fatiao-native-memory-thin.md
 */

import { scanMemoryContent } from './contentScanner'
import { detectCorrection, type CorrectionMatch } from './correctionDetect'
import { addMemoryEntry, removeMemoryEntry, replaceMemoryEntry, findEntriesBySubstring, listMemoryEntries, rewriteMemoryTarget, type MemoryTarget } from '../../memoryStore'
import { upsertMemory, deleteMemory } from './memoryIndex'
import { ensureSessionIndex } from './sessionIndex'

// ── Constants ──────────────────────────────────────────────────────

export const DEFAULT_REVIEW_INTERVAL = 10
export const DEFAULT_CONSOLIDATE_CAP = 80

// ── Deps type ──────────────────────────────────────────────────────

/**
 * Dependencies injected by the wire layer (piSession or agentWorker).
 *
 * `completeSimple` — fire-and-forget LLM call (same signature as ModelRuntime.completeSimple):
 *     (prompt: string) => Promise<string>
 *
 * `dataRoot` — FATIAO_DATA_ROOT or equivalent.
 *
 * `model` — optional model override, not yet used but reserved.
 *
 * `signal` — optional AbortSignal for cancellation.
 */
export interface MemoryLearnDeps {
  completeSimple: (prompt: string) => Promise<string>
  dataRoot: string
  model?: string
  signal?: AbortSignal
}

// ── Ops types ──────────────────────────────────────────────────────

export interface MemoryOp {
  action: 'add' | 'replace' | 'remove'
  target: MemoryTarget
  content?: string
  old_text?: string
  category?: string
  failure_reason?: string
}

// ── Parse memory ops from LLM output ───────────────────────────────

/**
 * Extract memory ops from LLM JSON output.
 * Supports:
 *   - Fenced JSON array: ```json [...] ```
 *   - Bare JSON array: [ {...}, {...} ]
 *   - One JSON object per line (jsonl style)
 *
 * Returns parsed ops array (empty on failure — fail soft).
 */
export function parseMemoryOps(text: string): MemoryOp[] {
  if (!text || !text.trim()) return []

  let body = text.trim()

  // Strip fenced code blocks
  const fenceMatch = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch) {
    body = fenceMatch[1].trim()
  }

  // Try JSON array first
  const arrayStart = body.indexOf('[')
  const arrayEnd = body.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    const candidate = body.slice(arrayStart, arrayEnd + 1)
    try {
      const arr = JSON.parse(candidate)
      if (Array.isArray(arr)) {
        return arr.filter(isValidOp)
      }
    } catch {
      // Fall through to line-by-line
    }
  }

  // Try JSON object (single op)
  const objStart = body.indexOf('{')
  const objEnd = body.lastIndexOf('}')
  if (objStart >= 0 && objEnd > objStart) {
    try {
      const obj = JSON.parse(body.slice(objStart, objEnd + 1))
      if (isValidOp(obj)) return [obj]
    } catch {
      // Fall through
    }
  }

  // Try line-by-line JSON (jsonl)
  const lines = body.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  const ops: MemoryOp[] = []
  for (const line of lines) {
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj = JSON.parse(line)
        if (isValidOp(obj)) ops.push(obj)
      } catch {
        // skip bad lines
      }
    }
  }
  return ops
}

function isValidOp(o: unknown): o is MemoryOp {
  if (!o || typeof o !== 'object') return false
  const obj = o as Record<string, unknown>
  const action = obj.action
  if (action !== 'add' && action !== 'replace' && action !== 'remove') return false
  const target = obj.target
  if (typeof target !== 'string' || !['user', 'memory', 'failure'].includes(target)) return false
  if (action === 'add' && typeof obj.content !== 'string') return false
  if (action === 'remove' && typeof obj.old_text !== 'string') return false
  if (action === 'replace' && (typeof obj.old_text !== 'string' || typeof obj.content !== 'string')) return false
  return true
}

// ── Apply memory ops ───────────────────────────────────────────────

export interface ApplyResult {
  applied: number
  skipped: number
  errors: string[]
}

/**
 * Apply parsed memory ops to the markdown store + FTS index.
 * Each op is scanned via scanMemoryContent before writing.
 * Fail-soft: skips bad ops, never throws.
 */
export function applyMemoryOps(
  dataRoot: string,
  ops: MemoryOp[],
): ApplyResult {
  const result: ApplyResult = { applied: 0, skipped: 0, errors: [] }

  for (const op of ops) {
    try {
      if (op.action === 'add') {
        const content = op.content!
        const scan = scanMemoryContent(content)
        if (!scan.ok) {
          result.skipped++
          result.errors.push(`add blocked: ${scan.reason}`)
          continue
        }

        const entry = addMemoryEntry(dataRoot, op.target, content, {
          metadata: { created: new Date().toISOString() },
        })

        // Sync FTS index
        upsertMemory(dataRoot, {
          target: op.target,
          content: entry.entry,
          category: op.category,
        })
        result.applied++
      } else if (op.action === 'replace') {
        const scan = scanMemoryContent(op.content!)
        if (!scan.ok) {
          result.skipped++
          result.errors.push(`replace blocked: ${scan.reason}`)
          continue
        }

        const replaceMatches = findEntriesBySubstring(dataRoot, op.target, op.old_text!)
        if (replaceMatches.length === 0) {
          result.skipped++
          result.errors.push('replace: no entry matches old_text')
          continue
        }
        if (replaceMatches.length > 1) {
          result.skipped++
          result.errors.push(`replace: ${replaceMatches.length} entries match old_text (ambiguous)`)
          continue
        }

        const match = replaceMatches[0]
        replaceMemoryEntry(dataRoot, op.target, match.raw, op.content!)

        // Sync FTS: remove old, add new
        deleteMemory(dataRoot, { target: op.target, content: match.raw })
        upsertMemory(dataRoot, { target: op.target, content: op.content! })
        result.applied++
      } else if (op.action === 'remove') {
        const removeMatches = findEntriesBySubstring(dataRoot, op.target, op.old_text!)
        if (removeMatches.length === 0) {
          result.skipped++
          result.errors.push('remove: no entry matches old_text')
          continue
        }
        if (removeMatches.length > 1) {
          result.skipped++
          result.errors.push(`remove: ${removeMatches.length} entries match old_text (ambiguous)`)
          continue
        }

        const removeMatch = removeMatches[0]
        removeMemoryEntry(dataRoot, op.target, removeMatch.raw)

        // Sync FTS
        deleteMemory(dataRoot, { target: op.target, content: removeMatch.raw })
        result.applied++
      }
    } catch (err) {
      result.skipped++
      result.errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  return result
}

// ── Prompts ────────────────────────────────────────────────────────

function reviewPrompt(snippet: string): string {
  return [
    '### Task:',
    'Review this conversation excerpt and decide if any durable information should be saved to persistent memory.',
    '',
    '### Guidelines:',
    '- Save user corrections, preferences, habits, facts about their environment, tool quirks, and conventions.',
    '- Do NOT save task progress, TODOs, or transient session state.',
    '- Use target `user` for identity/preferences, `memory` for facts/lessons, `failure` for corrections/mistakes.',
    '- Keep entries compact: one fact per entry.',
    '- If nothing is worth saving, return an empty array.',
    '',
    '### Output:',
    'A JSON array of memory operations. Each op has:',
    '  action: "add" | "replace" | "remove"',
    '  target: "user" | "memory" | "failure"',
    '  content: string (for add/replace)',
    '  old_text: string (for replace/remove — substring to match)',
    '  category: string (optional, for failure entries)',
    '  failure_reason: string (optional, why a failure occurred)',
    '',
    'Return ONLY the JSON array, no other text.',
    '',
    '### Conversation:',
    '<conversation>',
    snippet.slice(0, 6000),
    '</conversation>',
  ].join('\n')
}

function flushPrompt(snippet: string): string {
  return [
    '### Task:',
    'Review the final conversation and save any durable information to persistent memory.',
    'This is the end of the session — capture everything worth remembering.',
    '',
    '### Guidelines:',
    '- Save user corrections, preferences, habits, facts about their environment, tool quirks, and conventions.',
    '- Do NOT save task progress, TODOs, or transient session state.',
    '- Use target `user` for identity/preferences, `memory` for facts/lessons, `failure` for corrections/mistakes.',
    '- Keep entries compact: one fact per entry.',
    '- If nothing is worth saving, return an empty array.',
    '',
    '### Output:',
    'A JSON array of memory operations (see schema below). Return ONLY the JSON array, no other text.',
    'Schema: [{ "action": "add"|"replace"|"remove", "target": "user"|"memory"|"failure", "content": "...", "old_text": "...?" }]',
    '',
    '### Conversation:',
    '<conversation>',
    snippet.slice(0, 8000),
    '</conversation>',
  ].join('\n')
}

function consolidatePrompt(entries: string[]): string {
  const entryList = entries.map((e, i) => `${i + 1}. ${e}`).join('\n')
  return [
    '### Task:',
    'Consolidate these memory entries. Merge duplicates, remove redundancies, combine related facts.',
    'Keep the most specific version of each fact. Preserve all unique information.',
    '',
    '### Guidelines:',
    '- Merge entries that say the same thing in different words.',
    '- If two entries conflict, keep the newer/more specific one.',
    '- Do NOT add new information — only consolidate what is here.',
    '- Return the consolidated set as a JSON array of { target, content, category? } objects.',
    '- Keep entries compact: one fact per entry.',
    '',
    '### Output:',
    'A JSON array of objects: [{ "target": "user"|"memory"|"failure", "content": "...", "category": "..."? }]',
    'Return ONLY the JSON array, no other text.',
    '',
    '### Entries:',
    entryList.slice(0, 12000),
  ].join('\n')
}

// ── Background review ──────────────────────────────────────────────

export interface ReviewOpts {
  /** Current turn number (1-indexed) */
  turn: number
  /** Conversation snippet for context (last N messages) */
  messagesSnippet: string
}

/**
 * If turn % N === 0, fire-and-forget an LLM review that may add memory entries.
 * Fail-soft: never throws — logs to console.warn on error.
 */
export function maybeBackgroundReview(
  deps: MemoryLearnDeps,
  opts: ReviewOpts,
): void {
  const { turn, messagesSnippet } = opts
  if (turn % DEFAULT_REVIEW_INTERVAL !== 0) return
  if (!messagesSnippet || !messagesSnippet.trim()) return
  if (deps.signal?.aborted) return

  void (async () => {
    try {
      const prompt = reviewPrompt(messagesSnippet)
      const raw = await deps.completeSimple(prompt)
      const ops = parseMemoryOps(raw)
      if (ops.length > 0) {
        applyMemoryOps(deps.dataRoot, ops)
      }
    } catch (err) {
      console.warn('[memoryLearn] background review failed:', err instanceof Error ? err.message : String(err))
    }
  })()
}

// ── End-of-run flush ───────────────────────────────────────────────

export interface FlushOpts {
  /** Full or truncated conversation for context */
  messagesSnippet: string
}

/**
 * End-of-run flush: LLM review → memory ops.
 * Fire-and-forget. Fail-soft.
 */
export function flushMemories(
  deps: MemoryLearnDeps,
  opts: FlushOpts,
): void {
  void flushMemoriesAsync(deps, opts)
}

/**
 * Awaitable end-of-run flush. Callers that need to wait before tearing down
 * a parent abort signal should use this directly.
 */
export async function flushMemoriesAsync(
  deps: MemoryLearnDeps,
  opts: FlushOpts,
): Promise<void> {
  const { messagesSnippet } = opts
  if (!messagesSnippet || !messagesSnippet.trim()) return
  if (deps.signal?.aborted) return

  try {
    const prompt = flushPrompt(messagesSnippet)
    const raw = await deps.completeSimple(prompt)
    const ops = parseMemoryOps(raw)
    if (ops.length > 0) {
      applyMemoryOps(deps.dataRoot, ops)
    }
  } catch (err) {
    console.warn('[memoryLearn] flush failed:', err instanceof Error ? err.message : String(err))
  }
}

// ── Consolidation ──────────────────────────────────────────────────

export interface ConsolidateResult {
  consolidated: boolean
  entriesBefore: number
  entriesAfter: number
  error?: string
}

/**
 * If total entry count > CAP, run an LLM merge to consolidate.
 * Reads all entries, asks LLM to deduplicate/merge, then atomically rewrites files.
 *
 * Safety order:
 *   1. Read existing entries + counts
 *   2. LLM call → parse → validate (0.3 global guard)
 *   3. Per-target: build entries → per-target 0.3 guard
 *   4. Atomic swap (write temp → rename) — crash-safe, never deletes-then-fails
 *   5. Rebuild FTS for target (delete old rows → upsert new) — best-effort
 *
 * Synchronous: does I/O + LLM call. Caller gates with fire-and-forget if needed.
 */
export async function maybeConsolidate(
  deps: MemoryLearnDeps,
): Promise<ConsolidateResult> {
  try {
    // ── 1. Read existing ──
    const { entries, counts } = listMemoryEntries(deps.dataRoot)
    const total = counts.user + counts.memory + counts.failure

    if (total <= DEFAULT_CONSOLIDATE_CAP) {
      return { consolidated: false, entriesBefore: total, entriesAfter: total }
    }

    // ── 2. LLM call + parse ──
    const previews = entries.map(e => `[${e.target}] ${e.preview}`)
    const prompt = consolidatePrompt(previews)
    const raw = await deps.completeSimple(prompt)
    const consolidated = parseConsolidated(raw)

    if (consolidated.length === 0) {
      return {
        consolidated: false,
        entriesBefore: total,
        entriesAfter: total,
        error: 'LLM returned empty consolidation result',
      }
    }

    // ── 3. Global 0.3 safety guard (BEFORE any destructive write) ──
    const minKeep = Math.max(1, Math.floor(total * 0.3))
    if (consolidated.length < minKeep) {
      return {
        consolidated: false,
        entriesBefore: total,
        entriesAfter: total,
        error: `LLM returned too few entries: ${consolidated.length} < ${minKeep} (minimum safe)`,
      }
    }

    // ── 4. Group by target, validate + filter per entry ──
    // Build new entry bodies per target OFFLINE (no file writes yet).
    const byTarget = new Map<MemoryTarget, { content: string; category?: string }[]>()
    for (const item of consolidated) {
      const scan = scanMemoryContent(item.content)
      if (!scan.ok) continue
      const list = byTarget.get(item.target) || []
      list.push({ content: item.content.trim(), category: item.category })
      byTarget.set(item.target, list)
    }

    // ── 5. Per-target 0.3 guard + atomic swap + re-index ──
    let totalWritten = 0

    for (const [target, newEntries] of byTarget) {
      const existingForTarget = entries.filter(e => e.target === target)
      const oldCount = existingForTarget.length

      // Per-target safety: skip if consolidated result is too thin vs existing
      const targetMinKeep = Math.max(1, Math.floor(oldCount * 0.3))
      if (newEntries.length < targetMinKeep && oldCount > 0) {
        console.warn(
          `[memoryLearn] consolidate: skipping target ${target} — ` +
          `consolidated ${newEntries.length} entries < ${targetMinKeep} minimum safe out of ${oldCount} existing`,
        )
        continue
      }

      // Filter: ensure all entries pass content scanner (redundant but safe)
      const safe = newEntries.filter(e => {
        const s2 = scanMemoryContent(e.content)
        return s2.ok
      })
      if (safe.length === 0) continue

      // Build entry strings with metadata comments
      const now = new Date().toISOString()
      const entryStrings = safe.map(e => {
        const body = e.content.trim()
        return `${body} <!-- created=${now} -->`
      })

      // 5a. Atomic swap: write temp → rename (CRASH-SAFE: never leaves partial file)
      rewriteMemoryTarget(deps.dataRoot, target, entryStrings)

      // 5b. Rebuild FTS for this target (best-effort after successful file swap)
      //     Delete old FTS rows for target, then upsert new ones.
      try {
        for (const old of existingForTarget) {
          try {
            deleteMemory(deps.dataRoot, { target: old.target, content: old.content })
          } catch { /* best-effort per old row */ }
        }
        for (let i = 0; i < safe.length; i++) {
          try {
            upsertMemory(deps.dataRoot, {
              target,
              content: safe[i].content,
              category: safe[i].category,
            })
          } catch { /* best-effort per new row */ }
        }
      } catch {
        // FTS rebuild is best-effort; file is already consistent
      }

      totalWritten += safe.length
    }

    return {
      consolidated: true,
      entriesBefore: total,
      entriesAfter: totalWritten,
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[memoryLearn] consolidate failed:', msg)
    return {
      consolidated: false,
      entriesBefore: 0,
      entriesAfter: 0,
      error: msg,
    }
  }
}

// ── Parse consolidated output ──────────────────────────────────────

interface ConsolidatedEntry {
  target: MemoryTarget
  content: string
  category?: string
}

function isValidConsolidated(o: unknown): o is ConsolidatedEntry {
  if (!o || typeof o !== 'object') return false
  const obj = o as Record<string, unknown>
  if (typeof obj.target !== 'string' || !['user', 'memory', 'failure'].includes(obj.target)) return false
  if (typeof obj.content !== 'string' || !obj.content.trim()) return false
  return true
}

function parseConsolidated(text: string): ConsolidatedEntry[] {
  if (!text || !text.trim()) return []

  let body = text.trim()

  const fenceMatch = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch) {
    body = fenceMatch[1].trim()
  }

  const arrayStart = body.indexOf('[')
  const arrayEnd = body.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      const arr = JSON.parse(body.slice(arrayStart, arrayEnd + 1))
      if (Array.isArray(arr)) return arr.filter(isValidConsolidated)
    } catch {
      // fall through
    }
  }

  return []
}

// ── Hooks ──────────────────────────────────────────────────────────

let _pendingCorrections: CorrectionMatch[] = []
let _assistantTurns = 0

/**
 * Called on every user message.
 * Runs correctionDetect; collects matches for later drain.
 */
export function onUserMessage(text: string): CorrectionMatch | null {
  const match = detectCorrection(text)
  if (match) {
    _pendingCorrections.push(match)
  }
  return match
}

/**
 * Called after assistant turn completes.
 * 1. Increments assistant-turn counter.
 * 2. Drains pending corrections → immediate failure-memory write.
 * 3. Fires background review every N assistant turns.
 */
export function onAssistantTurnEnd(
  deps: MemoryLearnDeps,
  messagesSnippet: string,
): void {
  _assistantTurns++

  // ── Drain pending corrections ──
  if (_pendingCorrections.length > 0) {
    const corrections = drainPendingCorrections()
    const ops: MemoryOp[] = corrections.map(c => ({
      action: 'add' as const,
      target: 'failure' as const,
      content: `User correction: ${c.snippet}`,
      category: 'correction',
    }))
    try {
      applyMemoryOps(deps.dataRoot, ops)
    } catch (err) {
      console.warn('[memoryLearn] correction apply failed:', err instanceof Error ? err.message : String(err))
    }
  }

  // ── Background review every N assistant turns ──
  maybeBackgroundReview(deps, { turn: _assistantTurns, messagesSnippet })
}

/**
 * Called at end of run.
 * 1. Drains pending corrections → failure-memory write (same as assistant turn end).
 * 2. Flushes memories.
 * 3. Maybe consolidates.
 * 4. Ensures session index is built.
 *
 * @param snippets - messagesSnippet for the full conversation context
 */
export function onRunEnd(
  deps: MemoryLearnDeps,
  snippets: string,
): void {
  void runEndLearn(deps, snippets)
}

/**
 * Awaitable end-of-run learn orchestrator.
 *
 * Drains pending corrections, flushes memories (await), consolidates (await),
 * and ensures the session index is built — all before resolving.
 *
 * Call this from agentWorker finally BEFORE parentAbort.abort() so the
 * completeSimple side-channel is not killed mid-flight.
 */
export async function runEndLearn(
  deps: MemoryLearnDeps,
  snippets: string,
): Promise<void> {
  // 1. Drain pending corrections (best-effort, may have been drained in onAssistantTurnEnd)
  if (_pendingCorrections.length > 0) {
    const corrections = drainPendingCorrections()
    const ops: MemoryOp[] = corrections.map(c => ({
      action: 'add' as const,
      target: 'failure' as const,
      content: `User correction: ${c.snippet}`,
      category: 'correction',
    }))
    try {
      applyMemoryOps(deps.dataRoot, ops)
    } catch (err) {
      console.warn('[memoryLearn] correction apply in runEndLearn failed:', err instanceof Error ? err.message : String(err))
    }
  }

  // 2. Flush memories (awaited — completes before we move on)
  await flushMemoriesAsync(deps, { messagesSnippet: snippets })

  // 3. Consolidate (awaited)
  try {
    await maybeConsolidate(deps)
  } catch (err) {
    console.warn('[memoryLearn] consolidate in runEndLearn failed:', err instanceof Error ? err.message : String(err))
  }

  // 4. Session index — force re-walk so newly written sessions are indexed (best-effort)
  try {
    ensureSessionIndex(deps.dataRoot, { force: true })
  } catch {
    // best-effort
  }
}

/**
 * Reset internal state (for testing / new session).
 */
export function resetMemoryLearn(): void {
  _pendingCorrections = []
  _assistantTurns = 0
}

/**
 * Get current assistant turn count.
 */
export function getTurnCount(): number {
  return _assistantTurns
}

/**
 * Get pending corrections since last drain.
 */
export function drainPendingCorrections(): CorrectionMatch[] {
  const drained = _pendingCorrections.slice()
  _pendingCorrections = []
  return drained
}
