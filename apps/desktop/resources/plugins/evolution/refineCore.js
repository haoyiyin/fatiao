// refineCore — pack-owned port of src/main/agent/harness/refineCore.ts.
// Pure refinement pipeline (parse → validate → apply → rollback). No I/O, no LLM.

import { skillDirName, splitDocFrontmatter } from './evolutionStore.js'

export const TRUNCATED_JSON_ERROR = 'TRUNCATED_JSON_ERROR'

export const REFINEMENT_MAX_OUTPUT_TOKENS = 32000
export const AUTO_REFINE_MAX_OUTPUT_TOKENS = 4096

// Source of truth: `FACTORY_SKILLS` in apps/desktop/src/main/skillsStore.ts.
// This pack is plain ESM and cannot import the host's TS module, so the list is
// a snapshot kept equal by refineCore.selfcheck.mjs (it fails the build when
// either side drifts).
const FACTORY_SLUGS = new Set([
  'caveman',
  'ponytail',
  // work
  'fatiao-docs',
  'fatiao-sheets',
  // slides: the open-slide workspace skill (renamed from the retired `open-slide` slug)
  'fatiao-slides',
  'pdf',
  'ocr-and-documents',
  'document-to-action-items',
  'meeting-action-items',
  'weekly-review-planning',
  'maps',
  'himalaya',
  'email-inbox-triage',
  'agent-browser',
  'plugin-authoring',
  'write-a-skill',
  // publish — ship the deployed artifact (bundled with the cf-publish plugin)
  'cloudflare-deploy',
  // research
  'grounded-citations',
  'llm-wiki',
  // web fetch/crawl via the crawl4ai library (bundled skill; the heavy crawl4ai plugin is workshop-only)
  'crawl4ai',
  // keyless multi-engine search + clean-Markdown reader (hec-ovi/websearch-skill, MIT)
  'web-search',
  // creative
  'frontend-design',
  'html-promo-assets',
  'easy-subtitle',
  'youtube-content',
  'architecture-diagram',
  'claude-design',
  'design-md',
  'excalidraw',
  'humanizer',
  'manim-video',
  'p5js',
  'popular-web-designs',
  'pretext',
  'sketch',
])

/**
 * Factory protection must survive id variants: the evolution mirror dir is
 * derived with `skillDirName` ("Fatiao-Docs" / "FATIAO-DOCS" / "fatiao_docs"
 * all materialize as `fatiao-docs`), so normalize before comparing.
 */
function isFactorySlug(id) {
  if (typeof id !== 'string' || !id.trim()) return false
  try {
    return FACTORY_SLUGS.has(skillDirName(id))
  } catch {
    return false
  }
}

/** `name:` from a SKILL.md-style frontmatter block (skills load by that name). */
function frontmatterName(content) {
  if (typeof content !== 'string') return null
  // Must use the SAME tolerant parser the materializer uses (buildEvolutionSkillDoc ->
  // splitDocFrontmatter). A stricter regex here is a bypass, not a filter: BOM, a leading
  // space or a tab before `name:` all materialize into a real `name: <factory slug>` that pi
  // then loads, so the guard has to read the doc exactly the way the writer will.
  const name = splitDocFrontmatter(content).keys.get('name')
  return name ? name.trim() || null : null
}

/** Find the first `{` … last `}` slice and JSON.parse it; tolerate fences/wrappers. */
export function extractJsonObject(text) {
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
export function isIncompleteJson(text) {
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

export function parseProposal(text, stopReason) {
  if (stopReason === 'length') return { ok: false, error: TRUNCATED_JSON_ERROR }

  const value = extractJsonObject(text)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, error: 'INVALID_JSON' }
  }

  const record = value
  if (!Array.isArray(record.edits)) {
    return { ok: false, error: 'MISSING_EDITS' }
  }

  const proposal = {
    summary: typeof record.summary === 'string' ? record.summary : '',
    rationale: typeof record.rationale === 'string' ? record.rationale : '',
    expectedOutcome: typeof record.expectedOutcome === 'string' ? record.expectedOutcome : '',
    edits: record.edits
      .filter((edit) => typeof edit === 'object' && edit !== null)
      .map((edit) => ({
        action: edit.action,
        kind: edit.kind,
        id: typeof edit.id === 'string' ? edit.id : '',
        title: typeof edit.title === 'string' ? edit.title : undefined,
        content: typeof edit.content === 'string' ? edit.content : undefined,
        path: typeof edit.path === 'string' ? edit.path : undefined,
        reason: typeof edit.reason === 'string' ? edit.reason : undefined,
        target: typeof edit.target === 'string' ? edit.target : undefined,
        old_text: typeof edit.old_text === 'string' ? edit.old_text : undefined,
      })),
  }

  return { ok: true, proposal }
}

export function validateEdit(edit, state) {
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
  if (edit.kind === 'skill' && (isFactorySlug(edit.id) || isFactorySlug(frontmatterName(edit.content)))) {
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

function slugifyTitle(title) {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
  return slug || `entry_${Date.now()}`
}

export function toMemoryOps(edits) {
  const ops = []
  for (const e of edits) {
    if (e.kind !== 'memory') continue
    if (e.action === 'create') {
      ops.push({ action: 'add', target: e.target, content: e.content })
    } else if (e.action === 'update') {
      ops.push({ action: 'replace', target: e.target, old_text: e.old_text, content: e.content })
    } else {
      ops.push({ action: 'remove', target: e.target, old_text: e.old_text })
    }
  }
  return ops
}

export function applyRefinementProposal(proposal, baseline, state) {
  const next = structuredClone(state)
  const applied = []
  const memoryOps = []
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
      if (isFactorySlug(entryId)) {
        applied.push({ edit, applied: false, error: 'FACTORY_SLUG_REJECTED' })
        return
      }
      const entry = {
        id: entryId,
        kind: edit.kind,
        title: edit.title ?? entryId,
        content: edit.content ?? '',
        path:
          edit.path ??
          (edit.kind === 'skill' ? entryId : edit.kind === 'prompt' ? 'behavior' : (edit.title ?? entryId)),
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
    const after = {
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
export function rollbackProposal(_snapshot, applied, current) {
  const next = structuredClone(current)
  const rolledBack = []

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
- skill: a markdown SKILL.md under agent/skills/<slug>, with YAML frontmatter (name, description) and a markdown body describing when to use it and how.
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
