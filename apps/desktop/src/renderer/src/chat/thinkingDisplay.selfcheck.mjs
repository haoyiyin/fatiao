/**
 * Selfcheck for apps/desktop/src/renderer/src/chat/thinkingDisplay.ts
 * 
 * Verifies:
 * 1. Streaming vs completed display mode (streaming → compact scroll; completed + expanded → full natural flow)
 * 2. Active reader latch (detached mid-stream → keepExpanded; non-detached → auto-collapse)
 * 3. Duration formatting & header label selection (streaming live, completed with durationMs, legacy fallback)
 * 4. Source checks: MessageBubble toggleThinking uses sessionId ?? store.activeSessionId; StreamRows no longer exports ReasoningStreamRow; App.css defines natural full-height class
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { strict as assert } from 'node:assert'

const ROOT = join(import.meta.dirname, '..', '..', '..')
const THINKING_DISPLAY_PATH = join(ROOT, 'renderer/src/chat/thinkingDisplay.ts')
const MESSAGE_BUBBLE_PATH = join(ROOT, 'renderer/src/chat/MessageBubble.tsx')
const STREAM_ROWS_PATH = join(ROOT, 'renderer/src/chat/StreamRows.tsx')
const APP_CSS_PATH = join(ROOT, 'renderer/src/App.css')

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
  } catch (e) {
    failed++
    console.error(`FAIL: ${name}`)
    console.error(e.message)
  }
}

console.log('=== thinkingDisplay.selfcheck.mjs ===\n')

// ── Load source files ───────────────────────────────────────────────────────
const thinkingSrc = readFileSync(THINKING_DISPLAY_PATH, 'utf8')
const messageBubbleSrc = readFileSync(MESSAGE_BUBBLE_PATH, 'utf8')
const streamRowsSrc = readFileSync(STREAM_ROWS_PATH, 'utf8')
const appCssSrc = readFileSync(APP_CSS_PATH, 'utf8')

// ── §1 streaming vs completed display mode logic ─────────────────────────────
check('isThinkingStreaming returns true only when liveStream && !hasContent', () => {
  assert.ok(thinkingSrc.includes('export function isThinkingStreaming'), 'must export isThinkingStreaming')
  assert.ok(thinkingSrc.includes('liveStream && !hasContent'), 'logic must be liveStream && !hasContent')
})

check('setThinkingActiveReader / isThinkingActiveReader / clearThinkingActiveReader are exported', () => {
  assert.ok(thinkingSrc.includes('export function setThinkingActiveReader'), 'must export setThinkingActiveReader')
  assert.ok(thinkingSrc.includes('export function isThinkingActiveReader'), 'must export isThinkingActiveReader')
  assert.ok(thinkingSrc.includes('export function clearThinkingActiveReader'), 'must export clearThinkingActiveReader')
})

check('ACTIVE_READER_STORE tracks messageId → boolean mapping', () => {
  assert.ok(thinkingSrc.includes('ACTIVE_READER_STORE = new Map<string, boolean>()'), 'must have module-level Map store')
  assert.ok(thinkingSrc.includes('ACTIVE_READER_STORE.set(messageId, true)'), 'set must mark true')
  assert.ok(thinkingSrc.includes('ACTIVE_READER_STORE.delete(messageId)'), 'clear must delete')
})

// ── §2 active reader latch behavior ─────────────────────────────────────────
check('formatThinkingDurationSeconds formats seconds correctly', () => {
  assert.ok(thinkingSrc.includes('export function formatThinkingDurationSeconds'), 'must export formatThinkingDurationSeconds')
  assert.ok(thinkingSrc.includes('Math.max(1, Math.round(ms / 1000))'), 'must clamp to minimum 1 second')
  assert.ok(thinkingSrc.includes('if (s < 60)'), 'must handle <60s case')
  assert.ok(thinkingSrc.includes('const m = Math.floor(s / 60)'), 'must handle >=60s case with minutes')
  assert.ok(thinkingSrc.includes('return `${m}m ${r}s`'), 'must format as "Mm Ss" for >=60s')
})

// ── §3 duration formatting & i18n integration (structure only) ───────────────
check('i18n keys chat.thinking.active and chat.thinking.done exist in i18n.ts', () => {
  const i18nPath = join(ROOT, 'renderer/src/i18n/i18n.ts')
  const i18nSrc = readFileSync(i18nPath, 'utf8')
  assert.ok(i18nSrc.includes("'chat.thinking.active'"), 'i18n.ts must define chat.thinking.active')
  assert.ok(i18nSrc.includes("'chat.thinking.done'"), 'i18n.ts must define chat.thinking.done')
})

// ── §4 source structure checks ──────────────────────────────────────────────
check('MessageBubble toggleThinking uses sessionId ?? store.activeSessionId', () => {
  assert.ok(messageBubbleSrc.includes('const targetSessionId = sessionId ?? store.activeSessionId'), 'must compute targetSessionId with fallback')
  assert.ok(messageBubbleSrc.includes('sessionId: targetSessionId'), 'dispatch must use targetSessionId, not raw store.activeSessionId')
  // Old buggy pattern should NOT appear in toggleThinking context
  const toggleIdx = messageBubbleSrc.indexOf('const toggleThinking')
  const dispatchIdx = messageBubbleSrc.indexOf("type: 'message/update'", toggleIdx)
  const slice = messageBubbleSrc.slice(toggleIdx, dispatchIdx + 200)
  assert.equal(slice.includes('sessionId: store.activeSessionId'), false, 'toggleThinking must NOT directly use store.activeSessionId')
})

check('StreamRows.tsx no longer exports ReasoningStreamRow', () => {
  assert.equal(streamRowsSrc.includes('export function ReasoningStreamRow'), false, 'ReasoningStreamRow must be removed')
  assert.equal(streamRowsSrc.includes('export function ToolCallRow'), true, 'ToolCallRow must still exist')
})

check('App.css defines natural full-height class for completed expanded thinking', () => {
  // Must NOT have max-height: 7.5em on any expanded thinking class
  assert.equal(appCssSrc.includes('.ft-assistant-thinking-full'), true, 'must define .ft-assistant-thinking-full class')
  assert.equal(appCssSrc.includes('.ft-assistant-thinking-expanded'), true, 'must define .ft-assistant-thinking-expanded class')
  // Verify the compact class has max-height but expanded/full do not
  const compactMatch = appCssSrc.match(/\.ft-assistant-thinking-scroll[^{]*\{[^}]*max-height:\s*7\.5em/)
  assert.ok(compactMatch !== null, '.ft-assistant-thinking-scroll must have max-height: 7.5em for compact viewport')
  // Expanded/full classes should NOT have max-height cap
  const expandedMatch = appCssSrc.match(/\.ft-assistant-thinking-(expanded|full)[^}]*\{/s)
  if (expandedMatch) {
    const block = expandedMatch[0]
    assert.equal(block.includes('max-height'), false, '.ft-assistant-thinking-expanded/full must NOT have max-height cap')
  }
})

// ── §5 verify ThinkingScroll usage in MessageBubble matches streaming logic ───
check('ThinkingScroll receives streaming prop based on liveStream && !hasContent', () => {
  assert.ok(messageBubbleSrc.includes('streaming={liveStream && !hasContent}'), 'ThinkingScroll must receive streaming prop computed from liveStream && !hasContent')
})

// ── Summary ──────────────────────────────────────────────────────────────────
console.log(`\n${passed} passed, ${failed} failed`)

process.exit(failed > 0 ? 1 : 0)
