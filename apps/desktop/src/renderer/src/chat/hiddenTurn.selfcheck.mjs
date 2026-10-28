#!/usr/bin/env node
// hiddenTurn selfcheck — run: node apps/desktop/src/renderer/src/chat/hiddenTurn.selfcheck.mjs
// (#183) Source-level static gate for the two renderer half of `hiddenUserTurn`:
// the chat must never paint a trigger turn as a user bubble, while the sentinel
// constant stays owned by `@fatiao/shared` (no renderer literal).
//
// Why static and not rendered: these two live inside a 3k-line IPC bridge hook
// and a 500-line list; a real render harness would need the whole agent bridge.
// The gate therefore asserts the source SHAPE, and proves itself falsifiable by
// running its own matchers over mutated in-file samples (red direction), so a
// stripped guard fails here without touching any real file.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, '../../../../../..')
const BRIDGE = join(repo, 'apps/desktop/src/renderer/src/hooks/useAgentBridge.ts')
const LIST = join(repo, 'apps/desktop/src/renderer/src/chat/MessageList.tsx')
const TYPES = join(repo, 'apps/desktop/src/renderer/src/types/session.ts')
const PROJECTION = join(repo, 'packages/shared/src/sessionProjection.ts')

const read = (p) => readFileSync(p, 'utf8')
const bridgeSrc = read(BRIDGE)
const listSrc = read(LIST)
const typesSrc = read(TYPES)
const projectionSrc = read(PROJECTION)

// Enough context for the live guard: the nearest `user_message` branch opens
// ~1.6k chars above it (the dedupe/promote comments sit in between).
const CONTEXT_WINDOW = 3000

/** Every `hidden === true` occurrence with the context the gate needs. */
function hiddenGuards(src) {
  const out = []
  let i = -1
  while ((i = src.indexOf('hidden === true', i + 1)) !== -1) {
    const before = src.slice(0, i)
    out.push({
      index: i,
      line: before.split('\n').length,
      inUserMessage: before.slice(-CONTEXT_WINDOW).includes('user_message'),
      body: src.slice(i, i + 700),
    })
  }
  return out
}

/** [] = healthy; each entry names what is missing. Shared by the red self-test. */
function bridgeProblems(src) {
  const problems = []
  const guards = hiddenGuards(src)
  if (guards.length < 2) problems.push(`expected >=2 \`hidden === true\` guards, found ${guards.length}`)
  const live = guards.filter((g) => g.body.includes('closePriorTurnStreams') && /\breturn\b/.test(g.body))
  const replay = guards.filter((g) => g.body.includes('closePriorTurnStreams') && /\bcontinue\b/.test(g.body))
  if (live.length < 1) problems.push('no live user_message guard (expected: bookkeeping + return, no append)')
  if (replay.length < 1) problems.push('no replay user_message guard (expected: bookkeeping + continue, no append)')
  const outside = guards.filter((g) => !g.inUserMessage)
  if (outside.length > 0) problems.push(`guard(s) outside a user_message context at line(s) ${outside.map((g) => g.line).join(',')}`)
  if (guards.some((g) => /message\/append/.test(g.body))) {
    problems.push('a hidden guard still reaches message/append (the row would render)')
  }
  return problems
}

/** The `visible` filter must exclude hidden rows too (cache/second line). */
function listFiltersHidden(src) {
  const start = src.indexOf('const visible = active')
  const end = src.indexOf('const pendingPromotes')
  if (start < 0 || end < start) return false
  const block = src.slice(start, end)
  return /m\.hidden\s*!==\s*true/.test(block)
}

// ── 1. live + replay guards ────────────────────────────────────────────────
{
  const problems = bridgeProblems(bridgeSrc)
  assert.deepEqual(problems, [], `useAgentBridge.ts: ${problems.join('; ')}`)
  const guards = hiddenGuards(bridgeSrc)
  assert.ok(guards.length >= 2, `>=2 hidden guards (live + replay), found ${guards.length}`)
  assert.ok(guards.every((g) => g.inUserMessage), 'every hidden guard sits in a user_message branch')
  // both guards must be the `comment-driven, no-append` shape: each carries the
  // shared turn bookkeeping call so later assistant deltas do not mis-associate.
  assert.ok(guards.every((g) => g.body.includes('closePriorTurnStreams')), 'both guards keep turn bookkeeping')
  console.log(`PASS useAgentBridge hidden guards (${guards.map((g) => `line ${g.line}`).join(' + ')})`)
}

// ── 2. MessageList visible filter ─────────────────────────────────────────
{
  assert.ok(listFiltersHidden(listSrc), 'MessageList.tsx `visible` filter excludes hidden rows')
  assert.ok(!listFiltersHidden('const visible = active ? active.messages.filter((m) => m.role === "user") : []'),
    'matcher rejects a filter without the hidden guard')
  console.log('PASS MessageList visible filter excludes hidden rows')
}

// ── 3. Message.hidden type ────────────────────────────────────────────────
{
  const msgBlock = typesSrc.slice(typesSrc.indexOf('export interface Message'), typesSrc.indexOf('export type ArtifactFormat'))
  assert.ok(/hidden\?:\s*boolean/.test(msgBlock), 'renderer Message carries `hidden?: boolean`')
  console.log('PASS renderer Message.hidden?: boolean')
}

// ── 4. sentinel ownership: shared exports it, renderer never hardcodes it ──
{
  assert.match(projectionSrc, /export const SILENT_REPLY_MARKER = 'SILENT'/, 'sessionProjection exports SILENT_REPLY_MARKER')
  const literals = (projectionSrc.match(/'SILENT'/g) ?? []).length
  assert.equal(literals, 1, `the literal appears exactly once in sessionProjection.ts (the declaration), found ${literals}`)
  assert.ok(projectionSrc.includes('=== SILENT_REPLY_MARKER'), 'the drop rule compares against the exported constant')

  for (const [name, src] of [['useAgentBridge.ts', bridgeSrc], ['MessageList.tsx', listSrc], ['types/session.ts', typesSrc]]) {
    if (!src.includes('SILENT')) continue
    assert.ok(src.includes("from '@fatiao/shared'"), `${name} mentions SILENT — it must import it from @fatiao/shared, never inline it`)
  }
  console.log('PASS sentinel owned by @fatiao/shared (no renderer literal)')
}

// ── 4b. #183 reverse guard: hiding is structural (entry id), never text ────
// The rejected design matched the transcript row by `content.startsWith(prefix)`.
// Assert the entryId path carries no text matcher, and that the drop rule itself
// is flag-only. Other `startsWith` calls in these files keep their own jobs
// (skill/plugin name prefixes, stream-key prefixes, `__loc` locators, the
// supersede signal) and are deliberately not touched.
{
  const entryLines = projectionSrc.split('\n').filter((l) => l.includes('__entryId'))
  assert.ok(entryLines.length > 0, 'sessionProjection.ts implements the __entryId join')
  for (const l of entryLines) {
    assert.ok(!/startsWith\s*\(/.test(l), `__entryId line must not text-match: ${l.trim()}`)
    assert.ok(!/__loc/.test(l) || /legacy|locator fallback|\/\//.test(l), `__entryId must not be wired to __loc: ${l.trim()}`)
  }
  const dropRule = projectionSrc.slice(projectionSrc.indexOf('function isDroppedRow'))
  const dropBody = dropRule.slice(0, dropRule.indexOf('\n}') + 2)
  assert.ok(/m\.hidden === true/.test(dropBody), 'drop rule still keys on the hidden flag')
  assert.ok(!/startsWith\s*\(/.test(dropBody), 'drop rule never compares text prefixes')
  // bridge: no text matcher anywhere in the hidden guard's own neighbourhood
  for (const g of hiddenGuards(bridgeSrc)) {
    const around = bridgeSrc.slice(Math.max(0, g.index - CONTEXT_WINDOW), g.index + 700)
    assert.ok(!/content\.startsWith|startsWith\(\s*(event|ev)\.text/.test(around), `hidden guard at line ${g.line} must not match on message text`)
  }
  console.log('PASS #183 hides by entry id / flag only (no text matching)')
}

// ── 5. red direction: the gate is falsifiable ─────────────────────────────
{
  const guards = hiddenGuards(bridgeSrc)
  assert.equal(guards.length, 2)

  // strip the replay guard block (comment + if-block) → bridgeProblems must shout
  const replayStart = bridgeSrc.indexOf('#183: hidden trigger turn — identical turn bookkeeping')
  assert.ok(replayStart > 0, 'replay guard comment located for the mutation')
  const replayEnd = bridgeSrc.indexOf('continue\n            }', replayStart)
  assert.ok(replayEnd > replayStart, 'replay guard block end located')
  const stripped = bridgeSrc.slice(0, replayStart) + bridgeSrc.slice(replayEnd + 'continue\n            }'.length)
  assert.equal(hiddenGuards(stripped).length, 1, 'mutation removes exactly one guard')
  assert.notDeepEqual(bridgeProblems(stripped), [], 'gate goes RED when one guard is stripped')

  // strip the live guard too → no guards at all
  const liveStart = bridgeSrc.indexOf('#183: a hidden trigger turn')
  assert.ok(liveStart > 0, 'live guard comment located for the mutation')
  const liveEnd = bridgeSrc.indexOf('return\n        }', liveStart)
  assert.ok(liveEnd > liveStart, 'live guard block end located')
  const fullyStripped = stripped.slice(0, liveStart) + stripped.slice(liveEnd + 'return\n        }'.length)
  assert.equal(hiddenGuards(fullyStripped).length, 0, 'both guards gone')
  assert.ok(bridgeProblems(fullyStripped).some((p) => p.includes('expected >=2')), 'gate names the missing guards')

  // a guard that sits nowhere near a user_message branch must be rejected too
  const orphan = 'function f() { if (event.hidden === true) { return } }\nconst x = 1\n'
  const orphanProblems = bridgeProblems(orphan)
  assert.ok(orphanProblems.some((p) => p.includes('outside a user_message context')), 'orphan guard rejected')

  // MessageList matcher is falsifiable as well
  assert.equal(listFiltersHidden('const visible = active ? active.messages.filter((m) => m.role === "user") : []\nconst pendingPromotes'), false)
  console.log('PASS red-direction: stripping either guard fails the gate')
}

console.log('hiddenTurn.selfcheck: all passed')
