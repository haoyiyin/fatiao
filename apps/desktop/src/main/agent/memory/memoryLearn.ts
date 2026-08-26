/**
 * Memory auto-learn loop: correction detect, background review, flush, consolidate.
 *
 * Hooks (called by piSession):
 *   onUserMessage(sessionId, text) → detectCorrection, collect pending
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
import { addMemoryEntry, removeMemoryEntry, replaceMemoryEntry, findEntriesBySubstring, listMemoryEntries, rewriteMemoryTarget, charLimitFor, totalCharsForTarget, memoryDir, atomicWriteTarget, parseEntries, type MemoryTarget } from '../../memoryStore'
import { upsertMemory, deleteMemory } from './memoryIndex'
import { openMemoryDb } from './memoryDb'
import { ensureSessionIndex } from './sessionIndex'
import { capabilityEnabled } from '../../pluginHost/capabilityRegistry'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { MemoryOpsExecutor } from '../harness/refineLoop'

// ── Constants ──────────────────────────────────────────────────────

export const DEFAULT_REVIEW_INTERVAL = 10
export const DEFAULT_FLUSH_MIN_TURNS = 6
export const DEFAULT_CONSOLIDATE_ENTRY_CAP = 80

// ── Deps type ──────────────────────────────────────────────────────

/**
 * Dependencies injected by the wire layer (rpcMemoryLearn / rpcHost).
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
  sessionId: string
  completeSimple: (prompt: string) => Promise<string>
  dataRoot: string
  model?: string
  signal?: AbortSignal
}

// ── Per-session state (never process-global) ─────────────────────

type LearnSessionState = {
  pendingCorrections: CorrectionMatch[]
  assistantTurns: number
  lastCorrectionSaveTurn: number | null
  needsConsolidate: boolean
}

const learnSessions = new Map<string, LearnSessionState>()

function emptyLearnState(): LearnSessionState {
  return {
    pendingCorrections: [],
    assistantTurns: 0,
    lastCorrectionSaveTurn: null,
    needsConsolidate: false,
  }
}

function getLearnState(sessionId: string): LearnSessionState {
  let s = learnSessions.get(sessionId)
  if (!s) {
    s = emptyLearnState()
    learnSessions.set(sessionId, s)
  }
  return s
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
 * Extract memory ops from LLM JSON output. Fail-soft: empty array on failure.
 *
 * Accepted shapes:
 *   - Fenced JSON: ```json [...] ```
 *   - Bare JSON array: [ {...}, {...} ]
 *   - Hermes envelope: { "operations": [ {...} ] }
 *   - One JSON object per line (jsonl style)
 *   - Empty input or "Nothing to save." → []
 */
export function parseMemoryOps(text: string): MemoryOp[] {
  if (!text || !text.trim()) return []

  let body = text.trim()

  // Sentinels the direct prompts use for "nothing worth saving"
  if (/^(nothing to save\.?|nothing worth saving\.?|no ops?\.?|none\.?)$/i.test(body)) return []

  // Strip fenced code blocks
  const fenceMatch = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch) {
    body = fenceMatch[1].trim()
  }

  // Whole-body parse first: handles bare arrays and the hermes envelope
  // { "operations": [...] } in one shot.
  try {
    const parsed = JSON.parse(body)
    if (Array.isArray(parsed)) return parsed.filter(isValidOp)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const envelopeOps = (parsed as Record<string, unknown>).operations
      if (Array.isArray(envelopeOps)) return envelopeOps.filter(isValidOp)
    }
  } catch {
    // Fall through to substring extraction
  }

  // Try JSON array embedded in prose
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

  // Try envelope embedded in prose: ... {"operations": [...]} ...
  const opsKey = body.indexOf('"operations"')
  if (opsKey >= 0) {
    const afterKey = body.slice(opsKey)
    const match = afterKey.match(/"operations"\s*:\s*(\[[\s\S]*?\]|\{[\s\S]*?\})/)
    if (match) {
      try {
        const arr = JSON.parse(match[1])
        if (Array.isArray(arr)) return arr.filter(isValidOp)
      } catch {
        // Fall through
      }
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
  needsConsolidate: boolean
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
  const result: ApplyResult = { applied: 0, skipped: 0, errors: [], needsConsolidate: false }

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

        const entryResult = addMemoryEntry(dataRoot, op.target, content, {
          metadata: { created: new Date().toISOString() },
        })

        if (entryResult.ok === false) {
          result.skipped++
          result.errors.push(`add failed: ${entryResult.message}`)
          if (entryResult.needsConsolidate) {
            result.needsConsolidate = true
          }
          continue
        }

        if (!entryResult.added) {
          // duplicate — treat as already-applied success
          result.applied++
          continue
        }

        // Sync FTS index
        upsertMemory(dataRoot, {
          target: op.target,
          content: entryResult.entry,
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

// ── MemoryOpsExecutor factory (Step 11b) ───────────────────────────

const MEMORY_TARGET_FILE: Record<MemoryTarget, string> = {
  user: 'USER.md',
  memory: 'MEMORY.md',
  failure: 'failures.md',
}

/** Absolute .md path for a memory target under dataRoot/agent/memory. */
export function memoryFilePath(dataRoot: string, target: MemoryTarget): string {
  return join(memoryDir(dataRoot), MEMORY_TARGET_FILE[target])
}

/** Atomic temp+rename restore of a single memory target .md. */
export async function restoreMemoryTargetFile(
  dataRoot: string,
  target: MemoryTarget,
  content: string,
): Promise<void> {
  mkdirSync(memoryDir(dataRoot), { recursive: true })
  atomicWriteTarget(memoryFilePath(dataRoot, target), target, content)
}

/** Rebuild FTS rows for one target: delete all, re-upsert each markdown entry. */
export async function rescanMemoryTarget(dataRoot: string, target: MemoryTarget): Promise<void> {
  const db = openMemoryDb(dataRoot)
  if (!db) return
  try {
    db.prepare('DELETE FROM memories WHERE target = ?').run(target)
    db.prepare('DELETE FROM memory_fts WHERE target = ?').run(target)

    const file = memoryFilePath(dataRoot, target)
    if (!existsSync(file)) return
    for (const entry of parseEntries(readFileSync(file, 'utf8'))) {
      upsertMemory(dataRoot, { target, content: entry })
    }
  } catch {
    // soft-fail — index rebuild is best-effort; markdown remains source of truth
  }
}

function sha256HexLocal(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

/** Real MemoryOpsExecutor: markdown + FTS single SoR, with pre/post hashes and restore. */
export function createMemoryOpsExecutor(dataRoot: string): MemoryOpsExecutor {
  async function readTarget(target: string): Promise<string> {
    const file = memoryFilePath(dataRoot, target as MemoryTarget)
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8')
  }

  return {
    async readTarget(target) {
      return readTarget(target)
    },
    async execute(ops) {
      const files: Record<string, { preContent: string; preHash: string; postHash: string }> = {}
      const applied: string[] = []
      const errors: string[] = []

      const touched = [...new Set(ops.map((o) => o.target))]
      for (const target of touched) {
        const preContent = await readTarget(target)
        files[target] = { preContent, preHash: sha256HexLocal(preContent), postHash: '' }
      }

      // all-or-nothing: stop at first failed op; caller restores on !ok
      for (const op of ops) {
        const res = applyMemoryOps(dataRoot, [op])
        if (res.errors.length > 0) {
          errors.push(...res.errors)
          break
        }
        applied.push(`${op.action} ${op.target}`)
      }

      for (const target of touched) {
        files[target].postHash = sha256HexLocal(await readTarget(target))
      }

      return { ok: errors.length === 0, applied, errors, files }
    },
    async restore(files) {
      for (const [target, f] of Object.entries(files)) {
        await restoreMemoryTargetFile(dataRoot, target as MemoryTarget, f.preContent)
        await rescanMemoryTarget(dataRoot, target as MemoryTarget)
      }
    },
  }
}

// ── Prompts ────────────────────────────────────────────────────────

const DIRECT_MEMORY_OPERATIONS_SCHEMA = [
  'Respond with JSON only (no markdown fences):',
  '{',
  '  "operations": [',
  '    { "action": "add", "target": "memory", "content": "entry text" }',
  '  ]',
  '}',
  '',
  'Operation fields:',
  '- action: "add" | "replace" | "remove"',
  '- target: "memory" | "user" | "failure"',
  '- content: required for add/replace',
  '- old_text: required for replace/remove (substring match)',
  '- category: for failure target — failure | correction | insight | convention | tool-quirk | preference',
  '- failure_reason: optional context for failure entries',
  '',
  'If nothing is worth saving, return {"operations":[]}.',
].join('\n')

function reviewPrompt(snippet: string): string {
  return [
    'You review coding conversations and extract durable memories worth saving across sessions.',
    '',
    'Review these aspects:',
    '- **Memory**: User persona, preferences, expectations about how the agent should behave, work style.',
    '- **Failures & Corrections**: What failed, user corrections, insights, conventions, tool quirks.',
    '',
    'Do NOT save procedural skill dumps, task progress, session outcomes, or temporary state.',
    'Only act if genuinely worth saving. If nothing stands out, return an empty operations list.',
    '',
    DIRECT_MEMORY_OPERATIONS_SCHEMA,
    '',
    '### Conversation:',
    '<conversation>',
    snippet.slice(0, 6000),
    '</conversation>',
  ].join('\n')
}

function flushPrompt(snippet: string): string {
  return [
    'The session is being compressed and about to lose context. Save anything worth remembering from the conversation — prioritize user preferences, corrections, and recurring patterns over task-specific details.',
    '',
    DIRECT_MEMORY_OPERATIONS_SCHEMA,
    '',
    '### Conversation:',
    '<conversation>',
    snippet.slice(0, 8000),
    '</conversation>',
  ].join('\n')
}

/**
 * Correction-save prompt builder (called by Step D correction LLM path).
 * Priority: preference > wrong assumption > environment fact.
 * If a correction contradicts an existing entry, use replace — never add.
 */
export function correctionPrompt(snippet: string): string {
  return [
    'The user just corrected the agent. Review what went wrong and decide what durable memory to save.',
    '',
    'Priority:',
    '1. User preference ("don\'t do X", "always use Y instead")',
    '2. Wrong assumption the agent made',
    '3. Environment fact the agent got wrong',
    '',
    'If this contradicts an existing entry, use a "replace" operation to update it instead of "add".',
    '',
    DIRECT_MEMORY_OPERATIONS_SCHEMA,
    '',
    '### Context:',
    '<context>',
    snippet.slice(0, 4000),
    '</context>',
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

/** Compact harness-state summary for the auto-refine gate (~10 ids per kind). */
function summarizeHarnessState(state: {
  entries: {
    prompt: Record<string, { id: string; title: string }>
    skill: Record<string, { id: string; title: string }>
    subagent: Record<string, { id: string; title: string }>
  }
}): string {
  const parts: string[] = []
  for (const kind of ['prompt', 'skill', 'subagent'] as const) {
    const entries = Object.values(state.entries[kind]).slice(0, 10)
    parts.push(`${kind} (${entries.length}):`)
    for (const e of entries) parts.push(`- ${e.id}: ${e.title}`)
  }
  return parts.join('\n') || 'empty'
}

/**
 * If turn % N === 0, fire-and-forget an LLM review that may add memory entries.
 * Fail-soft: never throws — logs to console.warn on error.
 *
 * Step 4b: a fail-open auto-refine review gate runs first. Gate off / gate
 * failure / null → legacy review runs unchanged. Only shouldRefine === false
 * skips the legacy review; shouldRefine === true runs it and records evidence.
 */
export function maybeBackgroundReview(
  deps: MemoryLearnDeps,
  opts: ReviewOpts,
  selfImproveOn: boolean,
): void {
  const { turn, messagesSnippet } = opts
  if (turn % DEFAULT_REVIEW_INTERVAL !== 0) return
  if (!messagesSnippet || !messagesSnippet.trim()) return
  if (deps.signal?.aborted) return

  void (async () => {
    // ── Step 4b: fail-open auto-refine review gate ──
    let gate: { shouldRefine: boolean; rationale: string; instructions: string } | null = null
    let harnessStoreMod: typeof import('../harness/harnessStore') | null = null
    let refineDeps: { completeSimple: (systemPrompt: string, userMessages: unknown[]) => Promise<{ text: string }> } | null = null
    try {
      if (selfImproveOn) {
        const { reviewAutoRefine } = await import('../harness/refineLoop')
        harnessStoreMod = await import('../harness/harnessStore')
        const state = await harnessStoreMod.loadHarnessState(deps.dataRoot)
        const stateSummary = summarizeHarnessState(state)
        refineDeps = {
          completeSimple: async (systemPrompt: string, userMessages: unknown[]) => {
            const body = userMessages
              .map((m) => (typeof m === 'string' ? m : JSON.stringify(m)))
              .join('\n')
            const text = await deps.completeSimple(`${systemPrompt}\n\n${body}`)
            // ponytail: stopReason unavailable in learn-loop deps; length-guard active on harness.refine tool path only
            return { text }
          },
        }
        gate = await reviewAutoRefine(
          refineDeps,
          messagesSnippet.slice(0, 6000),
          stateSummary,
        )
      }
    } catch (err) {
      console.warn(
        '[memoryLearn] auto-refine gate failed, running legacy review:',
        err instanceof Error ? err.message : String(err),
      )
      gate = null
    }

    // Only an explicit shouldRefine === false skips the legacy review.
    if (gate?.shouldRefine === false) return

    try {
      const prompt = reviewPrompt(messagesSnippet)
      const raw = await deps.completeSimple(prompt)
      const ops = parseMemoryOps(raw)
      if (ops.length > 0) {
        applyMemoryOps(deps.dataRoot, ops)
      }

      // Gate approved: fire-and-forget auto-refine (fail-soft, no blocking).
      // refineHarnessOnce handles snapshot/apply/evolution mirrors/rollback.
      if (gate?.shouldRefine === true && refineDeps) {
        const gateSnap = gate
        const depsSnap = refineDeps
        console.info(`[memoryLearn] auto-refine gate approved: ${gateSnap.rationale || '(no rationale)'}`)
        void (async () => {
          try {
            const { refineHarnessOnce } = await import('../harness/refineLoop')
            const autoDeps: import('../harness/refineLoop').RefineLlmDeps = {
              completeSimple: depsSnap.completeSimple,
              memoryOps: createMemoryOpsExecutor(deps.dataRoot),
            }
            const res = await refineHarnessOnce(autoDeps, deps.dataRoot, {
              instructions: gateSnap.instructions,
              trigger: 'auto-refine',
            })
            if (res.ok) {
              console.info(`[memoryLearn] auto-refine applied: ${res.appliedEdits?.join(', ') || res.id}`)
            } else {
              console.warn(`[memoryLearn] auto-refine skipped: ${res.code} ${res.message || ''}`)
            }
          } catch (err) {
            console.warn('[memoryLearn] auto-refine failed:', err instanceof Error ? err.message : String(err))
          }
        })()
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
 *
 * Gate: skipped when fewer than DEFAULT_FLUSH_MIN_TURNS assistant turns
 * elapsed — short runs are not worth an extra LLM call.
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
 *
 * Gate: skipped when fewer than DEFAULT_FLUSH_MIN_TURNS assistant turns
 * elapsed. Corrections/consolidation/indexing still happen in runEndLearn.
 */
export async function flushMemoriesAsync(
  deps: MemoryLearnDeps,
  opts: FlushOpts,
): Promise<void> {
  const { messagesSnippet } = opts
  const state = getLearnState(deps.sessionId)
  if (state.assistantTurns < DEFAULT_FLUSH_MIN_TURNS) return
  if (!messagesSnippet || !messagesSnippet.trim()) return
  if (deps.signal?.aborted) return

  try {
    const prompt = flushPrompt(messagesSnippet)
    const raw = await deps.completeSimple(prompt)
    const ops = parseMemoryOps(raw)
    if (ops.length > 0) {
      const result = applyMemoryOps(deps.dataRoot, ops)
      if (result.needsConsolidate) {
        state.needsConsolidate = true
      }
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

    // Gate: entry-count cap (secondary trigger) OR char-limit overage OR flag
    const charOver = (['user', 'memory', 'failure'] as MemoryTarget[]).some(
      target => totalCharsForTarget(deps.dataRoot, target) > charLimitFor(target),
    )
    const state = getLearnState(deps.sessionId)
    if (total <= DEFAULT_CONSOLIDATE_ENTRY_CAP && !charOver && !state.needsConsolidate) {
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

    // Clear the flag only on a successful consolidation. Aborted attempts
    // (empty LLM, 0.3 guard, thrown error) leave it set so a later run
    // re-enters the consolidate gate.
    getLearnState(deps.sessionId).needsConsolidate = false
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

/**
 * Called on every user message.
 * Runs correctionDetect; collects matches for later drain.
 */
export function onUserMessage(sessionId: string, text: string): CorrectionMatch | null {
  const match = detectCorrection(text)
  if (match) {
    getLearnState(sessionId).pendingCorrections.push(match)
  }
  return match
}

/**
 * Correction path — kill raw dump.
 *
 * Pending corrections are drained (assistant turn end / run end) and turned
 * into an LLM save at most once every 3 assistant turns:
 *   1. Build prompt via correctionPrompt(snippet) + optional short memory snapshot
 *   2. completeSimple(prompt)
 *   3. parseMemoryOps → applyMemoryOps
 *   4. If the LLM returned no ops, fall back to ONE compact failure entry:
 *      `Correction: <≤120 chars snippet>` — never a raw-dump prefixed entry.
 *
 * Fail-soft: any error leaves the store untouched.
 */
async function drainCorrections(deps: MemoryLearnDeps, force = false): Promise<void> {
  const state = getLearnState(deps.sessionId)
  if (state.pendingCorrections.length === 0) return

  const turn = state.assistantTurns
  const canSave = force || state.lastCorrectionSaveTurn === null || turn - state.lastCorrectionSaveTurn >= 3
  // Rate-limited: leave pending corrections queued for the next eligible drain
  // instead of draining and dropping them.
  if (!canSave) return

  const corrections = drainPendingCorrections(deps.sessionId)
  if (corrections.length === 0) return

  try {
    const snippet = corrections.map(c => c.snippet).join('\n').slice(0, 4000)

    // Optional short memory snapshot for replace-instead-of-add decisions
    let snapshot = ''
    try {
      const { entries } = listMemoryEntries(deps.dataRoot)
      const previews = entries.map(e => `[${e.target}] ${e.preview}`).slice(0, 20)
      if (previews.length > 0) {
        snapshot = '\n\n### Existing memory snapshot:\n' + previews.join('\n')
      }
    } catch {
      // snapshot is best-effort only
    }

    const prompt = correctionPrompt(snippet) + snapshot
    const raw = await deps.completeSimple(prompt)
    const ops = parseMemoryOps(raw)
    if (ops.length > 0) {
      const result = applyMemoryOps(deps.dataRoot, ops)
      if (result.needsConsolidate) {
        state.needsConsolidate = true
      }
      state.lastCorrectionSaveTurn = turn
      return
    }

    // Empty ops: ONE compact failure entry, not a full-dump prefix.
    const compact = `Correction: ${snippet.slice(0, 120)}`
    const scan = scanMemoryContent(compact)
    if (scan.ok) {
      const entryResult = addMemoryEntry(deps.dataRoot, 'failure', compact, {
        metadata: { created: new Date().toISOString() },
      })
      if (entryResult.ok && entryResult.added) {
        upsertMemory(deps.dataRoot, { target: 'failure', content: entryResult.entry, category: 'correction' })
      }
      if (!entryResult.ok && entryResult.needsConsolidate) {
        state.needsConsolidate = true
      }
    }
    state.lastCorrectionSaveTurn = turn
  } catch (err) {
    // Restore the drained corrections so a failed LLM call does not drop
    // the queue; the next eligible drain will retry them.
    state.pendingCorrections = corrections.concat(state.pendingCorrections)
    console.warn('[memoryLearn] correction drain failed:', err instanceof Error ? err.message : String(err))
  }
}

/**
 * Called after assistant turn completes.
 * 1. Increments assistant-turn counter.
 * 2. Drains pending corrections via LLM (rate-limited, fail-soft).
 * 3. Fires background review every N assistant turns.
 */
export function onAssistantTurnEnd(
  deps: MemoryLearnDeps,
  messagesSnippet: string,
): void {
  const state = getLearnState(deps.sessionId)
  state.assistantTurns++

  // ── Drain pending corrections (LLM path; never raw-dumps) ──
  void drainCorrections(deps)

  // ── Background review every N assistant turns ──
  maybeBackgroundReview(deps, { turn: state.assistantTurns, messagesSnippet }, capabilityEnabled(deps.dataRoot, 'selfImprove'))
}

/**
 * Called at end of run.
 * 1. Drains pending corrections via LLM (forced at run end, fail-soft).
 * 2. Flushes memories (gated by DEFAULT_FLUSH_MIN_TURNS).
 * 3. Maybe consolidates (char overage, flag, or entry-count cap).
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
 * Call this from rpcHost attachAndRun finally BEFORE terminateIo so the
 * completeSimple side-channel is not killed mid-flight.
 */
export async function runEndLearn(
  deps: MemoryLearnDeps,
  snippets: string,
): Promise<void> {
  // 1. Drain pending corrections (LLM path, forced at run end, best-effort)
  await drainCorrections(deps, true)

  // 2. Flush memories (awaited — skipped when run is too short)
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
  learnSessions.delete(deps.sessionId)
}

/**
 * Reset learn state for one session (start of run / tests).
 */
export function resetMemoryLearn(sessionId: string): void {
  learnSessions.set(sessionId, emptyLearnState())
}

/**
 * Get current assistant turn count for a session.
 */
export function getTurnCount(sessionId: string): number {
  return getLearnState(sessionId).assistantTurns
}

/**
 * Get pending corrections since last drain for a session.
 */
export function drainPendingCorrections(sessionId: string): CorrectionMatch[] {
  const state = getLearnState(sessionId)
  const drained = state.pendingCorrections.slice()
  state.pendingCorrections = []
  return drained
}
