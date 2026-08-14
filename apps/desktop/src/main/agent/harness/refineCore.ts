/**
 * refineCore: pure refinement pipeline (parse → validate → apply → rollback).
 *
 * No LLM calls, no I/O. Only a type-only import from harnessStore (erased by
 * Node typeless ESM), so refineCore.selfcheck.mjs can import this module
 * directly on host node — same trick as harnessOps.ts.
 */
import type { HarnessEntry, HarnessState } from './harnessStore'

export interface RefineEdit {
  action: 'create' | 'update' | 'delete'
  kind: 'prompt' | 'skill' | 'subagent' | 'memory'
  id: string
  title?: string
  content?: string
  path?: string
  reason?: string
  target?: 'user' | 'memory' | 'failure'
  old_text?: string
}

export interface RefineProposal {
  summary: string
  rationale: string
  expectedOutcome: string
  edits: RefineEdit[]
}

export interface EditValidation {
  ok: boolean
  error?: string
}

export interface AppliedEdit {
  edit: RefineEdit
  applied: boolean
  error?: string
  before?: HarnessEntry | null
  after?: HarnessEntry | null
}

export const TRUNCATED_JSON_ERROR = 'TRUNCATED_JSON_ERROR'

export const REFINEMENT_MAX_OUTPUT_TOKENS = 32000
export const AUTO_REFINE_MAX_OUTPUT_TOKENS = 4096

// source of truth: skillsStore.ts FACTORY_SKILLS. A runtime value import from
// skillsStore would break plain-node typeless ESM (extensionless relative
// import), so the slug list is copied here.
const FACTORY_SLUGS = new Set<string>([
  'write-a-skill',
  'docx',
  'pdf',
  'pptx',
  'xlsx',
  'powerpoint',
  'nano-pdf',
  'ocr-and-documents',
  'smart-ocr',
  'document-to-action-items',
  'meeting-action-items',
  'teams-meeting-pipeline',
  'weekly-review-planning',
  'product-price-monitor',
  'maps',
  'himalaya',
  'email-inbox-triage',
  'agent-browser',
  'instant-site',
  'blogwatcher',
  'competitor-news-monitor',
  'grounded-citations',
  'llm-wiki',
  'research-paper-writing',
  'frontend-design',
  'easy-subtitle',
  'qwen3-tts-voice-clone',
  'youtube-content',
  'architecture-diagram',
  'ascii-art',
  'ascii-video',
  'baoyu-infographic',
  'claude-design',
  'comfyui',
  'design-md',
  'excalidraw',
  'humanizer',
  'manim-video',
  'p5js',
  'popular-web-designs',
  'pretext',
  'sketch',
  'songwriting-and-ai-music',
])

/** Find the first `{` … last `}` slice and JSON.parse it; tolerate fences/wrappers. */
export function extractJsonObject(text: string): object | null {
  const trimmed = text.trim()

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return null
    }
  }

  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/)
  if (fenced) {
    try {
      return JSON.parse(fenced[1].trim())
    } catch {
      // fall through to brace slicing
    }
  }

  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start !== -1 && end > start) {
    try {
      return JSON.parse(trimmed.slice(start, end + 1))
    } catch {
      return null
    }
  }

  return null
}

/** Cheap heuristic: parse success → complete; otherwise check brace/bracket imbalance. */
export function isIncompleteJson(text: string): boolean {
  try {
    JSON.parse(text)
    return false
  } catch {
    // continue to balance scan
  }

  let depth = 0
  let inString = false
  let escaped = false
  for (const char of text) {
    if (escaped) {
      escaped = false
      continue
    }
    if (inString) {
      if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') inString = true
    else if (char === '{' || char === '[') depth++
    else if (char === '}' || char === ']') depth--
  }
  return inString || depth > 0
}

export function parseProposal(
  text: string,
  stopReason?: string,
): { ok: true; proposal: RefineProposal } | { ok: false; error: string } {
  if (stopReason === 'length') return { ok: false, error: TRUNCATED_JSON_ERROR }

  const value = extractJsonObject(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'INVALID_JSON' }
  }

  const record = value as Record<string, unknown>
  if (!Array.isArray(record.edits)) {
    return { ok: false, error: 'MISSING_EDITS' }
  }

  const proposal: RefineProposal = {
    summary: typeof record.summary === 'string' ? record.summary : '',
    rationale: typeof record.rationale === 'string' ? record.rationale : '',
    expectedOutcome: typeof record.expectedOutcome === 'string' ? record.expectedOutcome : '',
    edits: (record.edits as unknown[])
      .filter((edit): edit is Record<string, unknown> => typeof edit === 'object' && edit !== null)
      .map((edit) => ({
        action: edit.action as RefineEdit['action'],
        kind: edit.kind as RefineEdit['kind'],
        id: typeof edit.id === 'string' ? edit.id : '',
        title: typeof edit.title === 'string' ? edit.title : undefined,
        content: typeof edit.content === 'string' ? edit.content : undefined,
        path: typeof edit.path === 'string' ? edit.path : undefined,
        reason: typeof edit.reason === 'string' ? edit.reason : undefined,
        target: typeof edit.target === 'string' ? (edit.target as RefineEdit['target']) : undefined,
        old_text: typeof edit.old_text === 'string' ? edit.old_text : undefined,
      })),
  }

  return { ok: true, proposal }
}

export function validateEdit(edit: RefineEdit, state: HarnessState): EditValidation {
  if (!['create', 'update', 'delete'].includes(edit.action)) {
    return { ok: false, error: 'UNSUPPORTED_ACTION' }
  }
  if (!['prompt', 'skill', 'subagent', 'memory'].includes(edit.kind)) {
    return { ok: false, error: 'UNSUPPORTED_KIND' }
  }
  if (edit.kind === 'memory') {
    if (!['user', 'memory', 'failure'].includes(edit.target ?? '')) {
      return { ok: false, error: 'MEMORY_TARGET_INVALID' }
    }
    if (edit.action === 'create') {
      if (!(edit.content ?? '').trim()) return { ok: false, error: 'MEMORY_CONTENT_REQUIRED' }
    } else if (!(edit.old_text ?? '').trim()) {
      return { ok: false, error: 'MEMORY_OLD_TEXT_REQUIRED' }
    }
    return { ok: true }
  }
  if (edit.kind === 'prompt' && edit.id === 'base_system_prompt') {
    return { ok: false, error: 'BASE_SYSTEM_PROMPT_IMMUTABLE' }
  }
  if (edit.kind === 'skill' && FACTORY_SLUGS.has(edit.id)) {
    return { ok: false, error: 'FACTORY_SLUG_REJECTED' }
  }

  const existing = state.entries[edit.kind][edit.id]
  if (edit.action === 'create') {
    if (existing) return { ok: false, error: 'ENTRY_EXISTS' }
  } else if (!existing) {
    return { ok: false, error: 'ENTRY_NOT_FOUND' }
  }
  return { ok: true }
}

const MAX_EDITS = 4
const MAX_SKILL_EDITS = 1

export interface MemoryOp {
  action: 'add' | 'replace' | 'remove'
  target: 'user' | 'memory' | 'failure'
  content?: string
  old_text?: string
}

function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  return slug || `entry_${Date.now()}`
}

export function toMemoryOps(edits: RefineEdit[]): MemoryOp[] {
  const ops: MemoryOp[] = []
  for (const e of edits) {
    if (e.kind !== 'memory') continue
    if (e.action === 'create') {
      ops.push({ action: 'add', target: e.target!, content: e.content })
    } else if (e.action === 'update') {
      ops.push({ action: 'replace', target: e.target!, old_text: e.old_text, content: e.content })
    } else {
      ops.push({ action: 'remove', target: e.target!, old_text: e.old_text })
    }
  }
  return ops
}

export function applyRefinementProposal(
  proposal: RefineProposal,
  baseline: HarnessState,
  state: HarnessState,
): { state: HarnessState; applied: AppliedEdit[]; baselineConflict: boolean; memoryOps: MemoryOp[] } {
  const next = structuredClone(state)
  const applied: AppliedEdit[] = []
  const memoryOps: MemoryOp[] = []
  let baselineConflict = false
  let skillEdits = 0

  proposal.edits.forEach((edit, index) => {
    if (index >= MAX_EDITS || (edit.kind === 'skill' && skillEdits >= MAX_SKILL_EDITS)) {
      applied.push({ edit, applied: false, error: 'EDIT_CAP_EXCEEDED' })
      return
    }
    if (edit.kind === 'skill') skillEdits++

    if (edit.kind === 'memory') {
      // validated earlier by caller; no conflict/apply logic, just collect
      memoryOps.push(...toMemoryOps([edit]))
      return
    }

    const validation = validateEdit(edit, state)
    if (!validation.ok) {
      applied.push({ edit, applied: false, error: validation.error })
      return
    }

    const baselineEntry = baseline.entries[edit.kind][edit.id] ?? null
    const currentEntry = state.entries[edit.kind][edit.id] ?? null
    if (JSON.stringify(baselineEntry) !== JSON.stringify(currentEntry)) {
      applied.push({ edit, applied: false, error: 'ENTRY_CHANGED_DURING_PLANNING' })
      baselineConflict = true
      return
    }

    const now = new Date().toISOString()

    if (edit.action === 'create') {
      const entryId = edit.id && edit.id.trim() ? edit.id.trim() : slugifyTitle(edit.title ?? '')
      // Derived-slug collision: check the ACCUMULATING state (next), not just
      // baseline — two creates with the same title in one proposal must not
      // silently collapse; never overwrite an existing entry.
      if (next.entries[edit.kind][entryId]) {
        applied.push({ edit, applied: false, error: `ENTRY_EXISTS:${entryId}` })
        baselineConflict = true
        return
      }
      // Derived slug must not collide with factory/system skill slugs.
      if (FACTORY_SLUGS.has(entryId)) {
        applied.push({ edit, applied: false, error: 'FACTORY_SLUG_REJECTED' })
        return
      }
      const entry: HarnessEntry = {
        id: entryId,
        kind: edit.kind,
        title: edit.title ?? entryId,
        content: edit.content ?? '',
        path:
          edit.path ??
          (edit.kind === 'skill' ? `custom/${entryId}` : edit.kind === 'prompt' ? 'behavior' : (edit.title ?? entryId)),
        scope: 'global',
        source: 'refine',
        created_at: now,
        updated_at: now,
        version: 1,
      }
      next.entries[edit.kind][entryId] = entry
      applied.push({ edit, applied: true, before: null, after: structuredClone(entry) })
      return
    }

    if (edit.action === 'delete') {
      const before = structuredClone(next.entries[edit.kind][edit.id])
      delete next.entries[edit.kind][edit.id]
      applied.push({ edit, applied: true, before, after: null })
      return
    }

    // update
    const before = structuredClone(next.entries[edit.kind][edit.id])
    const after: HarnessEntry = {
      ...before,
      title: edit.title ?? before.title,
      content: edit.content ?? before.content,
      path: edit.path ?? before.path,
      source: 'refine',
      updated_at: now,
      version: before.version + 1,
    }
    next.entries[edit.kind][edit.id] = after
    applied.push({ edit, applied: true, before, after: structuredClone(after) })
  })

  return { state: next, applied, baselineConflict, memoryOps }
}

/**
 * Invert applied edits. before === null means the edit created the entry, so
 * remove it; otherwise restore the recorded `before` snapshot (covers both
 * update and delete). Missing-in-current entries are skipped silently.
 */
export function rollbackProposal(
  _snapshot: HarnessState,
  applied: AppliedEdit[],
  current: HarnessState,
): { state: HarnessState; rolledBack: string[] } {
  const next = structuredClone(current)
  const rolledBack: string[] = []

  for (const a of [...applied].reverse()) {
    if (!a.applied) continue
    if (a.edit.kind === 'memory') continue // memory edits never enter `applied`
    const key = a.edit.kind
    const id = a.edit.id

    if (a.before === null || a.before === undefined) {
      // was a create → delete from current
      if (next.entries[key][id]) {
        delete next.entries[key][id]
        rolledBack.push(`${key}:${id}`)
      }
    } else {
      // update or delete → restore the pre-edit entry
      next.entries[key][id] = structuredClone(a.before)
      rolledBack.push(`${key}:${id}`)
    }
  }

  return { state: next, rolledBack }
}

export const REFINEMENT_SYSTEM_PROMPT = `You are Fatiao's /refine continual harness subsystem.

Your job is to improve the editable continual harness state from the current trajectory.
This is similar in spirit to context compaction, but instead of summarizing the
conversation you emit precise Create, Update, or Delete edits to reusable state.
The continual harness is the persistent, editable set of prompt notes, skills,
and subagent specs that lets Fatiao improve reusable behavior outside the token
history.

Continual harness components:
- prompt: supplemental prompt notes only. The base system prompt is immutable and MUST NOT be rewritten.
- skill: a markdown SKILL.md under agent/skills/custom/<slug>, with YAML frontmatter (name, description) and a markdown body describing when to use it and how.
- subagent: a reusable delegation spec entry (purpose, instructions, and when to invoke).
- memory: durable facts, decisions, failures, and preferences live in the markdown memory store; memory edits are allowed via refinement (action/target/content/old_text) with trajectory evidence.

Scope and persistence policy:
- Prefer the smallest evidence-backed edit. Repeated delegation roles become subagent specs, repeated procedures become skills, durable facts become memories, and narrow behavioral policies become prompt notes.
- Never edit source files directly. Only edit the editable harness state.
- Never create or update the prompt id "base_system_prompt".
- Every proposal must cite trajectory evidence in "rationale" and state what should improve plus how to validate it in "expectedOutcome".
- Use the current harness state and prior refinement history; if a prior refinement caused issues, roll back or replace the faulty entry.

Output JSON only with this exact shape:

{
  "summary": "one sentence",
  "rationale": "why these edits are justified by trajectory evidence",
  "expectedOutcome": "what should improve and how to validate it",
  "edits": [
    {
      "action": "create|update|delete",
      "kind": "prompt|skill|subagent|memory",
      "id": "stable id for update/delete, optional for create",
      "title": "required for create/update except delete",
      "content": "required for create/update except delete",
      "path": "optional grouping path",
      "target": "for memory: user|memory|failure",
      "old_text": "for memory update/delete: prior entry text",
      "reason": "why this edit is useful"
    }
  ]
}
Memory edits carry action/target/content/old_text; memory writes land in the markdown memory store and require trajectory evidence.`

export const AUTO_REFINE_REVIEW_SYSTEM_PROMPT = `You are Fatiao's automatic /refine review gate.

Decide whether this checkpoint should run /refine. Approve when the trajectory contains evidence useful to this session's future turns. Reject one-off noise, unsupported hypotheses, and transient tool outputs.

Return JSON only:
{
  "shouldRefine": true|false,
  "rationale": "short reason",
  "instructions": "optional concise instructions for /refine if shouldRefine is true"
}`
