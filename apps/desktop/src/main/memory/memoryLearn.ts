// Memory auto-learn loop: correction detect, background review, flush, consolidate.
// Host-owned port of resources/plugins/memory/memoryLearn.js.
// The caller injects the LLM call (`completeSimple`) and the optional
// cross-pack `refineOnce` seam (`hostCall`).

import { scanMemoryContent } from './contentScanner.js'
import { detectCorrection, type CorrectionMatch } from './correctionDetect.js'
import {
  addMemoryEntry,
  removeMemoryEntry,
  replaceMemoryEntry,
  findEntriesBySubstring,
  listMemoryEntries,
  rewriteMemoryTarget,
  charLimitFor,
  totalCharsForTarget,
  atomicWriteTarget,
  parseEntries,
  type MemoryTarget,
} from './memoryStore.js'
import { upsertMemory, deleteMemory } from './memoryIndex.js'
import { openMemoryDb } from './memoryDb.js'
import { ensureSessionIndex } from './sessionIndex.js'
import { createHash } from 'node:crypto'
import { readFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isBusyAfterRetry } from './llmQueue.js'

export const DEFAULT_REVIEW_INTERVAL = 10
export const DEFAULT_FLUSH_MIN_TURNS = 6
export const DEFAULT_CONSOLIDATE_ENTRY_CAP = 80
const AUTO_REFINE_TRAJECTORY_CAP = 6000

export interface MemoryOp {
  action: 'add' | 'replace' | 'remove'
  target: MemoryTarget
  content?: string
  old_text?: string
  category?: string
  failure_reason?: string
}

export interface LearnDeps {
  sessionId: string
  dataDir: string
  dataRoot: string
  botId?: string
  sessionRoot?: string
  completeSimple: (prompt: string) => Promise<string>
  signal?: AbortSignal
  hostCall?: (name: string, args: unknown) => unknown
}

export interface LearnState {
  pendingCorrections: CorrectionMatch[]
  assistantTurns: number
  lastCorrectionSaveTurn: number | null
  needsConsolidate: boolean
}

// deps = { sessionId, dataDir, dataRoot, botId?, sessionRoot?, completeSimple(prompt)->Promise<string>, signal? }
// `dataDir` is the owning bot's memory partition and `sessionRoot` the root its
// sessions hang under (#250); `dataRoot` stays the install root.

const learnSessions = new Map<string, LearnState>()

function emptyLearnState(): LearnState {
  return {
    pendingCorrections: [],
    assistantTurns: 0,
    lastCorrectionSaveTurn: null,
    needsConsolidate: false,
  }
}

function getLearnState(sessionId: string): LearnState {
  let s = learnSessions.get(sessionId)
  if (!s) {
    s = emptyLearnState()
    learnSessions.set(sessionId, s)
  }
  return s
}

// ── Parse memory ops ───────────────────────────────────────────────

function isValidOp(o: unknown): o is MemoryOp {
  if (!o || typeof o !== 'object') return false
  const rec = o as Record<string, unknown>
  const action = rec.action
  if (action !== 'add' && action !== 'replace' && action !== 'remove') return false
  const target = rec.target
  if (typeof target !== 'string' || !['user', 'memory', 'failure'].includes(target)) return false
  if (action === 'add' && typeof rec.content !== 'string') return false
  if (action === 'remove' && typeof rec.old_text !== 'string') return false
  if (action === 'replace' && (typeof rec.old_text !== 'string' || typeof rec.content !== 'string')) return false
  return true
}

export function parseMemoryOps(text: string): MemoryOp[] {
  if (!text || !text.trim()) return []

  let body = text.trim()

  if (/^(nothing to save\.?|nothing worth saving\.?|no ops?\.?|none\.?)$/i.test(body)) return []

  const fenceMatch = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fenceMatch) {
    body = fenceMatch[1].trim()
  }

  try {
    const parsed: unknown = JSON.parse(body)
    if (Array.isArray(parsed)) return parsed.filter(isValidOp)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const envelopeOps = (parsed as Record<string, unknown>).operations
      if (Array.isArray(envelopeOps)) return envelopeOps.filter(isValidOp)
    }
  } catch {
    // fall through to substring extraction
  }

  const arrayStart = body.indexOf('[')
  const arrayEnd = body.lastIndexOf(']')
  if (arrayStart >= 0 && arrayEnd > arrayStart) {
    try {
      const arr: unknown = JSON.parse(body.slice(arrayStart, arrayEnd + 1))
      if (Array.isArray(arr)) {
        return arr.filter(isValidOp)
      }
    } catch {
      // fall through to line-by-line
    }
  }

  const opsKey = body.indexOf('"operations"')
  if (opsKey >= 0) {
    const afterKey = body.slice(opsKey)
    const match = afterKey.match(/"operations"\s*:\s*(\[[\s\S]*?\]|\{[\s\S]*?\})/)
    if (match) {
      try {
        const arr: unknown = JSON.parse(match[1])
        if (Array.isArray(arr)) return arr.filter(isValidOp)
      } catch {
        // fall through
      }
    }
  }

  const objStart = body.indexOf('{')
  const objEnd = body.lastIndexOf('}')
  if (objStart >= 0 && objEnd > objStart) {
    try {
      const obj: unknown = JSON.parse(body.slice(objStart, objEnd + 1))
      if (isValidOp(obj)) return [obj]
    } catch {
      // fall through
    }
  }

  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  const ops: MemoryOp[] = []
  for (const line of lines) {
    if (line.startsWith('{') && line.endsWith('}')) {
      try {
        const obj: unknown = JSON.parse(line)
        if (isValidOp(obj)) ops.push(obj)
      } catch {
        // skip bad lines
      }
    }
  }
  return ops
}

// ── Apply memory ops ───────────────────────────────────────────────

export interface ApplyMemoryOpsResult {
  applied: number
  skipped: number
  errors: string[]
  needsConsolidate: boolean
}

export function applyMemoryOps(dataDir: string, ops: MemoryOp[]): ApplyMemoryOpsResult {
  const result: ApplyMemoryOpsResult = { applied: 0, skipped: 0, errors: [], needsConsolidate: false }

  for (const op of ops) {
    try {
      if (op.action === 'add') {
        const content = op.content ?? ''
        const scan = scanMemoryContent(content)
        if (!scan.ok) {
          result.skipped++
          result.errors.push(`add blocked: ${scan.reason}`)
          continue
        }

        const entryResult = addMemoryEntry(dataDir, op.target, content, {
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
          result.applied++
          continue
        }

        upsertMemory(dataDir, {
          target: op.target,
          content: entryResult.entry ?? content,
          category: op.category,
        })
        result.applied++
      } else if (op.action === 'replace') {
        const content = op.content ?? ''
        const scan = scanMemoryContent(content)
        if (!scan.ok) {
          result.skipped++
          result.errors.push(`replace blocked: ${scan.reason}`)
          continue
        }

        const replaceMatches = findEntriesBySubstring(dataDir, op.target, op.old_text ?? '')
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
        replaceMemoryEntry(dataDir, op.target, match.raw, content)

        deleteMemory(dataDir, { target: op.target, content: match.raw })
        upsertMemory(dataDir, { target: op.target, content })
        result.applied++
      } else if (op.action === 'remove') {
        const removeMatches = findEntriesBySubstring(dataDir, op.target, op.old_text ?? '')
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
        removeMemoryEntry(dataDir, op.target, removeMatch.raw)

        deleteMemory(dataDir, { target: op.target, content: removeMatch.raw })
        result.applied++
      }
    } catch (err) {
      result.skipped++
      result.errors.push(err instanceof Error ? err.message : String(err))
    }
  }

  return result
}

// ── MemoryOpsExecutor (markdown + FTS single SoR) ──────────────────

const MEMORY_TARGET_FILE: Record<MemoryTarget, string> = { user: 'USER.md', memory: 'MEMORY.md', failure: 'failures.md' }

export function memoryFilePath(dataDir: string, target: string): string {
  return join(dataDir, MEMORY_TARGET_FILE[target as MemoryTarget])
}

export async function restoreMemoryTargetFile(dataDir: string, target: string, content: string): Promise<void> {
  mkdirSync(dataDir, { recursive: true })
  atomicWriteTarget(memoryFilePath(dataDir, target), target, content)
}

export async function rescanMemoryTarget(dataDir: string, target: string): Promise<void> {
  const db = openMemoryDb(dataDir)
  if (!db) return
  try {
    db.prepare('DELETE FROM memories WHERE target = ?').run(target)
    db.prepare('DELETE FROM memory_fts WHERE target = ?').run(target)

    const file = memoryFilePath(dataDir, target)
    if (!existsSync(file)) return
    for (const entry of parseEntries(readFileSync(file, 'utf8'))) {
      upsertMemory(dataDir, { target, content: entry })
    }
  } catch {
    // soft-fail — index rebuild is best-effort; markdown remains source of truth
  }
}

function sha256HexLocal(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export interface MemoryExecutorFileSnapshot {
  preContent: string
  preHash: string
  postHash: string
}

export interface MemoryOpsExecutor {
  readTarget(target: string): Promise<string>
  execute(ops: MemoryOp[]): Promise<{
    ok: boolean
    applied: string[]
    errors: string[]
    files: Record<string, MemoryExecutorFileSnapshot>
  }>
  restore(files: Record<string, { preContent: string }>): Promise<void>
}

export function createMemoryOpsExecutor(dataDir: string): MemoryOpsExecutor {
  async function readTarget(target: string): Promise<string> {
    const file = memoryFilePath(dataDir, target)
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8')
  }

  return {
    async readTarget(target: string) {
      return readTarget(target)
    },
    async execute(ops: MemoryOp[]) {
      const files: Record<string, MemoryExecutorFileSnapshot> = {}
      const applied: string[] = []
      const errors: string[] = []

      const touched = [...new Set(ops.map((o) => o.target))]
      for (const target of touched) {
        const preContent = await readTarget(target)
        files[target] = { preContent, preHash: sha256HexLocal(preContent), postHash: '' }
      }

      for (const op of ops) {
        const res = applyMemoryOps(dataDir, [op])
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
    async restore(files: Record<string, { preContent: string }>) {
      for (const [target, f] of Object.entries(files)) {
        await restoreMemoryTargetFile(dataDir, target, f.preContent)
        await rescanMemoryTarget(dataDir, target)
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

/**
 * If turn % N === 0, fire-and-forget an LLM review that may add memory entries.
 * Fail-soft. The same N-turn point fires the auto-refine seam (`refineOnce`).
 */
export function maybeBackgroundReview(deps: LearnDeps, opts: { turn: number; messagesSnippet: string }): void {
  const { turn, messagesSnippet } = opts
  if (turn % DEFAULT_REVIEW_INTERVAL !== 0) return
  if (!messagesSnippet || !messagesSnippet.trim()) return
  if (deps.signal?.aborted) return

  fireAutoRefine(deps, messagesSnippet)

  void (async () => {
    try {
      const prompt = reviewPrompt(messagesSnippet)
      const raw = await deps.completeSimple(prompt)
      const ops = parseMemoryOps(raw)
      if (ops.length > 0) {
        applyMemoryOps(deps.dataDir, ops)
      }
    } catch (err) {
      console.warn('[memoryLearn] background review failed:', err instanceof Error ? err.message : String(err))
    }
  })()
}

/**
 * Fire-and-forget cross-pack auto-refine seam. Never throws, never awaited.
 */
function fireAutoRefine(deps: LearnDeps, trajectory: string): void {
  try {
    const p = deps.hostCall?.('refineOnce', {
      op: 'run',
      trajectory: trajectory.slice(0, AUTO_REFINE_TRAJECTORY_CAP),
      trigger: 'auto-refine',
    })
    if (p && typeof (p as Promise<unknown>).then === 'function') {
      ;(p as Promise<unknown>).catch((err) => {
        if (isBusyAfterRetry(err)) {
          console.warn('[memoryLearn] auto-refine skipped: host LLM port busy after retry')
        }
      })
    }
  } catch {
    /* best-effort seam */
  }
}

// ── End-of-run flush ───────────────────────────────────────────────

export function flushMemories(deps: LearnDeps, opts: { messagesSnippet: string }): void {
  void flushMemoriesAsync(deps, opts)
}

export async function flushMemoriesAsync(deps: LearnDeps, opts: { messagesSnippet: string }): Promise<void> {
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
      const result = applyMemoryOps(deps.dataDir, ops)
      if (result.needsConsolidate) {
        state.needsConsolidate = true
      }
    }
  } catch (err) {
    console.warn('[memoryLearn] flush failed:', err instanceof Error ? err.message : String(err))
  }
}

// ── Consolidation ──────────────────────────────────────────────────

interface ConsolidatedEntry {
  target: MemoryTarget
  content: string
  category?: string
}

function isValidConsolidated(o: unknown): o is ConsolidatedEntry {
  if (!o || typeof o !== 'object') return false
  const rec = o as Record<string, unknown>
  if (typeof rec.target !== 'string' || !['user', 'memory', 'failure'].includes(rec.target)) return false
  if (typeof rec.content !== 'string' || !rec.content.trim()) return false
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
      const arr: unknown = JSON.parse(body.slice(arrayStart, arrayEnd + 1))
      if (Array.isArray(arr)) return arr.filter(isValidConsolidated)
    } catch {
      // fall through
    }
  }

  return []
}

export interface ConsolidateResult {
  consolidated: boolean
  entriesBefore: number
  entriesAfter: number
  error?: string
}

export async function maybeConsolidate(deps: LearnDeps): Promise<ConsolidateResult> {
  try {
    const { entries, counts } = listMemoryEntries(deps.dataDir)
    const total = counts.user + counts.memory + counts.failure

    const charOver = ['user', 'memory', 'failure'].some(
      (target) => totalCharsForTarget(deps.dataDir, target) > charLimitFor(target),
    )
    const state = getLearnState(deps.sessionId)
    if (total <= DEFAULT_CONSOLIDATE_ENTRY_CAP && !charOver && !state.needsConsolidate) {
      return { consolidated: false, entriesBefore: total, entriesAfter: total }
    }

    const previews = entries.map((e) => `[${e.target}] ${e.preview}`)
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

    const minKeep = Math.max(1, Math.floor(total * 0.3))
    if (consolidated.length < minKeep) {
      return {
        consolidated: false,
        entriesBefore: total,
        entriesAfter: total,
        error: `LLM returned too few entries: ${consolidated.length} < ${minKeep} (minimum safe)`,
      }
    }

    const byTarget = new Map<string, { content: string; category?: string }[]>()
    for (const item of consolidated) {
      const scan = scanMemoryContent(item.content)
      if (!scan.ok) continue
      const list = byTarget.get(item.target) || []
      list.push({ content: item.content.trim(), category: item.category })
      byTarget.set(item.target, list)
    }

    let totalWritten = 0

    for (const [target, newEntries] of byTarget) {
      const existingForTarget = entries.filter((e) => e.target === target)
      const oldCount = existingForTarget.length

      const targetMinKeep = Math.max(1, Math.floor(oldCount * 0.3))
      if (newEntries.length < targetMinKeep && oldCount > 0) {
        console.warn(
          `[memoryLearn] consolidate: skipping target ${target} — ` +
            `consolidated ${newEntries.length} entries < ${targetMinKeep} minimum safe out of ${oldCount} existing`,
        )
        continue
      }

      const safe = newEntries.filter((e) => scanMemoryContent(e.content).ok)
      if (safe.length === 0) continue

      const now = new Date().toISOString()
      const entryStrings = safe.map((e) => `${e.content.trim()} <!-- created=${now} -->`)

      rewriteMemoryTarget(deps.dataDir, target, entryStrings)

      try {
        for (const old of existingForTarget) {
          try {
            deleteMemory(deps.dataDir, { target: old.target, content: old.content })
          } catch {
            /* best-effort per old row */
          }
        }
        for (let i = 0; i < safe.length; i++) {
          try {
            upsertMemory(deps.dataDir, { target, content: safe[i].content, category: safe[i].category })
          } catch {
            /* best-effort per new row */
          }
        }
      } catch {
        // FTS rebuild is best-effort; file is already consistent
      }

      totalWritten += safe.length
    }

    getLearnState(deps.sessionId).needsConsolidate = false
    return { consolidated: true, entriesBefore: total, entriesAfter: totalWritten }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.warn('[memoryLearn] consolidate failed:', msg)
    return { consolidated: false, entriesBefore: 0, entriesAfter: 0, error: msg }
  }
}

// ── Hooks ──────────────────────────────────────────────────────────

export function onUserMessage(sessionId: string, text: string): CorrectionMatch | null {
  const match = detectCorrection(text)
  if (match) {
    getLearnState(sessionId).pendingCorrections.push(match)
  }
  return match
}

async function drainCorrections(deps: LearnDeps, force = false): Promise<void> {
  const state = getLearnState(deps.sessionId)
  if (state.pendingCorrections.length === 0) return

  const turn = state.assistantTurns
  const canSave = force || state.lastCorrectionSaveTurn === null || turn - state.lastCorrectionSaveTurn >= 3
  if (!canSave) return

  const corrections = drainPendingCorrections(deps.sessionId)
  if (corrections.length === 0) return

  try {
    const snippet = corrections.map((c) => c.snippet).join('\n').slice(0, 4000)

    let snapshot = ''
    try {
      const { entries } = listMemoryEntries(deps.dataDir)
      const previews = entries.map((e) => `[${e.target}] ${e.preview}`).slice(0, 20)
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
      const result = applyMemoryOps(deps.dataDir, ops)
      if (result.needsConsolidate) {
        state.needsConsolidate = true
      }
      state.lastCorrectionSaveTurn = turn
      return
    }

    const compact = `Correction: ${snippet.slice(0, 120)}`
    const scan = scanMemoryContent(compact)
    if (scan.ok) {
      const entryResult = addMemoryEntry(deps.dataDir, 'failure', compact, {
        metadata: { created: new Date().toISOString() },
      })
      if (entryResult.ok && entryResult.added) {
        upsertMemory(deps.dataDir, { target: 'failure', content: entryResult.entry ?? compact, category: 'correction' })
      }
      if (!entryResult.ok && entryResult.needsConsolidate) {
        state.needsConsolidate = true
      }
    }
    state.lastCorrectionSaveTurn = turn
  } catch (err) {
    state.pendingCorrections = corrections.concat(state.pendingCorrections)
    console.warn('[memoryLearn] correction drain failed:', err instanceof Error ? err.message : String(err))
  }
}

export function onAssistantTurnEnd(deps: LearnDeps, messagesSnippet: string): void {
  const state = getLearnState(deps.sessionId)
  state.assistantTurns++

  void drainCorrections(deps)

  maybeBackgroundReview(deps, { turn: state.assistantTurns, messagesSnippet })
}

export function onRunEnd(deps: LearnDeps, snippets: string): void {
  void runEndLearn(deps, snippets)
}

export async function runEndLearn(deps: LearnDeps, snippets: string): Promise<void> {
  await drainCorrections(deps, true)

  await flushMemoriesAsync(deps, { messagesSnippet: snippets })

  try {
    await maybeConsolidate(deps)
  } catch (err) {
    console.warn('[memoryLearn] consolidate in runEndLearn failed:', err instanceof Error ? err.message : String(err))
  }

  try {
    ensureSessionIndex(deps.sessionRoot ?? deps.dataRoot, deps.dataDir, { force: true })
  } catch {
    // best-effort
  }
  learnSessions.delete(deps.sessionId)
}

export function resetMemoryLearn(sessionId: string): void {
  learnSessions.set(sessionId, emptyLearnState())
}

export function getTurnCount(sessionId: string): number {
  return getLearnState(sessionId).assistantTurns
}

export function drainPendingCorrections(sessionId: string): CorrectionMatch[] {
  const state = getLearnState(sessionId)
  const drained = state.pendingCorrections.slice()
  state.pendingCorrections = []
  return drained
}
