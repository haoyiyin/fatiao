// ── Small-model arg repair helpers for workflow.apply ──
// Repairs: JSON-string workflow/ops, truncated/single-quoted rejections
// Never bare Zod ": Invalid input" (empty path → rewritten)

// ── Classes ──

export type ArgClass =
  | 'object'           // workflow is already an object — normal path
  | 'string_complete'  // workflow is a complete JSON string — parse then continue
  | 'string_truncated' // workflow string looks truncated (unbalanced, mid-token)
  | 'string_quoted'    // workflow string uses single quotes / non-JSON quoting
  | 'string_junk'      // workflow is a non-JSON string that isn't truncated/quoted
  | 'missing'          // workflow is undefined/null in replace mode
  | 'ops_string'       // ops is a non-parseable string (patch mode)
  | 'ops_invalid'      // ops present but not an array and not a parseable string
  | 'ok'               // everything fine (object workflow / valid ops array / no ops)

// ── Classify ──

interface ClassifyResult {
  class: ArgClass
  coercedWorkflow?: unknown
  coercedOps?: unknown[]
}

export function classifyWorkflowApplyArgs(args: {
  mode: string
  workflow?: unknown
  ops?: unknown
}): ClassifyResult {
  const { mode, workflow, ops } = args

  if (mode === 'replace') {
    if (workflow === undefined || workflow === null) {
      return { class: 'missing' }
    }
    if (typeof workflow === 'object' && workflow !== null && !Array.isArray(workflow)) {
      return { class: 'object' }
    }
    if (typeof workflow === 'string') {
      return classifyStringArg(workflow, 'workflow')
    }
    // workflow is number, array, boolean, etc.
    return { class: 'string_junk' }
  }

  // mode === 'patch'
  if (ops === undefined || ops === null) {
    return { class: 'ok' }
  }

  if (Array.isArray(ops)) {
    return { class: 'ok' }
  }

  if (typeof ops === 'string') {
    const trimmed = ops.trim()
    if (trimmed.length === 0) return { class: 'ops_invalid' }

    try {
      const parsed = JSON.parse(trimmed)
      if (Array.isArray(parsed)) {
        return { class: 'ok', coercedOps: parsed }
      }
      // parsed to non-array
      return { class: 'ops_invalid' }
    } catch {
      return { class: 'ops_string' }
    }
  }

  return { class: 'ops_invalid' }
}

function classifyStringArg(s: string, _field: string): ClassifyResult {
  const trimmed = s.trim()
  if (trimmed.length === 0) return { class: 'missing' }

  try {
    const parsed = JSON.parse(trimmed)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return { class: 'string_complete', coercedWorkflow: parsed }
    }
    return { class: 'string_junk' }
  } catch {
    if (looksTruncated(trimmed)) return { class: 'string_truncated' }
    if (looksSingleQuoted(trimmed)) return { class: 'string_quoted' }
    return { class: 'string_junk' }
  }
}

// ── Coerce ──

export function coerceWorkflowApplyArgs(args: {
  mode: string
  workflow?: unknown
  ops?: unknown
}): { ok: true; workflow?: unknown; ops?: unknown[] } | { ok: false; class: ArgClass } {
  const result = classifyWorkflowApplyArgs(args)

  if (result.class === 'object' || result.class === 'ok') {
    return {
      ok: true,
      workflow: result.coercedWorkflow ?? args.workflow,
      ops: result.coercedOps ?? (args.ops as unknown[] | undefined),
    }
  }

  if (result.class === 'string_complete') {
    return {
      ok: true,
      workflow: result.coercedWorkflow,
      ops: (args.ops as unknown[] | undefined),
    }
  }

  return { ok: false, class: result.class }
}

// ── Format error ──

const MINIMAL_PATCH_EXAMPLE = `\
[{"op":"setNode","node":{"id":"start","type":"start","position":{"x":0,"y":0},"data":{"kind":"start"}}},\
{"op":"setNode","node":{"id":"end","type":"end","position":{"x":500,"y":0},"data":{"kind":"end"}}},\
{"op":"setEdge","edge":{"id":"e-start-end","source":"start","target":"end"}},\
{"op":"setTitle","title":"My Workflow"}]`

export function formatApplyError(opts: {
  class: ArgClass
  mode: string
  zodIssues?: Array<{ path: (string | number)[]; message: string }>
}): string {
  const parts: string[] = [`arg_class=${opts.class}`]

  if (opts.mode !== 'replace' && opts.mode !== 'patch') {
    parts.push(`mode=${opts.mode} (must be "replace" or "patch")`)
  }

  switch (opts.class) {
    case 'missing':
      parts.push('workflow is required for mode=replace')
      parts.push('pass a full workflow object or a JSON string')
      break
    case 'string_truncated':
      parts.push('workflow string looks truncated (unbalanced braces/brackets or cut off mid-token)')
      parts.push('send the complete JSON; do not split across messages')
      break
    case 'string_quoted':
      parts.push('workflow string uses non-JSON quoting (e.g. single quotes)')
      parts.push('use double quotes for all keys and string values')
      break
    case 'string_junk':
      parts.push('workflow is a string but is not valid JSON')
      parts.push('send either a JSON object or a valid JSON string')
      break
    case 'ops_string':
      parts.push('ops must be a JSON array of patch operations, got a non-JSON string')
      parts.push(`minimal patch example: ${MINIMAL_PATCH_EXAMPLE}`)
      break
    case 'ops_invalid':
      parts.push('ops must be a JSON array of patch operations')
      parts.push(`minimal patch example: ${MINIMAL_PATCH_EXAMPLE}`)
      break
  }

  // Zod issues
  if (opts.zodIssues && opts.zodIssues.length > 0) {
    const formatted = opts.zodIssues.map((i) => {
      const p = i.path.length > 0 ? i.path.join('.') : null
      if (p) return `${p}: ${i.message}`
      // Rewrite empty path
      if (i.message === 'Invalid input') {
        return 'workflow: expected a valid object'
      }
      return `field: ${i.message}`
    })
    parts.push(...formatted)
  }

  return parts.join('; ')
}

// ── Truncation / quoting heuristics ──

function looksTruncated(s: string): boolean {
  let brace = 0
  let bracket = 0
  let inString = false
  let escape = false

  for (const ch of s) {
    if (escape) {
      escape = false
      continue
    }
    if (ch === '\\' && inString) {
      escape = true
      continue
    }
    if (ch === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (ch === '{') brace++
    if (ch === '}') brace--
    if (ch === '[') bracket++
    if (ch === ']') bracket--
  }

  if (brace !== 0 || bracket !== 0) return true

  // Trailing comma, opener, or unclosed string
  const last = s.trimEnd()
  if (last.endsWith(',') || last.endsWith('{') || last.endsWith('[')) return true

  // Odd quote count → unclosed string
  const quotes = (s.match(/(?<!\\)"/g) || []).length
  if (quotes % 2 !== 0) return true

  return false
}

function looksSingleQuoted(s: string): boolean {
  // Single-quoted key: 'key':
  if (/'[^']*'\s*:/.test(s)) return true
  // Single-quoted value: : 'val'
  if (/:\s*'/.test(s)) return true
  // Entire string wrapped in single quotes
  if (/^\s*'/.test(s)) return true
  return false
}
