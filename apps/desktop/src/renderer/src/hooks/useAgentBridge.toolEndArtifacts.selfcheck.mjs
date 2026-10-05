// Run: node apps/desktop/src/renderer/src/hooks/useAgentBridge.toolEndArtifacts.selfcheck.mjs
//
// Regression guard for the "phantom file card" bug: `applyAgentEvent()`'s
// `tool_end` branch used to dispatch a synthetic `artifact/append` for EVERY
// tool call (title = tool name, no `format`). Those synthetic artifacts carried
// no messageId/runId, so nothing adopted them until a reload, where the
// SessionContext orphan-adoption path (SessionContext.tsx `attachArtifactsHeuristic`)
// attached them to the newest assistant message — rendering four `edit` "file
// cards" in the chat that the user never created.
//
// The synthetic production site is deleted; the surviving `artifact/append` is
// the real artifact.create|update|import index entry. This selfcheck proves both
// halves — behavior (A) and source shape (B) — plus a negative control (C) that
// proves the source guard can actually go red.
//
// The real module is loaded through jiti ({jsx:true}) because it transitively
// imports .tsx (SessionContext) that plain node cannot parse. jiti is already a
// devDependency used by apps/desktop/selfcheck.artifact-broadcast.mjs.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createJiti } from 'jiti'

const here = dirname(fileURLToPath(import.meta.url))
// Overridable so the guard itself can be falsified against a mutated copy
// (a guard that can only ever read one path cannot be shown to catch anything).
const SRC_PATH = process.env['FATIAO_USEAGENTBRIDGE_SRC'] || join(here, 'useAgentBridge.ts')

/**
 * Rule B: no synthetic producer, and every `artifact/append` dispatch is
 * guarded by an `if` header that requires `format`.
 *
 * The real (kept) site sits inside
 *   if (result && typeof result.id === 'string' && result.id.length > 0 && result.format) { … }
 * ~14 lines above its `dispatch({ type: 'artifact/append' … })`, so "nearest
 * preceding if-header mentions format" accepts it. The deleted legacy block had
 * `detail: event.result` / `title: event.call.name` and no `format` anywhere in
 * its enclosing header, so this rule goes red on it (see group C).
 */
export function assertNoLegacyToolEndArtifacts(src) {
  for (const legacy of ['title: event.call.name', 'kind: looksLikePath', 'detail: event.result']) {
    assert.equal(src.includes(legacy), false, `legacy synthetic artifact field \`${legacy}\` must be gone`)
  }

  const lines = src.split('\n')
  const sites = lines
    .map((line, i) => (/type: 'artifact\/append'/.test(line) && !/^\s*(\/\/|\*|\/\*)/.test(line) ? i : -1))
    .filter((i) => i >= 0)
  assert.ok(sites.length > 0, 'expected at least one artifact/append dispatch (the real artifact.* branch)')

  for (const i of sites) {
    const window = lines.slice(Math.max(0, i - 40), i + 1).join('\n')
    // eslint-disable-next-line no-useless-escape
    const headers = [...window.matchAll(/if\s*\(([^)]*)\)/g)].map((m) => m[1])
    const guarded = headers.length > 0 && /format/.test(headers[headers.length - 1])
    assert.ok(guarded,
      `artifact/append at line ${i + 1} is not guarded by an if-header requiring \`format\``)
  }
}

// ---------------------------------------------------------------------------
// B. Source guard against the real file.
// ---------------------------------------------------------------------------
console.log('[B] source guard: real useAgentBridge.ts')
assertNoLegacyToolEndArtifacts(readFileSync(SRC_PATH, 'utf8'))
console.log('  PASS real source has no legacy tool_end artifact producer')

// ---------------------------------------------------------------------------
// A. Behavior: drive the real applyAgentEvent with a fake dispatch.
// ---------------------------------------------------------------------------
console.log('[A] behavior: tool_end must not synthesize artifacts')
const jiti = createJiti(import.meta.url, { jsx: true })
const mod = await jiti.import('./useAgentBridge.ts')
assert.equal(typeof mod.applyAgentEvent, 'function', 'applyAgentEvent must be exported for testing')

const count = (actions, type) => actions.filter((a) => a.type === type).length

// A1. ordinary tool: exactly 1 toolFinalize, ZERO artifact/append.
{
  const actions = []
  mod.applyAgentEvent(
    { kind: 'tool_end', sessionId: 's1', runId: 'r1', ok: true, call: { name: 'read', toolCallId: 'c1' }, result: 'hello' },
    (a) => actions.push(a), new Map(), 'en')
  assert.equal(count(actions, 'message/toolFinalize'), 1, 'A1 toolFinalize')
  assert.equal(count(actions, 'artifact/append'), 0, 'A1 must not append artifacts')
  console.log('  PASS A1 read -> 1 toolFinalize, 0 artifact/append')
}

// A2. failed tool: still 0 artifact/append, and toolFinalize carries the error text.
{
  const actions = []
  mod.applyAgentEvent(
    { kind: 'tool_end', sessionId: 's1', runId: 'r1', ok: false, message: 'boom', call: { name: 'edit', toolCallId: 'c2' }, result: undefined },
    (a) => actions.push(a), new Map(), 'zh')
  assert.equal(count(actions, 'artifact/append'), 0, 'A2 must not append artifacts')
  const fin = actions.find((a) => a.type === 'message/toolFinalize')
  assert.ok(fin, 'A2 toolFinalize exists')
  assert.equal(fin.content, 'boom', 'A2 toolFinalize.content = message')
  console.log('  PASS A2 failed edit -> 0 artifact/append, content=boom')
}

// A3. positive control: the real artifact.import index entry is still produced.
{
  const actions = []
  mod.applyAgentEvent(
    { kind: 'tool_end', sessionId: 's1', runId: 'r1', ok: true, call: { name: 'artifact.import', toolCallId: 'c3' }, result: { id: 'art_1', format: 'html', title: 'slides.html' } },
    (a) => actions.push(a), new Map(), 'en')
  assert.equal(count(actions, 'artifact/append'), 1, 'A3 exactly one artifact/append')
  const app = actions.find((a) => a.type === 'artifact/append')
  assert.equal(app.artifact.id, 'art_1', 'A3 artifact.id')
  assert.equal(app.artifact.format, 'html', 'A3 artifact.format')
  assert.equal(count(actions, 'message/toolFinalize'), 1, 'A3 toolFinalize')
  console.log('  PASS A3 artifact.import -> 1 artifact/append (format=html, id=art_1)')
}

// ---------------------------------------------------------------------------
// C. Negative control: the guard MUST go red on the deleted legacy code.
// ---------------------------------------------------------------------------
console.log('[C] negative control: guard must reject synthetic legacy source')
const legacySnippet = [
  'function f(event, dispatch, sid) {',
  '  if (event.ok) {',
  '    dispatch({',
  "      type: 'artifact/append',",
  '      artifact: {',
  '        id: uuid(),',
  "        kind: looksLikePath ? 'path' : 'tool-result',",
  '        title: event.call.name,',
  '        detail: event.result,',
  '      },',
  '    })',
  '  }',
  '}',
].join('\n')
assert.throws(() => assertNoLegacyToolEndArtifacts(legacySnippet),
  /legacy synthetic artifact field/)
console.log('  PASS C1 guard rejects the legacy producer shape')

// C2. Structural rule alone: an append with no legacy field names, dispatched
// outside any `format`-requiring branch, must also be rejected (proves the
// branch rule is not a decorative always-green check).
const unguardedSnippet = [
  'function f(dispatch, uuid) {',
  '  const sid = "s"',
  '  if (sid) {',
  '    dispatch({',
  "      type: 'artifact/append',",
  '      artifact: { id: uuid(), sessionId: sid },',
  '    })',
  '  }',
  '}',
].join('\n')
assert.throws(() => assertNoLegacyToolEndArtifacts(unguardedSnippet),
  /not guarded by an if-header requiring/)
console.log('  PASS C2 guard rejects an unguarded artifact/append')

console.log('useAgentBridge.toolEndArtifacts.selfcheck: ALL PASS')
