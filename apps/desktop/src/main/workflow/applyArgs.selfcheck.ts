// Self-check: npx tsx apps/desktop/src/main/workflow/applyArgs.selfcheck.ts
import {
  classifyWorkflowApplyArgs,
  coerceWorkflowApplyArgs,
  formatApplyError,
} from './applyArgs'

let passed = 0
let failed = 0

function assert(cond: boolean, label: string) {
  if (cond) {
    passed++
  } else {
    failed++
    console.error(`FAIL: ${label}`)
  }
}

function assertEq<T>(a: T, b: T, label: string) {
  if (JSON.stringify(a) === JSON.stringify(b)) {
    passed++
  } else {
    failed++
    console.error(`FAIL: ${label} — expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
  }
}

// ── classify: object ok ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'replace',
    workflow: { nodes: [], edges: [] },
  })
  assert(r.class === 'object', 'replace with object → object')
}

// ── classify: complete string workflow ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'replace',
    workflow: JSON.stringify({ nodes: [], edges: [] }),
  })
  assert(r.class === 'string_complete', 'replace with JSON string → string_complete')
  assert(r.coercedWorkflow != null, 'string_complete has coercedWorkflow')
}

// ── classify: truncated ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'replace',
    workflow: '{"nodes":[{"id":"a"',
  })
  assert(r.class === 'string_truncated', 'unbalanced braces → string_truncated')
}

// ── classify: truncated trailing comma ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'replace',
    workflow: '{"nodes":[{},',
  })
  assert(r.class === 'string_truncated', 'trailing comma → string_truncated')
}

// ── classify: single quoted ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'replace',
    workflow: "{'nodes':[]}",
  })
  assert(r.class === 'string_quoted', "single-quoted keys → string_quoted")
}

// ── classify: missing ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'replace',
  })
  assert(r.class === 'missing', 'replace missing workflow → missing')
}

// ── classify: patch ops valid array → ok ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'patch',
    ops: [{ op: 'setTitle', title: 'x' }],
  })
  assert(r.class === 'ok', 'patch ops array → ok')
}

// ── classify: patch ops string not JSON → ops_string ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'patch',
    ops: 'not json',
  })
  assert(r.class === 'ops_string', 'patch ops non-JSON string → ops_string')
}

// ── classify: patch ops string complete JSON array → ok ──
{
  const r = classifyWorkflowApplyArgs({
    mode: 'patch',
    ops: JSON.stringify([{ op: 'setTitle', title: 'x' }]),
  })
  assert(r.class === 'ok', 'patch ops JSON array string → ok')
  assertEq(r.coercedOps, [{ op: 'setTitle', title: 'x' }], 'patch ops coerced from string')
}

// ── coerce: string_complete succeeds ──
{
  const obj = { nodes: [{ id: 's', type: 'start', position: { x: 0, y: 0 }, data: { kind: 'start' } }], edges: [] }
  const r = coerceWorkflowApplyArgs({
    mode: 'replace',
    workflow: JSON.stringify(obj),
  })
  assert(r.ok === true, 'coerce string_complete → ok')
  if (r.ok) {
    assertEq(r.workflow, obj, 'coerce string_complete parses correctly')
  }
}

// ── coerce: truncated fails ──
{
  const r = coerceWorkflowApplyArgs({
    mode: 'replace',
    workflow: '{"nodes":[',
  })
  assert(!r.ok, 'coerce truncated → not ok')
  if (!r.ok) assert(r.class === 'string_truncated', 'coerce truncated class')
}

// ── formatApplyError: truncated ──
{
  const msg = formatApplyError({ class: 'string_truncated', mode: 'replace' })
  assert(msg.includes('arg_class=string_truncated'), 'format truncated has arg_class')
  assert(msg.includes('truncated'), 'format truncated says truncated')
  // patch example only in ops errors, not replace truncation
  assert(!msg.includes('minimal patch example'), 'format truncated (replace) has no patch example')
}

// ── formatApplyError: empty-path zod rewrite ──
{
  const msg = formatApplyError({
    class: 'object',
    mode: 'replace',
    zodIssues: [{ path: [], message: 'Invalid input' }],
  })
  assert(!msg.includes(': Invalid input'), 'empty-path Invalid input rewritten')
  assert(msg.includes('expected a valid object'), 'empty-path rewritten to helpful message')
}

// ── formatApplyError: non-empty path kept ──
{
  const msg = formatApplyError({
    class: 'ops_invalid',
    mode: 'patch',
    zodIssues: [{ path: ['ops', 0], message: 'Required' }],
  })
  assert(msg.includes('ops.0: Required'), 'non-empty path kept')
  assert(msg.includes('minimal patch example'), 'patch error includes example')
}

console.log(`\n${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
